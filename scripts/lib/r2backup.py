"""R2 backup & restore.

Two ways to enumerate a bucket:

  1. **referenced keys** (default) — derive the key list from D1 (covers,
     R2-backed chapter bodies) and from Markdown image links. Uses the existing
     `wrangler r2 object get` login; no extra credentials needed. Orphans that
     no row references are not included.
  2. **full bucket** (`--r2-mode s3`) — ListObjectsV2 over the S3-compatible API
     using R2 access keys. Catches orphans and anything written outside the
     library (e.g. a stray manual upload).

Every download is verified against SHA-256 and recorded in `r2-manifest.json`,
so a restore can prove it uploaded the same bytes and can resume.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterable

from .export import ParsedExport, parse_d1_export
from .util import CliError, Progress, ensure_dir, human_bytes, sha256_bytes, sha256_file, utcnow, write_text_atomic

MANIFEST_NAME = "r2-manifest.json"
DEFAULT_REGION = "auto"

# `/api/media/<key>` links inside chapter bodies point at R2 keys.
_MEDIA_LINK_RE = re.compile(r"/api/media/([^\s)\"'<>]+)")


# ---- Key discovery ------------------------------------------------------------
def keys_from_parsed_export(parsed: ParsedExport) -> dict[str, str]:
    """Return {r2_key: reason} for every object the library references."""
    keys: dict[str, str] = {}
    for work in parsed.works.values():
        cover = work.get("cover_r2_key")
        if cover:
            keys[str(cover)] = f"cover for {work.get('slug')}"

    for candidate in parsed.covers:
        if key := candidate.get("r2_key"):
            keys.setdefault(str(key), f"cover candidate for work {candidate.get('work_id')}")
    for version in parsed.versions:
        if str(version.get("storage_mode")) != "r2":
            continue
        key = version.get("r2_key")
        if key:
            keys[str(key)] = f"chapter body v{version.get('version_num')}"

    # Painted paragraph photos, one R2 object per (chapter, paragraph) slot.
    for art in parsed.illustrations:
        key = art.get("r2_key")
        if key:
            keys[str(key)] = f"paragraph {art.get('paragraph_index')} illustration"

    # Media referenced from rendered bodies.
    for version in parsed.versions:
        body = version.get("body_text")
        if not body or str(version.get("storage_mode")) == "r2":
            continue
        for match in _MEDIA_LINK_RE.finditer(str(body)):
            raw = match.group(1)
            try:
                key = "/".join(urllib.parse.unquote(part) for part in raw.split("/"))
            except Exception:  # noqa: BLE001 - malformed link, skip
                continue
            if key and ".." not in key.split("/"):
                keys.setdefault(key, "inline media")

    return keys


def keys_from_state_and_tree(state_path: Path | None, source_dir: Path | None) -> dict[str, str]:
    """Fallback discovery without a D1 dump: local state rows + media folders."""
    keys: dict[str, str] = {}
    if state_path and state_path.exists():
        import sqlite3

        conn = sqlite3.connect(str(state_path))
        conn.row_factory = sqlite3.Row
        try:
            for row in conn.execute(
                "SELECT c.work_slug AS work_slug, v.r2_key AS r2_key FROM versions v "
                "JOIN chapters c ON c.id = v.chapter_id WHERE v.r2_key IS NOT NULL"
            ):
                if row["r2_key"]:
                    keys[str(row["r2_key"])] = f"chapter body ({row['work_slug']})"
            for row in conn.execute("SELECT slug, cover_r2_key FROM works WHERE cover_r2_key IS NOT NULL"):
                keys[str(row["cover_r2_key"])] = f"cover for {row['slug']}"
        except sqlite3.Error:
            pass
        finally:
            conn.close()

    if source_dir and source_dir.exists():
        for work_dir in sorted(p for p in source_dir.iterdir() if p.is_dir() and not p.name.startswith(".")):
            slug = work_dir.name
            media = work_dir / "media"
            if media.is_dir():
                for item in sorted(media.iterdir()):
                    if item.is_file() and item.name != "cover.png":
                        keys[f"works/{slug}/media/{item.name}"] = "staged media"
                if (media / "cover.png").exists():
                    keys[f"media/{slug}/cover.png"] = "staged cover"
    return keys


# ---- S3-compatible listing ----------------------------------------------------
def _hmac(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _uri_encode(value: str, safe: str = "-_.~") -> str:
    return urllib.parse.quote(value, safe=safe)


def sigv4_headers(
    *,
    method: str,
    host: str,
    path: str,
    query: dict[str, str],
    access_key: str,
    secret_key: str,
    region: str = DEFAULT_REGION,
    service: str = "s3",
    now: datetime | None = None,
    payload_hash: str = "UNSIGNED-PAYLOAD",
) -> dict[str, str]:
    """Build SigV4 headers for the R2 S3 API (GET/HEAD/PUT/DELETE)."""
    moment = now or datetime.now(timezone.utc)
    amz_date = moment.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = moment.strftime("%Y%m%d")

    canonical_uri = path if path.startswith("/") else f"/{path}"
    canonical_query = "&".join(
        f"{_uri_encode(k)}={_uri_encode(v)}" for k, v in sorted(query.items())
    )
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical_headers = (
        f"host:{host}\n"
        f"x-amz-content-sha256:{payload_hash}\n"
        f"x-amz-date:{amz_date}\n"
    )
    canonical_request = "\n".join(
        [method.upper(), canonical_uri, canonical_query, canonical_headers, signed_headers, payload_hash]
    )
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()]
    )
    k_date = _hmac(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _hmac(k_date, region)
    k_service = _hmac(k_region, service)
    k_signing = _hmac(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
        "x-amz-date": amz_date,
        "x-amz-content-sha256": payload_hash,
    }


@dataclass
class R2Object:
    key: str
    size: int
    etag: str

    @property
    def sha256_hint(self) -> str:
        return self.etag.strip('"')


def list_objects_s3(
    *,
    account_id: str,
    bucket: str,
    access_key: str,
    secret_key: str,
    prefix: str = "",
    opener: Callable[[urllib.request.Request], object] | None = None,
) -> list[R2Object]:
    """List every object with ListObjectsV2 (paginated, 1000 per page)."""
    endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    host = f"{account_id}.r2.cloudflarestorage.com"
    do_open = opener or urllib.request.urlopen
    objects: list[R2Object] = []
    token: str | None = None

    while True:
        query = {"list-type": "2", "max-keys": "1000"}
        if prefix:
            query["prefix"] = prefix
        if token:
            query["continuation-token"] = token
        headers = sigv4_headers(
            method="GET",
            host=host,
            path=f"/{bucket}",
            query=query,
            access_key=access_key,
            secret_key=secret_key,
        )
        headers["Host"] = host
        url = f"{endpoint}/{urllib.parse.quote(bucket)}?{urllib.parse.urlencode(query)}"
        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            response = do_open(request)
            raw = response.read()
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:400]
            hints = [body] if body else []
            if exc.code in (401, 403):
                hints.append(
                    "Signature/permission failure. Most common cause: a Cloudflare API token "
                    "pasted instead of an R2 Access Key ID / Secret Access Key pair. Create them "
                    "under R2 → Overview → Manage API Tokens, and confirm the token can read "
                    f"the bucket {bucket!r}."
                )
            raise CliError(
                f"R2 list failed ({exc.code}) for bucket {bucket}",
                hint="\n".join(hints) or "Check the account id, bucket name, and R2 S3 credentials.",
            ) from exc
        except urllib.error.URLError as exc:
            raise CliError(f"Could not reach R2: {exc.reason}") from exc

        page = _parse_list_xml(raw)
        objects.extend(page["objects"])
        if not page["truncated"] or not page["next_token"]:
            break
        token = page["next_token"]
    return objects


def _xml_text(block: str, tag: str) -> str | None:
    match = re.search(rf"<{tag}>(.*?)</{tag}>", block, re.DOTALL)
    return match.group(1) if match else None


def _parse_list_xml(raw: bytes) -> dict:
    text = raw.decode("utf-8", errors="replace")
    objects: list[R2Object] = []
    for block in re.findall(r"<Contents>(.*?)</Contents>", text, re.DOTALL):
        key = _xml_text(block, "Key")
        size = _xml_text(block, "Size")
        etag = _xml_text(block, "ETag")
        if key is None:
            continue
        objects.append(
            R2Object(
                key=_xml_unescape(key),
                size=int(size or 0),
                etag=_xml_unescape(etag or ""),
            )
        )
    truncated = (_xml_text(text, "IsTruncated") or "false").strip().lower() == "true"
    next_token = _xml_text(text, "NextContinuationToken")
    return {"objects": objects, "truncated": truncated, "next_token": next_token}


def _xml_unescape(value: str) -> str:
    return (
        value.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&apos;", "'")
        .replace("&amp;", "&")
    )


# ---- Backup -------------------------------------------------------------------
@dataclass
class R2BackupResult:
    out_dir: Path
    objects: int = 0
    bytes: int = 0
    skipped: int = 0
    failures: list[dict] = field(default_factory=list)
    manifest: Path | None = None
    warnings: list[str] = field(default_factory=list)


def backup_r2(
    *,
    out_dir: Path,
    bucket: str,
    remote: bool,
    wrangler_bin: str,
    config: Path | None = None,
    runner: Callable | None = None,
    mode: str = "keys",
    keys: dict[str, str] | None = None,
    prefix: str = "",
    account_id: str | None = None,
    access_key: str | None = None,
    secret_key: str | None = None,
    force: bool = False,
    progress: bool = True,
) -> R2BackupResult:
    """Download R2 objects into `out_dir/objects/<key>` and write a manifest.

    `mode="keys"` (default) only needs your existing `wrangler login`, so no R2
    credentials are involved at all. `mode="s3"` talks to the S3-compatible
    endpoint, which requires a dedicated **R2 S3 credential pair**:

      R2_ACCOUNT_ID        Cloudflare account ID (the S3 host prefix)
      R2_ACCESS_KEY_ID     R2 "Access Key ID"  (the token's id)
      R2_SECRET_ACCESS_KEY R2 "Secret Access Key" (SHA-256 of the token value)

    A Cloudflare API token (`CLOUDFLARE_API_TOKEN`, the one Wrangler uses) is a
    different credential and is rejected by the S3 endpoint. Likewise a Wrangler
    OAuth login gives you no S3 credentials.
    """
    from .wrangler import Wrangler, default_runner

    result = R2BackupResult(out_dir=out_dir)
    ensure_dir(out_dir)
    objects_dir = ensure_dir(out_dir / "objects")
    manifest_path = out_dir / MANIFEST_NAME

    previous = _load_manifest(manifest_path)
    scope = "remote" if remote else str(config.resolve().parent if config else Path.cwd())
    if previous and (previous.get("bucket") != bucket or previous.get("scope", scope) != scope):
        raise CliError("Backup directory belongs to a different R2 target.", hint="Use a fresh --out-dir.")
    # Older manifests did not record whether the source was local or remote.
    previous_files = {entry["key"]: entry for entry in previous.get("objects", [])} if "scope" in previous else {}

    entries: list[dict] = []
    targets: list[tuple[str, str]] = []

    if mode == "s3":
        missing = [
            name
            for name, value in (
                ("R2_ACCOUNT_ID", account_id),
                ("R2_ACCESS_KEY_ID", access_key),
                ("R2_SECRET_ACCESS_KEY", secret_key),
            )
            if not value
        ]
        if missing:
            raise CliError(
                f"S3 mode needs R2 S3 credentials (missing: {', '.join(missing)})",
                hint=(
                    "These are NOT a Cloudflare API token. Create them at R2 → Overview → "
                    "Manage API Tokens → Create Account API token (Object Read only is enough "
                    "to back up). The page shows an Access Key ID and a Secret Access Key; "
                    "the secret is shown once. R2_ACCOUNT_ID is your Cloudflare account ID."
                ),
            )
        listed = list_objects_s3(
            account_id=account_id,
            bucket=bucket,
            access_key=access_key,
            secret_key=secret_key,
            prefix=prefix,
        )
        for obj in listed:
            targets.append((obj.key, "bucket object"))
        result.warnings.append(
            f"listed {len(listed)} object(s) in {bucket}{(' prefix ' + prefix) if prefix else ''}"
        )
    else:
        for key, reason in sorted((keys or {}).items()):
            targets.append((key, reason))
        if not targets:
            result.warnings.append("no referenced R2 keys found")

    wrangler = Wrangler(bin=wrangler_bin, db="", cwd=Path.cwd(), remote=remote,
                        runner=runner or default_runner, extra_args=("--config", str(config)) if config else ())
    iterator = Progress(total=len(targets), label="Downloading R2") if progress and targets else None

    for i, (key, reason) in enumerate(targets, start=1):
        safe_rel = _safe_relative(key)
        dest = objects_dir / safe_rel
        prior = previous_files.get(key)
        if (
            not force
            and prior
            and dest.exists()
            and dest.stat().st_size == int(prior.get("bytes", -1))
            and sha256_file(dest) == prior.get("sha256")
        ):
            entries.append({**prior, "reason": reason})
            result.skipped += 1
            result.objects += 1
            result.bytes += int(prior.get("bytes", 0))
            if iterator:
                iterator.update(i, extra="cached")
            continue
        try:
            _download_object(wrangler, bucket, key, dest)
            digest = sha256_file(dest)
            size = dest.stat().st_size
            entries.append(
                {
                    "key": key,
                    "path": str(dest.relative_to(out_dir)),
                    "bytes": size,
                    "sha256": digest,
                    "reason": reason,
                    "downloaded_at": utcnow(),
                }
            )
            result.objects += 1
            result.bytes += size
        except CliError as exc:
            result.failures.append({"key": key, "error": str(exc)})
            if iterator:
                iterator.update(i, extra="failed")
            continue
        if iterator:
            iterator.update(i, extra=key[-40:])

    if iterator:
        iterator.finish()

    manifest = {
        "kind": "r2-backup",
        "scope": scope,
        "version": 1,
        "bucket": bucket,
        "mode": mode,
        "prefix": prefix,
        "created_at": utcnow(),
        "objects": entries,
        "failures": result.failures,
    }
    write_text_atomic(manifest_path, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    result.manifest = manifest_path
    return result


def _download_object(wrangler, bucket: str, key: str, dest: Path) -> None:
    ensure_dir(dest.parent)
    if dest.exists():
        dest.unlink()
    wrangler.r2_get(bucket, key, dest)
    if not dest.exists():
        raise CliError(f"wrangler did not create {dest}")
    if dest.stat().st_size == 0:
        # A 0-byte object is legitimate; keep it but nothing more to check.
        return


def _safe_relative(key: str) -> Path:
    parts = []
    for part in key.split("/"):
        if part in ("", ".", ".."):
            continue
        parts.append(part)
    if not parts:
        raise CliError(f"unsafe R2 key: {key!r}")
    return Path(*parts)


def _load_manifest(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


# ---- Restore ------------------------------------------------------------------
@dataclass
class R2RestoreResult:
    uploaded: int = 0
    skipped: int = 0
    failures: list[dict] = field(default_factory=list)


def restore_r2(
    *,
    backup_dir: Path,
    bucket: str,
    remote: bool,
    wrangler_bin: str,
    config: Path | None = None,
    runner: Callable | None = None,
    verify: bool = True,
    dry_run: bool = False,
    progress: bool = True,
) -> R2RestoreResult:
    """Upload every object recorded in `r2-manifest.json` back into a bucket."""
    from .wrangler import Wrangler, default_runner

    manifest_path = backup_dir / MANIFEST_NAME
    if not manifest_path.exists():
        raise CliError(f"{manifest_path} not found", hint="Run `export --mode r2` first.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    entries = manifest.get("objects") or []
    result = R2RestoreResult()
    if manifest.get("failures"):
        result.failures.extend(manifest["failures"])
        return result

    wrangler = Wrangler(bin=wrangler_bin, db="", cwd=Path.cwd(), remote=remote,
                        runner=runner or default_runner, extra_args=("--config", str(config)) if config else ())
    iterator = Progress(total=len(entries), label="Restoring R2") if progress and entries else None

    for i, entry in enumerate(entries, start=1):
        key = str(entry.get("key"))
        local = backup_dir / str(entry.get("path") or "")
        if not local.exists():
            result.failures.append({"key": key, "error": f"missing local file {local}"})
            if iterator:
                iterator.update(i, extra="missing")
            continue
        expected = entry.get("sha256")
        if verify and sha256_file(local) != expected:
            result.failures.append({"key": key, "error": "sha256 mismatch; refusing to upload"})
            if iterator:
                iterator.update(i, extra="bad hash")
            continue
        if dry_run:
            result.skipped += 1
        else:
            try:
                wrangler.r2_put(bucket, key, local)
                result.uploaded += 1
            except CliError as exc:
                result.failures.append({"key": key, "error": str(exc)})
                if iterator:
                    iterator.update(i, extra="failed")
                continue
        if iterator:
            iterator.update(i, extra=key[-40:])

    if iterator:
        iterator.finish()
    return result


# ---- Verification -------------------------------------------------------------
def verify_backup(backup_dir: Path, parsed: ParsedExport | None = None) -> dict:
    """Re-hash every object in a backup directory and compare to the manifest."""
    manifest_path = backup_dir / MANIFEST_NAME
    if not manifest_path.exists():
        raise CliError(f"{manifest_path} not found")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    missing = [str(failure["key"]) for failure in manifest.get("failures", [])]
    corrupt: list[str] = []
    digests: dict[str, str] = {}
    ok = 0
    total_bytes = 0
    for entry in manifest.get("objects") or []:
        local = backup_dir / str(entry.get("path") or "")
        if not local.exists():
            missing.append(str(entry.get("key")))
            continue
        digest = sha256_file(local)
        digests[str(entry["key"])] = digest
        if digest != entry.get("sha256"):
            corrupt.append(str(entry.get("key")))
            continue
        ok += 1
        total_bytes += local.stat().st_size
    references: dict[str, list[int]] = {}
    mismatches = []
    if parsed is not None:
        missing.extend(sorted(keys_from_parsed_export(parsed).keys() - digests.keys() - set(missing)))
        for version in parsed.versions:
            if version.get("storage_mode") != "r2":
                continue
            key = version.get("r2_key")
            if key:
                references.setdefault(key, []).append(version["id"])
            if not key or digests.get(key) != version.get("content_hash"):
                mismatches.append(version["id"])
    return {
        "objects": ok,
        "bytes": total_bytes,
        "missing": missing,
        "corrupt": corrupt,
        "shared_keys": {k: ids for k, ids in references.items() if len(ids) > 1},
        "mismatched_versions": mismatches,
        "ok": not missing and not corrupt and not mismatches,
    }


def describe(result: R2BackupResult) -> str:
    lines = [f"R2 backup: {result.objects} object(s), {human_bytes(result.bytes)}"]
    if result.skipped:
        lines.append(f"  reused from a previous run: {result.skipped}")
    if result.failures:
        lines.append(f"  failures: {len(result.failures)}")
    return "\n".join(lines)
