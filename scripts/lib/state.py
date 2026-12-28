"""Local SQLite state for incremental ingest, bootstrap checkpoints and rollbacks.

This file is the *only* version tracking mechanism (no git). It records:
  * file → chapter mapping with the last ingested SHA-256
  * per-chapter version counters (mirror of D1, for offline diffing)
  * bootstrap run/batch checkpoints so an interrupted first load resumes
  * an append-only audit log of every generated operation
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

from .util import CliError, STATE_FILENAME, sha256_file, utcnow

SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'novel',
  word_count_total INTEGER NOT NULL DEFAULT 0,
  meta_hash TEXT,
  source_dir TEXT,
  cover_r2_key TEXT,
  last_seen_at TEXT,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_slug TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  volume_num INTEGER NOT NULL DEFAULT 1,
  chapter_number INTEGER NOT NULL DEFAULT 1,
  source_path TEXT NOT NULL,
  source_root TEXT,
  imported_hash TEXT,
  content_hash TEXT NOT NULL,
  version_num INTEGER NOT NULL DEFAULT 1,
  word_count INTEGER NOT NULL DEFAULT 0,
  storage_mode TEXT NOT NULL DEFAULT 'inline',
  r2_key TEXT,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE(work_slug, slug)
);

CREATE INDEX IF NOT EXISTS idx_state_chapters_work ON chapters(work_slug);

CREATE TABLE IF NOT EXISTS versions (
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  version_num INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  word_count INTEGER NOT NULL DEFAULT 0,
  storage_mode TEXT NOT NULL DEFAULT 'inline',
  r2_key TEXT,
  source_filename TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chapter_id, version_num)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  command TEXT NOT NULL,
  source_dir TEXT,
  out_dir TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  details TEXT
);

CREATE TABLE IF NOT EXISTS bootstrap_batches (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  batch_index INTEGER NOT NULL,
  filename TEXT NOT NULL,
  sha256 TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  applied_at TEXT,
  error TEXT,
  PRIMARY KEY (run_id, batch_index)
);

CREATE TABLE IF NOT EXISTS r2_uploads (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  source_path TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  uploaded_at TEXT,
  PRIMARY KEY (run_id, key)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  kind TEXT NOT NULL,
  work_slug TEXT,
  chapter_slug TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
"""


@dataclass
class StateChapter:
    id: int
    work_slug: str
    slug: str
    title: str
    volume_num: int
    chapter_number: int
    source_path: str
    content_hash: str
    version_num: int
    word_count: int
    storage_mode: str
    r2_key: str | None
    updated_at: str
    archived_at: str | None
    source_root: str | None
    imported_hash: str | None


