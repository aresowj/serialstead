#!/usr/bin/env python3
"""Upload a single file to R2 over the S3 API (SigV4), no AWS CLI needed.

Used by CI to copy an encrypted backup to an offsite bucket.

Environment:
    R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY

Usage:
    python3 scripts/r2_put_file.py ./backup.tar.gz.enc BUCKET KEY
"""

from __future__ import annotations

import hashlib
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib.r2backup import sigv4_headers  # noqa: E402
from lib.util import CliError, human_bytes  # noqa: E402


def put(account_id: str, bucket: str, key: str, local: Path,
        access_key: str, secret_key: str) -> None:
    host = f"{account_id}.r2.cloudflarestorage.com"
    data = local.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    headers = sigv4_headers(
        method="PUT",
        host=host,
        path=f"/{bucket}/{key}",
        query={},
        access_key=access_key,
        secret_key=secret_key,
        payload_hash=digest,
    )
    headers["Host"] = host
    headers["Content-Type"] = "application/octet-stream"
    request = urllib.request.Request(
        f"https://{host}/{bucket}/{key}", data=data, headers=headers, method="PUT"
    )
    try:
        with urllib.request.urlopen(request) as response:
            response.read()
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:400]
        raise CliError(f"R2 PUT failed ({exc.code}) for {bucket}/{key}", hint=body or None) from exc
    except urllib.error.URLError as exc:
        raise CliError(f"Could not reach R2: {exc.reason}") from exc
    print(f"uploaded {bucket}/{key} ({human_bytes(len(data))})")


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    local, bucket, key = Path(argv[0]), argv[1], argv[2]
    if not local.exists():
        print(f"error: {local} not found", file=sys.stderr)
        return 1
    env = {name: os.environ.get(name, "") for name in
           ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")}
    missing = [name for name, value in env.items() if not value]
    if missing:
        print(f"error: missing {', '.join(missing)}", file=sys.stderr)
        return 1
    try:
        put(env["R2_ACCOUNT_ID"], bucket, key, local,
            env["R2_ACCESS_KEY_ID"], env["R2_SECRET_ACCESS_KEY"])
    except CliError as exc:
        print(f"error: {exc}", file=sys.stderr)
        if exc.hint:
            print(exc.hint, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
