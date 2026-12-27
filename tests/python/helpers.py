"""Shared helpers for the Python CLI test suite."""

from __future__ import annotations

import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts"
CLI = SCRIPTS / "library_cli.py"
SCHEMA = ROOT / "schema.sql"
FAKE_WRANGLER = ROOT / "tests" / "helpers" / "fake_wrangler.py"

if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))


def new_db(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.executescript(SCHEMA.read_text(encoding="utf-8"))
    return conn


def execute_sql_file(path: Path, db_path: Path) -> None:
    sql = path.read_text(encoding="utf-8")
    assert not re.search(r"^\s*(BEGIN|COMMIT)\b", sql, flags=re.M | re.I), f"transaction wrapper in {path.name}"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(sql)
        conn.commit()
    finally:
        conn.close()


def split_sql_statements(sql: str) -> list[str]:
    """Split on semicolons outside single-quoted strings."""
    out, buf, in_str, i = [], [], False, 0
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


def run_cli(args: list[str], *, env: dict | None = None, cwd: Path | None = None) -> subprocess.CompletedProcess:
    import os

    merged = os.environ.copy()
    merged["NO_COLOR"] = "1"
    merged.update(env or {})
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        capture_output=True,
        text=True,
        env=merged,
        cwd=str(cwd or ROOT),
        timeout=180,
    )


class TempWorkspace(unittest.TestCase):
    """Creates raw/, stage/, state/ and a SQLite-backed fake D1 per test."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="library-test-")
        self.tmp = Path(self._tmp.name)
        self.raw = self.tmp / "raw"
        self.stage = self.tmp / "stage"
        self.state_dir = self.tmp / "state"
        self.out = self.tmp / "out"
        self.db_path = self.tmp / "d1.sqlite3"
        self.r2_dir = self.tmp / "r2"
        self.log_path = self.tmp / "wrangler.log"
        for d in (self.raw, self.state_dir, self.out):
            d.mkdir(parents=True, exist_ok=True)
        self.db = new_db(self.db_path)
        # Also expose the fake Wrangler's storage to in-process library calls.
        self._saved_env = {k: os.environ.get(k) for k in self.env()}
        os.environ.update(self.env())

    def tearDown(self) -> None:
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.db.close()
        self._tmp.cleanup()

    def env(self) -> dict:
        # LIBRARY_R2_BUCKET stands in for the R2_BUCKET_NAME repository variable:
        # the committed wrangler.jsonc only carries a placeholder, so the CLI
        # needs the real name from the environment (as it does in CI).
        return {
            "FAKE_WRANGLER_DB": str(self.db_path),
            "FAKE_WRANGLER_R2_DIR": str(self.r2_dir),
            "FAKE_WRANGLER_LOG": str(self.log_path),
            "LIBRARY_R2_BUCKET": "test-media",
        }

    def snapshot(self, root: Path) -> dict:
        """relative path -> (size, mtime_ns, sha256) for every file under root."""
        import hashlib

        out = {}
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            data = path.read_bytes()
            out[str(path.relative_to(root))] = (
                len(data),
                path.stat().st_mtime_ns,
                hashlib.sha256(data).hexdigest(),
            )
        return out

    def wrangler_cmd(self) -> list[str]:
        return ["--wrangler-bin", str(FAKE_WRANGLER)]

    def count(self, sql: str, params=()) -> int:
        conn = sqlite3.connect(str(self.db_path))
        try:
            row = conn.execute(sql, params).fetchone()
            return int(row[0]) if row else 0
        finally:
            conn.close()

    def one(self, sql: str, params=()):
        conn = sqlite3.connect(str(self.db_path))
        try:
            return conn.execute(sql, params).fetchone()
        finally:
            conn.close()

    def search(self, term: str) -> list:
        conn = sqlite3.connect(str(self.db_path))
        try:
            return conn.execute(
                "SELECT work_slug, chapter_slug FROM chapters_fts WHERE chapters_fts MATCH ?", (f'"{term}"',)
            ).fetchall()
        finally:
            conn.close()

    def logs(self) -> list[dict]:
        import json

        if not self.log_path.exists():
            return []
        return [json.loads(line) for line in self.log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