class IngestState:
    def __init__(self, path: Path | str):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.path), timeout=30)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.commit()
        self._ensure_column("works", "meta_hash", "TEXT")
        self._ensure_column("works", "cover_r2_key", "TEXT")
        self._ensure_column("chapters", "source_root", "TEXT")
        self._ensure_column("chapters", "imported_hash", "TEXT")
        self._ensure_column("bootstrap_batches", "sha256", "TEXT")
        self._set_meta("schema_version", "5")

    # ---- plumbing ---------------------------------------------------------
    def close(self) -> None:
        try:
            self.conn.close()
        except sqlite3.Error:
            pass

    def __enter__(self) -> "IngestState":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        # Registration helpers may participate in a larger atomic checkpoint.
        if self.conn.in_transaction:
            yield self.conn
            return
        self.conn.execute("BEGIN")
        try:
            yield self.conn
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise

    def _ensure_column(self, table: str, column: str, decl: str) -> None:
        cols = {row["name"] for row in self.conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if column not in cols:
            with self.tx() as c:
                c.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")

    def _set_meta(self, key: str, value: str) -> None:
        with self.tx() as c:
            c.execute("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))

    def get_meta(self, key: str, default: str | None = None) -> str | None:
        row = self.conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default

    def bind_target(self, target: str) -> None:
        """A single checkpoint database must never drive two deployments."""
        with self.tx() as c:
            c.execute("INSERT OR IGNORE INTO meta(key, value) VALUES('target', ?)", (target,))
            if self.get_meta("target") != target:
                raise CliError(
                    "This state directory belongs to a different database or bucket.",
                    hint="Check the config and use a separate --state-dir for each target.",
                )

    # ---- runs / checkpoints ----------------------------------------------
    def begin_run(self, run_id: str, command: str, *, source_dir: str | None = None, out_dir: str | None = None, details: dict | None = None) -> None:
        with self.tx() as c:
            c.execute(
                "INSERT INTO runs (id, command, source_dir, out_dir, status, started_at, details) "
                "VALUES (?, ?, ?, ?, 'running', ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET status = 'running', started_at = excluded.started_at, "
                "details = CASE WHEN excluded.details = '{}' THEN runs.details ELSE excluded.details END",
                (run_id, command, source_dir, out_dir, utcnow(), json.dumps(details or {}, ensure_ascii=False)),
            )

    def get_run(self, run_id: str) -> sqlite3.Row | None:
        return self.conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()

    def update_run_details(self, run_id: str, details: dict) -> None:
        with self.tx() as c:
            c.execute("UPDATE runs SET details = ? WHERE id = ?", (json.dumps(details, ensure_ascii=False), run_id))

    def pending_uploads(self, run_id: str) -> list[sqlite3.Row]:
        return list(
            self.conn.execute(
                "SELECT * FROM r2_uploads WHERE run_id = ? AND status != 'uploaded' ORDER BY key", (run_id,)
            ).fetchall()
        )

    def finish_run(self, run_id: str, status: str = "complete", details: dict | None = None) -> None:
        with self.tx() as c:
            c.execute(
                "UPDATE runs SET status = ?, finished_at = ?, details = COALESCE(?, details) WHERE id = ?",
                (status, utcnow(), json.dumps(details, ensure_ascii=False) if details else None, run_id),
            )

    def register_batch(self, run_id: str, index: int, filename: str, size_bytes: int,
                       sha256: str | None = None) -> None:
        with self.tx() as c:
            c.execute(
                "INSERT INTO bootstrap_batches (run_id, batch_index, filename, size_bytes, sha256, status) "
                "VALUES (?, ?, ?, ?, ?, 'pending') "
                "ON CONFLICT(run_id, batch_index) DO UPDATE SET filename = excluded.filename, "
                "size_bytes = excluded.size_bytes, sha256 = excluded.sha256",
                (run_id, index, filename, size_bytes, sha256),
            )

    def verify_batch(self, run_id: str, index: int, path: Path) -> None:
        row = self.conn.execute(
            "SELECT filename, sha256 FROM bootstrap_batches WHERE run_id = ? AND batch_index = ?",
            (run_id, index),
        ).fetchone()
        if not row or row["filename"] != path.name or not path.is_file() or row["sha256"] != sha256_file(path):
            raise CliError(
                f"SQL batch {path.name} is missing, changed or has no recorded digest.",
                hint="Check --out-dir or start a fresh import without --resume.",
            )

    def mark_batch(self, run_id: str, index: int, status: str, error: str | None = None) -> None:
        with self.tx() as c:
            c.execute(
                "UPDATE bootstrap_batches SET status = ?, applied_at = ?, error = ? WHERE run_id = ? AND batch_index = ?",
                (status, utcnow() if status == "applied" else None, error, run_id, index),
            )

    def pending_batches(self, run_id: str) -> list[sqlite3.Row]:
        return list(
            self.conn.execute(
                "SELECT * FROM bootstrap_batches WHERE run_id = ? ORDER BY batch_index", (run_id,)
            ).fetchall()
        )

    def is_batch_applied(self, run_id: str, index: int) -> bool:
        row = self.conn.execute(
            "SELECT status FROM bootstrap_batches WHERE run_id = ? AND batch_index = ?", (run_id, index)
        ).fetchone()
        return bool(row and row["status"] == "applied")

    def latest_resumable_run(self, command: str = "bootstrap") -> sqlite3.Row | None:
        # `failed` is included: a run that stopped on a bad batch (or a Wrangler
        # crash) is still resumable, and the batch checkpoint table is the
        # authority on what was applied.
        return self.conn.execute(
            "SELECT * FROM runs WHERE command = ? AND status IN ('running', 'interrupted', 'failed') "
            "ORDER BY started_at DESC LIMIT 1",
            (command,),
        ).fetchone()

    # ---- r2 upload checkpoints -------------------------------------------
    def register_upload(self, run_id: str, key: str, sha256: str, size: int, source_path: str | None) -> None:
        with self.tx() as c:
            c.execute(
                "INSERT INTO r2_uploads (run_id, key, sha256, bytes, source_path, status) VALUES (?, ?, ?, ?, ?, 'pending') "
                "ON CONFLICT(run_id, key) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes",
                (run_id, key, sha256, size, source_path),
            )

    def mark_upload(self, run_id: str, key: str, status: str = "uploaded") -> None:
        with self.tx() as c:
            c.execute(
                "UPDATE r2_uploads SET status = ?, uploaded_at = ? WHERE run_id = ? AND key = ?",
                (status, utcnow(), run_id, key),
            )

    def uploaded_keys(self, run_id: str) -> set[str]:
        rows = self.conn.execute(
            "SELECT key FROM r2_uploads WHERE run_id = ? AND status = 'uploaded'", (run_id,)
        ).fetchall()
        return {r["key"] for r in rows}

    # ---- works / chapters -------------------------------------------------
    def upsert_work(
        self,
        slug: str,
        title: str,
        kind: str,
        source_dir: str | None = None,
        cover_r2_key: str | None = None,
    ) -> None:
        # cover_r2_key is COALESCEd: `export --mode r2` without a D1 dump reads it
        # straight from this mirror, so a run that had nothing to say about art
        # must not erase the key an earlier run recorded.
        with self.tx() as c:
            c.execute(
                "INSERT INTO works (slug, title, kind, source_dir, cover_r2_key, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(slug) DO UPDATE SET title = excluded.title, kind = excluded.kind, "
                "source_dir = COALESCE(excluded.source_dir, works.source_dir), "
                "cover_r2_key = COALESCE(excluded.cover_r2_key, works.cover_r2_key), "
                "last_seen_at = excluded.last_seen_at, "
                "archived_at = NULL",
                (slug, title, kind, source_dir, cover_r2_key, utcnow()),
            )

    def get_work_meta_hash(self, slug: str) -> str | None:
        row = self.conn.execute("SELECT meta_hash FROM works WHERE slug = ?", (slug,)).fetchone()
        return row["meta_hash"] if row else None

    def knows_work(self, slug: str) -> bool:
        """True once this state has imported the work, so re-runs can tell a
        first import from a repeat (and not redraw art the browser re-rolled)."""
        return self.conn.execute("SELECT 1 FROM works WHERE slug = ?", (slug,)).fetchone() is not None

    def set_work_meta_hash(self, slug: str, meta_hash: str) -> None:
        with self.tx() as c:
            c.execute("UPDATE works SET meta_hash = ? WHERE slug = ?", (meta_hash, slug))

    def set_work_word_count(self, slug: str, total: int) -> None:
        with self.tx() as c:
            c.execute("UPDATE works SET word_count_total = ? WHERE slug = ?", (total, slug))

    def get_chapter(self, work_slug: str, chapter_slug: str) -> StateChapter | None:
        row = self.conn.execute(
            "SELECT * FROM chapters WHERE work_slug = ? AND slug = ?", (work_slug, chapter_slug)
        ).fetchone()
        return _row_to_chapter(row) if row else None

    def all_works(self) -> list[sqlite3.Row]:
        return list(self.conn.execute("SELECT * FROM works ORDER BY slug").fetchall())

    def chapters_for_work(self, work_slug: str) -> list[StateChapter]:
        rows = self.conn.execute(
            "SELECT * FROM chapters WHERE work_slug = ? AND archived_at IS NULL", (work_slug,)
        ).fetchall()
        return [_row_to_chapter(r) for r in rows]

    def prunable_chapters(self, work_slug: str, source_dir: Path) -> list[StateChapter]:
        # Discovering a chapter through D1 does not make a folder its owner.
        root = str(source_dir.resolve())
        return [ch for ch in self.chapters_for_work(work_slug)
                if ch.source_root == root and ch.imported_hash == ch.content_hash]

    def all_chapters(self) -> list[StateChapter]:
        rows = self.conn.execute("SELECT * FROM chapters WHERE archived_at IS NULL").fetchall()
        return [_row_to_chapter(r) for r in rows]

    def upsert_chapter(
        self,
        *,
        work_slug: str,
        slug: str,
        title: str,
        volume_num: int,
        chapter_number: int,
        source_path: str,
        content_hash: str,
        version_num: int,
        word_count: int,
        storage_mode: str = "inline",
        r2_key: str | None = None,
        source_root: Path | None = None,
    ) -> int:
        with self.tx() as c:
            c.execute(
                "INSERT INTO chapters (work_slug, slug, title, volume_num, chapter_number, source_path, "
                "content_hash, version_num, word_count, storage_mode, r2_key, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(work_slug, slug) DO UPDATE SET title = excluded.title, volume_num = excluded.volume_num, "
                "chapter_number = excluded.chapter_number, source_path = excluded.source_path, "
                "content_hash = excluded.content_hash, version_num = excluded.version_num, "
                "word_count = excluded.word_count, storage_mode = excluded.storage_mode, "
                "r2_key = excluded.r2_key, updated_at = excluded.updated_at, archived_at = NULL",
                (work_slug, slug, title, volume_num, chapter_number, source_path, content_hash,
                 version_num, word_count, storage_mode, r2_key, utcnow()),
            )
            row = c.execute(
                "SELECT id FROM chapters WHERE work_slug = ? AND slug = ?", (work_slug, slug)
            ).fetchone()
            chapter_id = int(row["id"])
            if source_root is not None:
                c.execute("UPDATE chapters SET source_root = ?, imported_hash = ? WHERE id = ?",
                          (str(source_root.resolve()), content_hash, chapter_id))
            c.execute(
                "INSERT OR IGNORE INTO versions (chapter_id, version_num, content_hash, word_count, storage_mode, r2_key, source_filename, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (chapter_id, version_num, content_hash, word_count, storage_mode, r2_key, Path(source_path).name, utcnow()),
            )
            return chapter_id

    def merge_remote_chapter(
        self,
        *,
        work_slug: str,
        work_title: str,
        cover_r2_key: str | None,
        work_word_count: int,
        kind: str,
        slug: str,
        title: str,
        volume_num: int,
        chapter_number: int,
        source_path: str,
        content_hash: str,
        version_num: int,
        word_count: int,
        storage_mode: str,
        r2_key: str | None,
    ) -> None:
        """Mirror D1 without changing ownership or the last local import hash."""
        existing = self.get_chapter(work_slug, slug)
        self.upsert_work(work_slug, work_title, kind, cover_r2_key=cover_r2_key)
        self.set_work_word_count(work_slug, work_word_count)
        self.upsert_chapter(
            work_slug=work_slug,
            slug=slug,
            title=title,
            volume_num=volume_num,
            chapter_number=chapter_number,
            source_path=source_path or existing.source_path if existing else source_path,
            content_hash=content_hash,
            version_num=version_num,
            word_count=word_count,
            storage_mode=storage_mode,
            r2_key=r2_key,
        )

    def archive_chapter(self, work_slug: str, slug: str) -> None:
        with self.tx() as c:
            c.execute(
                "UPDATE chapters SET archived_at = ?, updated_at = ? WHERE work_slug = ? AND slug = ?",
                (utcnow(), utcnow(), work_slug, slug),
            )

    def next_version_num(self, work_slug: str, chapter_slug: str) -> int:
        row = self.conn.execute(
            "SELECT COALESCE(MAX(v.version_num), 0) AS v FROM versions v JOIN chapters c ON c.id = v.chapter_id "
            "WHERE c.work_slug = ? AND c.slug = ?",
            (work_slug, chapter_slug),
        ).fetchone()
        return int(row["v"]) + 1

    def set_active_version(self, work_slug: str, chapter_slug: str, version_num: int) -> None:
        with self.tx() as c:
            row = c.execute(
                "SELECT id FROM chapters WHERE work_slug = ? AND slug = ?", (work_slug, chapter_slug)
            ).fetchone()
            if not row:
                raise KeyError(f"{work_slug}/{chapter_slug} not in state")
            c.execute("UPDATE chapters SET version_num = ?, updated_at = ? WHERE id = ?", (version_num, utcnow(), row["id"]))

    def versions_for(self, work_slug: str, chapter_slug: str) -> list[sqlite3.Row]:
        return list(
            self.conn.execute(
                "SELECT v.* FROM versions v JOIN chapters c ON c.id = v.chapter_id "
                "WHERE c.work_slug = ? AND c.slug = ? ORDER BY v.version_num",
                (work_slug, chapter_slug),
            ).fetchall()
        )

    # ---- audit ------------------------------------------------------------
    def log_event(self, kind: str, *, run_id: str | None = None, work_slug: str | None = None,
                  chapter_slug: str | None = None, detail=None) -> None:
        with self.tx() as c:
            c.execute(
                "INSERT INTO events (run_id, kind, work_slug, chapter_slug, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (run_id, kind, work_slug, chapter_slug, json.dumps(detail, ensure_ascii=False) if detail is not None else None, utcnow()),
            )

    def events(self, run_id: str | None = None, limit: int = 200) -> list[sqlite3.Row]:
        if run_id:
            return list(self.conn.execute("SELECT * FROM events WHERE run_id = ? ORDER BY id DESC LIMIT ?", (run_id, limit)))
        return list(self.conn.execute("SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,)))

    def stats(self) -> dict:
        def one(sql: str) -> int:
            row = self.conn.execute(sql).fetchone()
            return int(row[0]) if row else 0

        return {
            "works": one("SELECT COUNT(*) FROM works"),
            "chapters": one("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"),
            "archived_chapters": one("SELECT COUNT(*) FROM chapters WHERE archived_at IS NOT NULL"),
            "versions": one("SELECT COUNT(*) FROM versions"),
            "words": one("SELECT COALESCE(SUM(word_count_total), 0) FROM works"),
        }


def _row_to_chapter(row: sqlite3.Row) -> StateChapter:
    return StateChapter(
        id=int(row["id"]),
        work_slug=row["work_slug"],
        slug=row["slug"],
        title=row["title"],
        volume_num=int(row["volume_num"]),
        chapter_number=int(row["chapter_number"]),
        source_path=row["source_path"],
        content_hash=row["content_hash"],
        version_num=int(row["version_num"]),
        word_count=int(row["word_count"]),
        storage_mode=row["storage_mode"],
        r2_key=row["r2_key"],
        updated_at=row["updated_at"],
        archived_at=row["archived_at"],
        source_root=row["source_root"],
        imported_hash=row["imported_hash"],
    )


def default_state_path(base_dir: Path | str = ".") -> Path:
    return Path(base_dir) / STATE_FILENAME
