#!/usr/bin/env python3
"""Test double for `wrangler` that executes D1 SQL against a local SQLite file.

Usage (from tests):
    FAKE_WRANGLER_DB=/tmp/test.sqlite3 \\
    python3 scripts/library_cli.py ... --wrangler-bin tests/helpers/fake_wrangler.py

Supports the subset of the wrangler CLI the toolkit uses:
    wrangler d1 execute <db> --local/--remote --file <path> [--yes] [--json]
    wrangler d1 execute <db> --local/--remote --command <sql> [--yes] [--json]
    wrangler r2 object put <bucket>/<key> --file <path> [--content-type ...] [--remote]

Every invocation is appended to $FAKE_WRANGLER_LOG (args + outcome) so tests can
assert on the exact command sequence. R2 puts are copied under
$FAKE_WRANGLER_R2_DIR/<bucket>/<key>.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import sys
from pathlib import Path

DB = os.environ.get("FAKE_WRANGLER_DB", ":memory:")
LOG = os.environ.get("FAKE_WRANGLER_LOG")
R2_DIR = Path(os.environ.get("FAKE_WRANGLER_R2_DIR", "./_fake_r2"))


def log(entry: dict) -> None:
    if not LOG:
        return
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def run_sql(sql: str, *, json_mode: bool) -> int:
    conn = connect()
    try:
        statements = _split_statements(sql)
        last_select: list[dict] = []
        for stmt in statements:
            cur = conn.execute(stmt)
            rows = cur.fetchall() if cur.description else []
            if rows:
                last_select = [dict(row) for row in rows]
            elif cur.description:
                last_select = []
        conn.commit()
        if json_mode:
            print(json.dumps([{"results": last_select, "success": True, "meta": {"duration": 0.001}}]))
        else:
            if last_select:
                print(json.dumps(last_select, ensure_ascii=False))
        log({"kind": "sql", "statements": len(statements), "json": json_mode, "selects": last_select})
        return 0
    except sqlite3.Error as exc:
        print(f"fake-wrangler SQL error: {exc}", file=sys.stderr)
        log({"kind": "sql", "error": str(exc)})
        return 1
    finally:
        conn.close()


def _split_statements(sql: str) -> list[str]:
    """Split on semicolons outside single-quoted strings (good enough for tests)."""
    out, buf = [], []
    in_str = False
    i = 0
    while i < len(sql):
        ch = sql[i]
        if in_str:
            buf.append(ch)
            if ch == "'":
                if i + 1 < len(sql) and sql[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_str = False
            i += 1
            continue
        if ch == "'":
            in_str = True
            buf.append(ch)
            i += 1
            continue
        if ch == "-" and i + 1 < len(sql) and sql[i + 1] == "-":
            nl = sql.find("\n", i)
            i = len(sql) if nl < 0 else nl
            continue
        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


def main(argv: list[str]) -> int:
    log({"kind": "invoke", "argv": argv})
    if not argv:
        return 1
    if argv[0] == "d1":
        return _d1(argv[1:])
    if argv[0] == "r2":
        return _r2(argv[1:])
    print(f"fake-wrangler: unsupported command {argv[0]}", file=sys.stderr)
    return 1


def _d1(args: list[str]) -> int:
    if not args or args[0] != "execute":
        print("fake-wrangler: only `d1 execute` is supported", file=sys.stderr)
        return 1
    rest = args[1:]
    # rest: <db> --local|--remote ...flags
    json_mode = "--json" in rest
    sql = None
    file_path = None
    i = 0
    while i < len(rest):
        token = rest[i]
        if token in ("--file", "-f"):
            file_path = rest[i + 1]
            i += 2
            continue
        if token in ("--command", "-c"):
            sql = rest[i + 1]
            i += 2
            continue
        i += 1
    if file_path:
        sql = Path(file_path).read_text(encoding="utf-8")
    if sql is None:
        print("fake-wrangler: no --file or --command", file=sys.stderr)
        return 1
    # Reject transaction wrappers, mirroring D1's --file behaviour in spirit.
    if "BEGIN TRANSACTION" in sql.upper() or "COMMIT;" in sql.upper():
        print("fake-wrangler: transaction wrappers are not allowed", file=sys.stderr)
        return 1
    return run_sql(sql, json_mode=json_mode)


def _r2(args: list[str]) -> int:
    if len(args) < 2 or args[0] != "object":
        print("fake-wrangler: only `r2 object put|get` is supported", file=sys.stderr)
        return 1
    action = args[1]
    if action not in ("put", "get"):
        print(f"fake-wrangler: unsupported r2 object action {action}", file=sys.stderr)
        return 1
    target = args[2] if len(args) > 2 else ""
    file_path = None
    i = 3
    while i < len(args):
        if args[i] == "--file":
            file_path = args[i + 1]
            i += 2
            continue
        i += 1
    if not target or not file_path:
        print(f"fake-wrangler: r2 object {action} needs <bucket>/<key> --file <path>", file=sys.stderr)
        return 1
    source = R2_DIR / target
    if action == "put":
        dest = source
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file_path, dest)
        log({"kind": "r2", "action": "put", "target": target, "bytes": dest.stat().st_size})
        print(f"uploaded {target}")
        return 0
    if not source.exists():
        print(f"fake-wrangler: object not found: {target}", file=sys.stderr)
        log({"kind": "r2", "action": "get", "target": target, "error": "not found"})
        return 1
    dest = Path(file_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, dest)
    log({"kind": "r2", "action": "get", "target": target, "bytes": dest.stat().st_size})
    print(f"downloaded {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
