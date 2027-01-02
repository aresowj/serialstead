#!/usr/bin/env bash
# Build and smoke-test the Serialstead self-hosting Docker image.
#
# Usage:
#   scripts/docker_smoke_test.sh                 # build serialstead:smoke-test and test it
#   scripts/docker_smoke_test.sh <image-tag>     # test an existing image
#
# Environment:
#   DOCKER=podman   # override the container CLI (default: docker)
#
# Verifies: /api/health, creating a work, generating and serving a cover via
# /api/media/*, FTS5 search, and persistence of works/media across a restart
# against the same bind-mounted /data directory.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCKER="${DOCKER:-docker}"
IMAGE="${1:-serialstead:smoke-test}"
CONTAINER="serialstead-smoke-$$-${RANDOM}"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/serialstead-smoke.XXXXXX")"
DATA_DIR="${TMP_DIR}/data"
BASE_URL=""
PORT=""

log() { printf '[docker-smoke] %s\n' "$*"; }
fail() {
  printf '[docker-smoke] ERROR: %s\n' "$*" >&2
  if [ -n "${CONTAINER:-}" ]; then
    "${DOCKER}" logs "${CONTAINER}" 2>&1 | tail -n 40 >&2 || true
  fi
  exit 1
}

cleanup() {
  if [ -n "${CONTAINER:-}" ]; then
    "${DOCKER}" rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  fi
  if [ -d "${TMP_DIR}" ]; then
    if ! rm -rf "${TMP_DIR}" 2>/dev/null; then
      # Container-created files may be owned by uid 1000; remove as root.
      "${DOCKER}" run --rm -u 0 -v "${TMP_DIR}:/cleanup" --entrypoint sh "${IMAGE}" \
        -c 'rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?*' >/dev/null 2>&1 || true
      rm -rf "${TMP_DIR}" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT

if [ "$#" -eq 0 ]; then
  log "Building ${IMAGE} from ${ROOT_DIR}"
  "${DOCKER}" build -t "${IMAGE}" "${ROOT_DIR}"
fi

PORT="$(python3 - <<'PY'
import socket
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
print(sock.getsockname()[1])
sock.close()
PY
)"
BASE_URL="http://127.0.0.1:${PORT}"

# The bind-mounted data directory must be writable by the image's `node`
# user (uid 1000). The temp root also needs traverse permission.
chmod 0755 "${TMP_DIR}"
mkdir -p "${DATA_DIR}"
chmod 0777 "${DATA_DIR}"

start_container() {
  "${DOCKER}" run -d --name "${CONTAINER}" \
    -p "127.0.0.1:${PORT}:8787" \
    -v "${DATA_DIR}:/data" \
    "${IMAGE}" >/dev/null
}

wait_for_health() {
  local deadline=$((SECONDS + 60))
  while true; do
    if curl -fsS --max-time 5 "${BASE_URL}/api/health" -o "${TMP_DIR}/health.json" 2>/dev/null; then
      if python3 - "${TMP_DIR}/health.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
assert data.get("ok") is True, f"ok is not true: {data}"
assert data.get("r2") is True, f"r2 is not true: {data}"
print(f"health ok: app={data.get('app')!r} r2={data.get('r2')}")
PY
      then
        return 0
      fi
    fi
    if (( SECONDS >= deadline )); then
      fail "Timed out waiting for /api/health at ${BASE_URL}"
    fi
    sleep 1
  done
}

log "Starting container ${CONTAINER} on ${BASE_URL}"
start_container
wait_for_health

log "Creating a work with a searchable chapter"
curl -fsS --max-time 15 -X POST "${BASE_URL}/api/works" \
  -H 'content-type: application/json' \
  --data '{"title":"Smoke Test Novel","author":"CI","kind":"novel","tags":["smoke"],"chapter":{"title":"Chapter One","body":"# Chapter One\n\nThis chapter contains the searchable token quartzsmoketoken for the container smoke test.\n\nSecond paragraph."}}' \
  -o "${TMP_DIR}/created.json"
SLUG="$(python3 -c 'import json,sys; print(json.loads(open(sys.argv[1], encoding="utf-8").read())["work"]["slug"])' "${TMP_DIR}/created.json")"
[ -n "${SLUG}" ] || fail "work creation returned an empty slug"
log "Created work: ${SLUG}"

log "Generating and fetching a cover via /api/media/*"
curl -fsS --max-time 30 -X POST "${BASE_URL}/api/works/${SLUG}/cover" \
  -H 'content-type: application/json' \
  --data '{"seed":"smoke-cover"}' \
  -o "${TMP_DIR}/cover.json"
COVER_URL="$(python3 -c 'import json,sys; print(json.loads(open(sys.argv[1], encoding="utf-8").read())["coverUrl"])' "${TMP_DIR}/cover.json")"
case "${COVER_URL}" in
  /api/media/*) ;;
  *) fail "unexpected coverUrl: ${COVER_URL}" ;;
esac
curl -fsS --max-time 15 -D "${TMP_DIR}/cover.headers" "${BASE_URL}${COVER_URL}" -o "${TMP_DIR}/cover-before.svg"
grep -qi '^content-type: image/svg+xml' "${TMP_DIR}/cover.headers" || fail "cover content-type is not image/svg+xml"
grep -q '<svg' "${TMP_DIR}/cover-before.svg" || fail "cover response is not SVG"
COVER_SHA="$(sha256sum "${TMP_DIR}/cover-before.svg" | cut -d' ' -f1)"
log "Fetched cover ${COVER_URL} (sha256 ${COVER_SHA})"

check_search() {
  curl -fsS --max-time 15 "${BASE_URL}/api/search?q=quartzsmoketoken" -o "${TMP_DIR}/search.json"
  python3 - "${TMP_DIR}/search.json" "${SLUG}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
slug = sys.argv[2]
items = data.get("items") or []
assert any(item.get("workSlug") == slug for item in items), f"search missed {slug}: {data}"
PY
}

log "Running FTS5 search"
check_search

log "Restarting container against the same /data"
"${DOCKER}" stop --time 10 "${CONTAINER}" >/dev/null
"${DOCKER}" rm "${CONTAINER}" >/dev/null
start_container
wait_for_health

log "Verifying work, search, and media survived the restart"
curl -fsS --max-time 15 "${BASE_URL}/api/works/${SLUG}" -o "${TMP_DIR}/work.json"
python3 - "${TMP_DIR}/work.json" <<'PY'
import json, sys
detail = json.load(open(sys.argv[1], encoding="utf-8"))
assert detail["work"]["title"] == "Smoke Test Novel", detail["work"]
assert len(detail.get("chapters") or []) == 1, detail.get("chapters")
PY
check_search
curl -fsS --max-time 15 "${BASE_URL}${COVER_URL}" -o "${TMP_DIR}/cover-after.svg"
AFTER_SHA="$(sha256sum "${TMP_DIR}/cover-after.svg" | cut -d' ' -f1)"
[ "${AFTER_SHA}" = "${COVER_SHA}" ] || fail "cover changed across restart (${COVER_SHA} -> ${AFTER_SHA})"

log "PASS: health, work CRUD, media, FTS5 search, and restart persistence verified"
