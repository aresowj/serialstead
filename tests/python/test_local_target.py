"""Local SQLite + filesystem media target, migrations, and local backup/restore."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.python.helpers import ROOT, TempWorkspace, run_cli

from lib.local_target import (
    LOCAL_BACKUP_MANIFEST,
    LocalTarget,
    backup_local,
    resolve_local_paths,
    restore_local_dir,
    restore_local_paths,
)
from lib.util import CliError


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def make_work(root: Path, slug: str, title: str, chapters: dict[str, str], *, kind: str = "novel") -> None:
    work = root / slug
    work.mkdir(parents=True, exist_ok=True)
    (work / "work.yaml").write_text(
        f"slug: {slug}\ntitle: {title}\nkind: {kind}\nstatus: completed\n", encoding="utf-8"
    )
    for name, body in chapters.items():
        write(work / name, body)


def sidecar(data_media: Path, key: str) -> dict:
    return json.loads((data_media / ".meta" / f"{key}.json").read_text(encoding="utf-8"))


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class LocalTargetUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="local-target-")
        self.tmp = Path(self._tmp.name)
        self.data = self.tmp / "data"
        self.db = self.data / "serialstead.sqlite3"
        self.media = self.data / "media"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_initializes_schema_from_migrations_and_records_them(self):
        target = LocalTarget(self.db, self.media)
        names = [row["name"] for row in target.query_json("SELECT name FROM d1_migrations ORDER BY name")]
        expected = sorted(path.name for path in (ROOT / "migrations").glob("*.sql"))
        self.assertEqual(names, expected)
        self.assertEqual(target.query_json("SELECT COUNT(*) AS n FROM works"), [{"n": 0}])

        target.execute_sql("INSERT INTO tags (name) VALUES ('alpha')")
        script = self.tmp / "insert.sql"
        script.write_text("INSERT INTO tags (name) VALUES ('beta');\n", encoding="utf-8")
        code, out, err = target.execute_file(script)
        self.assertEqual((code, out, err), (0, "", ""))
        self.assertEqual(
            target.query_json("SELECT name FROM tags ORDER BY name"),
            [{"name": "alpha"}, {"name": "beta"}],
        )

        # Re-opening an initialised database must not re-apply migrations.
        again = LocalTarget(self.db, self.media)
        self.assertEqual(
            again.query_json("SELECT COUNT(*) AS n FROM d1_migrations")[0]["n"], len(expected)
        )
        conn = sqlite3.connect(str(self.db))
        try:
            journal = conn.execute("PRAGMA journal_mode").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(str(journal).lower(), "wal")
        with self.assertRaises(CliError):
            target.execute_sql("INSERT INTO work_tags (work_id, tag_id) VALUES (999, 999)")

    def test_existing_schema_without_d1_migrations_is_baselined_and_upgraded(self):
        expected = sorted(path.name for path in (ROOT / "migrations").glob("*.sql"))

        # A DB created directly from schema.sql has no d1_migrations bookkeeping.
        self.db.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db))
        conn.executescript((ROOT / "schema.sql").read_text(encoding="utf-8"))
        conn.close()
        target = LocalTarget(self.db, self.media)
        self.assertEqual(
            [row["name"] for row in target.query_json("SELECT name FROM d1_migrations ORDER BY name")],
            expected,
        )
        target.execute_sql("INSERT INTO tags (name) VALUES ('schema-only')")

        # A database at the 0001 schema only gets the remaining migrations applied.
        partial_db = self.tmp / "partial" / "serialstead.sqlite3"
        partial_media = self.tmp / "partial" / "media"
        partial_db.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(partial_db))
        conn.executescript((ROOT / "migrations" / "0001_schema.sql").read_text(encoding="utf-8"))
        conn.close()
        partial = LocalTarget(partial_db, partial_media)
        self.assertEqual(
            [row["name"] for row in partial.query_json("SELECT name FROM d1_migrations ORDER BY name")],
            expected,
        )
        conn = sqlite3.connect(str(partial_db))
        try:
            works_cols = {row[1] for row in conn.execute("PRAGMA table_info(works)")}
            self.assertTrue(
                {"lang", "origin", "favorite", "source_url", "source_adapter", "sync_uid"} <= works_cols
            )
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertTrue(
                {"work_covers", "paragraph_illustrations", "tag_aliases", "sync_tombstones"} <= tables
            )
        finally:
            conn.close()

    def test_sql_splitter_handles_comments_and_trigger_bodies(self):
        target = LocalTarget(self.db, self.media)
        target.execute_sql("""
            /* block comment with ; semicolon */
            CREATE TABLE note_log (id INTEGER PRIMARY KEY, msg TEXT);
            CREATE TABLE audit_log (msg TEXT);
            CREATE TRIGGER note_trig AFTER INSERT ON note_log
            BEGIN
              INSERT INTO audit_log VALUES (NEW.msg || ';a');
              INSERT INTO audit_log VALUES (NEW.msg || ';b');
            END;
            INSERT INTO note_log (msg) VALUES ('direct');
        """)
        rows = target.query_json("SELECT msg FROM audit_log ORDER BY rowid")
        self.assertEqual([row["msg"] for row in rows], ["direct;a", "direct;b"])

    def test_media_key_validation_and_traversal_rejection(self):
        target = LocalTarget(self.db, self.media)
        src = self.tmp / "payload.bin"
        src.write_bytes(b"payload")
        bad_keys = [
            "",
            "a\x00b",
            "a\\b",
            "/absolute/path",
            "a//b",
            "./a",
            "a/./b",
            "../escape",
            "a/../b",
            ".",
            "..",
            ".meta",
            ".meta/file.json",
            ".meta/nested/file.json",
            ".META/file.json",
            ".Meta/nested/file.json",
            ".meta./file.json",
            ".meta /file.json",
            ".. /escape",
            "a/.. /b",
            ".../escape",
            "a/... /b",
        ]
        for key in bad_keys:
            with self.subTest(key=key):
                with self.assertRaises(CliError):
                    target.r2_put("local", key, src, content_type="application/octet-stream")
        self.assertFalse((self.data / "escape").exists())

        outside = self.tmp / "outside"
        outside.mkdir()
        link = self.media / "link"
        link.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.symlink(outside, link)
        except (OSError, NotImplementedError):
            return
        with self.assertRaises(CliError):
            target.r2_put("local", "link/escape.txt", src, content_type="text/plain")
        self.assertFalse((outside / "escape.txt").exists())

        # A symlink pointing at .meta must not let a payload land in sidecars.
        meta_link = self.media / "meta-alias"
        try:
            os.symlink(self.media / ".meta", meta_link)
        except (OSError, NotImplementedError):
            return
        with self.assertRaises(CliError):
            target.r2_put("local", "meta-alias/pwn.json", src, content_type="text/plain")
        self.assertFalse((self.media / ".meta" / "pwn.json").exists())

    def test_lock_dir_symlink_is_rejected_without_chmodding_target(self):
        if not hasattr(os, "geteuid") or not hasattr(os, "O_NOFOLLOW"):
            self.skipTest("posix-only lock directory check")
        lock_base = self.tmp / "lock-base"
        lock_base.mkdir()
        external = self.tmp / "external-lock-dir"
        external.mkdir()
        os.chmod(external, 0o755)
        link = lock_base / f"serialstead-locks-{os.geteuid()}"
        try:
            os.symlink(external, link)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks unavailable")
        with patch("lib.local_target.tempfile.gettempdir", return_value=str(lock_base)):
            with self.assertRaises(CliError):
                LocalTarget(self.db, self.media)
        self.assertEqual(stat.S_IMODE(external.stat().st_mode), 0o755)

    def test_portable_lock_fallback_works_and_rejects_symlink(self):
        base = self.tmp / "portable-lock-base"
        base.mkdir()
        with patch("lib.local_target._POSIX_LOCK_DIR_FD", False), patch(
            "lib.local_target.tempfile.gettempdir", return_value=str(base)
        ):
            target = LocalTarget(self.db, self.media)
            target.execute_sql("INSERT INTO tags (name) VALUES ('portable')")
            self.assertEqual(
                target.query_json("SELECT COUNT(*) AS n FROM tags"), [{"n": 1}]
            )

        if not hasattr(os, "geteuid"):
            return
        outside = self.tmp / "portable-outside"
        outside.mkdir()
        os.chmod(outside, 0o755)
        base2 = self.tmp / "portable-lock-base2"
        base2.mkdir()
        uid = os.geteuid() if hasattr(os, "geteuid") else os.environ.get("USERNAME", "user")
        link = base2 / f"serialstead-locks-{uid}"
        try:
            os.symlink(outside, link)
        except (OSError, NotImplementedError):
            return
        with patch("lib.local_target._POSIX_LOCK_DIR_FD", False), patch(
            "lib.local_target.tempfile.gettempdir", return_value=str(base2)
        ):
            with self.assertRaises(CliError):
                LocalTarget(self.db, self.media)
        self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o755)

    def test_sqlite_path_inside_or_equal_media_dir_is_rejected(self):
        media = self.tmp / "custom" / "media"
        media.mkdir(parents=True)
        with self.assertRaises(CliError):
            resolve_local_paths(sqlite=media / "serialstead.sqlite3", media_dir=media)
        with self.assertRaises(CliError):
            resolve_local_paths(sqlite=media, media_dir=media)
        with self.assertRaises(CliError):
            LocalTarget(media / "serialstead.sqlite3", media)
        self.assertFalse((media / "serialstead.sqlite3").exists())

    def test_meta_directory_symlink_escape_is_rejected(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        self.media.mkdir(parents=True, exist_ok=True)
        try:
            os.symlink(outside, self.media / ".meta")
        except (OSError, NotImplementedError):
            self.skipTest("symlinks unavailable")
        target = LocalTarget(self.db, self.media)
        src = self.tmp / "payload.bin"
        src.write_bytes(b"payload")
        with self.assertRaises(CliError):
            target.r2_put("local", "chapters/book/body.md", src, content_type="text/markdown")
        self.assertFalse((outside / "chapters").exists())

    def test_r2_put_writes_payload_and_exact_sidecar_metadata(self):
        target = LocalTarget(self.db, self.media)
        src = self.tmp / "body.md"
        payload = b"hello **world**\n"
        src.write_bytes(payload)
        key = "chapters/book/body.md"
        target.r2_put("local", key, src, content_type="text/markdown")
        self.assertEqual((self.media / key).read_bytes(), payload)
        meta = sidecar(self.media, key)
        self.assertEqual(set(meta), {"contentType", "etag"})
        self.assertEqual(meta["contentType"], "text/markdown")
        self.assertEqual(meta["etag"], f'"{sha256_bytes(payload)[:16]}"')

        # Replacing the payload updates both the bytes and the sidecar atomically.
        new_payload = b"second revision\n"
        src.write_bytes(new_payload)
        target.r2_put("local", key, src, content_type="text/plain")
        self.assertEqual((self.media / key).read_bytes(), new_payload)
        meta = sidecar(self.media, key)
        self.assertEqual(meta["contentType"], "text/plain")
        self.assertEqual(meta["etag"], f'"{sha256_bytes(new_payload)[:16]}"')

    def test_atomic_write_cleanup_on_failure(self):
        target = LocalTarget(self.db, self.media)
        key = "media/book/cover.png"
        src = self.tmp / "cover.png"
        src.write_bytes(b"old payload")
        target.r2_put("local", key, src, content_type="image/png")
        old_sidecar = (self.media / ".meta" / f"{key}.json").read_bytes()

        src.write_bytes(b"new payload")
        real_replace = os.replace

        def fail_payload(tmp, dest):
            if Path(tmp).name.startswith(".tmp-") and str(dest).endswith("cover.png"):
                raise OSError("disk full")
            return real_replace(tmp, dest)

        with patch("lib.local_target.os.replace", side_effect=fail_payload):
            with self.assertRaises(CliError):
                target.r2_put("local", key, src, content_type="image/png")
        self.assertEqual((self.media / key).read_bytes(), b"old payload")
        self.assertEqual((self.media / ".meta" / f"{key}.json").read_bytes(), old_sidecar)
        self.assertEqual(list(self.media.rglob(".tmp-*")), [])

        def fail_sidecar(tmp, dest):
            if str(dest).endswith(".json"):
                raise OSError("disk full")
            return real_replace(tmp, dest)

        with patch("lib.local_target.os.replace", side_effect=fail_sidecar):
            with self.assertRaises(CliError):
                target.r2_put("local", key, src, content_type="image/png")
        self.assertEqual((self.media / key).read_bytes(), b"old payload")
        self.assertEqual((self.media / ".meta" / f"{key}.json").read_bytes(), old_sidecar)
        self.assertEqual(list(self.media.rglob(".tmp-*")), [])


class LocalCliTests(TempWorkspace):
    def setUp(self) -> None:
        super().setUp()
        self.data = self.tmp / "data"
        self.media = self.data / "media"
        self.local_db = self.data / "serialstead.sqlite3"

    def target_sqlite(self, path: Path | None = None) -> sqlite3.Connection:
        conn = sqlite3.connect(str(path or self.local_db))
        conn.row_factory = sqlite3.Row
        return conn

    def test_bootstrap_apply_creates_db_media_covers_and_migrations(self):
        write(self.raw / "novels" / "book" / "001-c1.md", "# C1\n\nParagraph one alphaword.\n")
        write(self.raw / "novels" / "book" / "002-c2.md", "# C2\n\nParagraph two betaword.\n")
        plan = self.tmp / "bootstrap-plan.yaml"
        scan = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ], env=self.env())
        self.assertEqual(scan.returncode, 0, scan.stderr + scan.stdout)
        apply = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir),
            "--apply", "--data-dir", str(self.data), "--quiet",
        ], env=self.env())
        self.assertEqual(apply.returncode, 0, apply.stderr + apply.stdout)
        self.assertEqual(self.logs(), [], "local target must not invoke wrangler")

        conn = self.target_sqlite()
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM works").fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chapters").fetchone()[0], 2)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chapters_fts").fetchone()[0], 2)
            expected_migrations = sorted(p.name for p in (ROOT / "migrations").glob("*.sql"))
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM d1_migrations").fetchone()[0],
                len(expected_migrations),
            )
            names = [row[0] for row in conn.execute("SELECT name FROM d1_migrations ORDER BY name")]
            self.assertEqual(names, expected_migrations)
            cover_key = conn.execute("SELECT cover_r2_key FROM works WHERE slug='book'").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(cover_key, "covers/book.svg")
        cover_file = self.media / cover_key
        self.assertTrue(cover_file.is_file())
        meta = sidecar(self.media, cover_key)
        self.assertEqual(meta["contentType"], "image/svg+xml")
        self.assertEqual(meta["etag"], f'"{sha256_bytes(cover_file.read_bytes())[:16]}"')

    def test_local_bootstrap_honors_fts_tokenizer(self):
        write(self.raw / "notes" / "n.md", "# Note\n\nPorter tokenized body.\n")
        plan = self.tmp / "plan-tokenizer.yaml"
        scan = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ], env=self.env())
        self.assertEqual(scan.returncode, 0, scan.stderr + scan.stdout)
        apply = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir),
            "--apply", "--data-dir", str(self.data),
            "--fts-tokenizer", "porter unicode61", "--quiet",
        ], env=self.env())
        self.assertEqual(apply.returncode, 0, apply.stderr + apply.stdout)
        conn = self.target_sqlite()
        try:
            sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE name='chapters_fts'"
            ).fetchone()[0]
        finally:
            conn.close()
        self.assertIn("porter unicode61", sql)

    def test_cli_rejects_sqlite_inside_media_dir(self):
        make_work(self.stage, "novel-a", "Novel A", {"001-one.md": "# One\n\nBody.\n"})
        media = self.tmp / "overlap-media"
        media.mkdir(parents=True)
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir),
            "--sqlite", str(media / "serialstead.sqlite3"),
            "--media-dir", str(media), "--quiet",
        ], env=self.env())
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("media", proc.stderr.lower())
        self.assertFalse((media / "serialstead.sqlite3").exists())

    def test_ingest_spillover_covers_rollback_and_sqlite_media_flags(self):
        work_a = self.stage / "novel-a"
        make_work(
            self.stage,
            "novel-a",
            "Novel A",
            {
                "001-normal.md": "# One\n\nOriginal token alphaword.\n",
                "002-big.md": "# Big\n\nuniquebig " + ("word " * 20_000),
            },
        )
        media_dir = work_a / "media"
        media_dir.mkdir(parents=True, exist_ok=True)
        (media_dir / "cover.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        meta_file = work_a / "work.yaml"
        meta_file.write_text(
            meta_file.read_text(encoding="utf-8") + "cover: media/cover.png\n", encoding="utf-8"
        )
        make_work(
            self.stage,
            "novel-b",
            "Novel B",
            {"001-note.md": "# Note\n\nSmall chapter gammaword.\n"},
        )
        # Exercise the explicit --sqlite + --media-dir pair for ingest.
        custom_db = self.data / "custom.sqlite3"
        custom_media = self.data / "custom-media"
        ingest = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--sqlite", str(custom_db),
            "--media-dir", str(custom_media), "--r2-spillover", "--quiet",
        ], env=self.env())
        self.assertEqual(ingest.returncode, 0, ingest.stderr + ingest.stdout)
        self.assertEqual(self.logs(), [])

        conn = self.target_sqlite(custom_db)
        try:
            big = conn.execute(
                "SELECT storage_mode, r2_key FROM chapter_versions "
                "WHERE chapter_id = (SELECT id FROM chapters WHERE slug='002-big')"
            ).fetchone()
            self.assertEqual(big["storage_mode"], "r2")
            self.assertTrue(big["r2_key"].startswith("chapters/"))
            big_file = custom_media / big["r2_key"]
            self.assertTrue(big_file.is_file())
            self.assertIn("uniquebig", big_file.read_text(encoding="utf-8"))
            big_meta = sidecar(custom_media, big["r2_key"])
            self.assertEqual(
                big_meta["etag"], f'"{sha256_bytes(big_file.read_bytes())[:16]}"'
            )
            cover_a = conn.execute("SELECT cover_r2_key FROM works WHERE slug='novel-a'").fetchone()[0]
            cover_b = conn.execute("SELECT cover_r2_key FROM works WHERE slug='novel-b'").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(cover_a, "media/novel-a/cover.png")
        self.assertEqual((custom_media / cover_a).read_bytes(), b"\x89PNG\r\n\x1a\nfake")
        self.assertEqual(sidecar(custom_media, cover_a)["contentType"], "image/png")
        self.assertEqual(cover_b, "covers/novel-b.svg")
        self.assertTrue((custom_media / cover_b).is_file())
        self.assertEqual(sidecar(custom_media, cover_b)["contentType"], "image/svg+xml")

        # Upgrade chapter 001-normal, then roll back to v1 on a --data-dir target.
        state2 = self.tmp / "state2"
        write(self.stage / "novel-a" / "001-normal.md", "# One\n\nRevised token betaword.\n")
        ingest2 = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(state2), "--data-dir", str(self.data),
            "--r2-spillover", "--quiet",
        ], env=self.env())
        self.assertEqual(ingest2.returncode, 0, ingest2.stderr + ingest2.stdout)
        self.assertTrue(self.local_db.is_file())

        body = self.tmp / "body-v1.md"
        body.write_text("# One\n\nOriginal token alphaword.\n", encoding="utf-8")
        rollback = run_cli([
            "rollback", "--work", "novel-a", "--chapter", "001-normal", "--version", "1",
            "--out-dir", str(self.tmp / "rollback"), "--body-file", str(body),
            "--state-dir", str(state2), "--data-dir", str(self.data),
            "--apply", "--quiet",
        ], env=self.env())
        self.assertEqual(rollback.returncode, 0, rollback.stderr + rollback.stdout)

        conn = self.target_sqlite()
        try:
            active = conn.execute(
                "SELECT cv.version_num FROM chapters c JOIN chapter_versions cv "
                "ON cv.id = c.active_version_id WHERE c.slug='001-normal'"
            ).fetchone()[0]
            self.assertEqual(active, 1)
            hits = [row[0] for row in conn.execute(
                "SELECT chapter_slug FROM chapters_fts WHERE chapters_fts MATCH ?", ('"alphaword"',)
            )]
            self.assertEqual(hits, ["001-normal"])
            replaced = list(conn.execute(
                "SELECT chapter_slug FROM chapters_fts WHERE chapters_fts MATCH ?", ('"betaword"',)
            ))
            self.assertEqual(replaced, [])
        finally:
            conn.close()

    def test_local_backup_and_restore_round_trip_with_wal_and_manifest(self):
        make_work(
            self.stage,
            "novel-a",
            "Novel A",
            {"001-one.md": "# One\n\nBackup body deltaword.\n"},
        )
        ingest = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--data-dir", str(self.data), "--quiet",
        ], env=self.env())
        self.assertEqual(ingest.returncode, 0, ingest.stderr + ingest.stdout)

        # Keep a committed row in the WAL (no checkpoint) while backing up.
        live = sqlite3.connect(str(self.local_db))
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("PRAGMA wal_autocheckpoint=0")
        live.execute("INSERT INTO tags (name) VALUES ('wal-only-row')")
        live.commit()
        backup_dir = self.tmp / "backup"
        try:
            backup = run_cli([
                "export", "--mode", "local-backup", "--data-dir", str(self.data),
                "--out-dir", str(backup_dir), "--quiet",
            ], env=self.env())
        finally:
            live.close()
        self.assertEqual(backup.returncode, 0, backup.stderr + backup.stdout)
        self.assertTrue((backup_dir / "serialstead.sqlite3").is_file())
        manifest = json.loads((backup_dir / LOCAL_BACKUP_MANIFEST).read_text(encoding="utf-8"))
        files = manifest["files"]
        self.assertIn("serialstead.sqlite3", files)
        self.assertTrue(any(name.startswith("media/.meta/") for name in files))
        self.assertTrue(any(name.startswith("media/covers/") for name in files))
        for rel, entry in files.items():
            data = (backup_dir / rel).read_bytes()
            self.assertEqual(entry["sha256"], sha256_bytes(data))
            self.assertEqual(entry["bytes"], len(data))

        # Restoring into a fresh data dir yields the same content, including the WAL row.
        restored = self.tmp / "restored-data"
        restore = run_cli([
            "export", "--mode", "local-restore", "--from-dir", str(backup_dir),
            "--data-dir", str(restored), "--quiet",
        ], env=self.env())
        self.assertEqual(restore.returncode, 0, restore.stderr + restore.stdout)
        conn = self.target_sqlite(restored / "serialstead.sqlite3")
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM works").fetchone()[0], 1)
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM tags WHERE name='wal-only-row'").fetchone()[0], 1
            )
            hits = [row[0] for row in conn.execute(
                "SELECT chapter_slug FROM chapters_fts WHERE chapters_fts MATCH ?", ('"deltaword"',)
            )]
            self.assertEqual(hits, ["001-one"])
        finally:
            conn.close()
        self.assertEqual(
            (restored / "media" / "covers" / "novel-a.svg").read_bytes(),
            (self.media / "covers" / "novel-a.svg").read_bytes(),
        )
        self.assertEqual(
            sidecar(restored / "media", "covers/novel-a.svg"),
            sidecar(self.media, "covers/novel-a.svg"),
        )

        # Refuse to overwrite a non-empty target unless --force is given.
        refused = run_cli([
            "export", "--mode", "local-restore", "--from-dir", str(backup_dir),
            "--data-dir", str(restored), "--quiet",
        ], env=self.env())
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("--force", refused.stderr)

        # --force replaces the target.
        conn = self.target_sqlite(restored / "serialstead.sqlite3")
        try:
            conn.execute("INSERT INTO tags (name) VALUES ('stale-target-row')")
            conn.commit()
        finally:
            conn.close()
        forced = run_cli([
            "export", "--mode", "local-restore", "--from-dir", str(backup_dir),
            "--data-dir", str(restored), "--force", "--quiet",
        ], env=self.env())
        self.assertEqual(forced.returncode, 0, forced.stderr + forced.stdout)
        conn = self.target_sqlite(restored / "serialstead.sqlite3")
        try:
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM tags WHERE name='stale-target-row'").fetchone()[0], 0
            )
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM tags WHERE name='wal-only-row'").fetchone()[0], 1
            )
        finally:
            conn.close()

        # Backing up into a non-empty directory is refused without --force.
        again = run_cli([
            "export", "--mode", "local-backup", "--data-dir", str(self.data),
            "--out-dir", str(backup_dir), "--quiet",
        ], env=self.env())
        self.assertNotEqual(again.returncode, 0)
        self.assertIn("--force", again.stderr)
        forced_backup = run_cli([
            "export", "--mode", "local-backup", "--data-dir", str(self.data),
            "--out-dir", str(backup_dir), "--force", "--quiet",
        ], env=self.env())
        self.assertEqual(forced_backup.returncode, 0, forced_backup.stderr + forced_backup.stdout)

        # A tampered backup file fails manifest verification.
        target_file = backup_dir / "media" / "covers" / "novel-a.svg"
        target_file.write_bytes(target_file.read_bytes() + b"tamper")
        tampered = run_cli([
            "export", "--mode", "local-restore", "--from-dir", str(backup_dir),
            "--data-dir", str(self.tmp / "tampered-target"), "--quiet",
        ], env=self.env())
        self.assertNotEqual(tampered.returncode, 0)
        self.assertIn("checksum", tampered.stderr.lower())
        self.assertFalse((self.tmp / "tampered-target").exists())

    def test_backup_and_restore_helpers_cleanup_and_restore_paths(self):
        target = LocalTarget(self.local_db, self.media)
        src = self.tmp / "body.md"
        src.write_bytes(b"body")
        target.r2_put("local", "chapters/book/body.md", src, content_type="text/markdown")
        out = self.tmp / "helper-backup"
        result = backup_local(self.local_db, self.media, out)
        self.assertTrue(Path(result["manifest"]).is_file())

        restored = self.tmp / "helper-restored"
        restore_local_dir(out, restored)
        self.assertTrue((restored / "serialstead.sqlite3").is_file())
        self.assertTrue((restored / "media" / "chapters" / "book" / "body.md").is_file())

        # Failed restore into a fresh dir cleans its staging directory.
        bad = self.tmp / "bad-backup"
        bad.mkdir()
        (bad / LOCAL_BACKUP_MANIFEST).write_text(json.dumps({
            "format": "serialstead-local-backup",
            "version": 1,
            "files": {"serialstead.sqlite3": {"sha256": "0" * 64, "bytes": 0}},
        }), encoding="utf-8")
        with self.assertRaises(CliError):
            restore_local_dir(bad, self.tmp / "bad-target")
        self.assertEqual(list(self.tmp.glob(".tmp-restore-*")), [])

    def test_explicit_path_restore_fresh_force_and_failure_rollback(self):
        target = LocalTarget(self.local_db, self.media)
        src = self.tmp / "body.md"
        src.write_bytes(b"new body")
        target.r2_put("local", "chapters/book/body.md", src, content_type="text/markdown")
        out = self.tmp / "explicit-backup"
        backup_local(self.local_db, self.media, out)

        # Fresh restore into separate --sqlite/--media-dir paths.
        fresh_root = self.tmp / "fresh"
        fresh_db = fresh_root / "lib.sqlite3"
        fresh_media = fresh_root / "media"
        restore_local_paths(out, fresh_db, fresh_media)
        self.assertTrue(fresh_db.is_file())
        self.assertEqual((fresh_media / "chapters/book/body.md").read_bytes(), b"new body")

        # Existing target with uncheckpointed WAL rows and old media.
        old_root = self.tmp / "old"
        old_db = old_root / "old.sqlite3"
        old_media = old_root / "media"
        old_target = LocalTarget(old_db, old_media)
        old_target.execute_sql("INSERT INTO tags (name) VALUES ('old-row')")
        old_src = self.tmp / "old.txt"
        old_src.write_bytes(b"old media")
        old_target.r2_put("local", "old/file.txt", old_src, content_type="text/plain")
        live = sqlite3.connect(str(old_db))
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("PRAGMA wal_autocheckpoint=0")
        live.execute("INSERT INTO tags (name) VALUES ('old-wal-row')")
        live.commit()
        try:
            real_replace = os.replace

            def fail_final_db(tmp_path, dest):
                if Path(dest).resolve() == old_db.resolve() and Path(tmp_path).name.startswith(".tmp-restore-"):
                    raise OSError("disk full")
                return real_replace(tmp_path, dest)

            with patch("lib.local_target.os.replace", side_effect=fail_final_db):
                with self.assertRaises(CliError):
                    restore_local_paths(out, old_db, old_media, force=True)
            rows = {
                row[0] for row in live.execute("SELECT name FROM tags WHERE name LIKE 'old-%'").fetchall()
            }
            self.assertEqual(rows, {"old-row", "old-wal-row"})
            self.assertEqual((old_media / "old/file.txt").read_bytes(), b"old media")
            self.assertFalse((old_media / "chapters").exists())
            self.assertEqual(list(old_root.glob(".tmp-*")), [])
            self.assertEqual(list(old_root.glob(".*.old-*")), [])
        finally:
            live.close()

        restore_local_paths(out, old_db, old_media, force=True)
        conn = sqlite3.connect(str(old_db))
        try:
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM tags WHERE name LIKE 'old-%'").fetchone()[0], 0
            )
        finally:
            conn.close()
        self.assertEqual((old_media / "chapters/book/body.md").read_bytes(), b"new body")
        self.assertFalse((old_media / "old/file.txt").exists())

    def test_backup_and_restore_reject_overlapping_paths(self):
        target = LocalTarget(self.local_db, self.media)
        src = self.tmp / "body.md"
        src.write_bytes(b"body")
        target.r2_put("local", "chapters/book/body.md", src, content_type="text/markdown")

        # Backup into the media tree or the live data dir is refused.
        with self.assertRaises(CliError):
            backup_local(self.local_db, self.media, self.media / "nested")
        self.assertFalse((self.media / "nested").exists())
        with self.assertRaises(CliError):
            backup_local(self.local_db, self.media, self.data, force=True)
        self.assertTrue(self.local_db.is_file())
        self.assertTrue((self.media / "chapters/book/body.md").is_file())

        # Backup kept inside the restore target is refused without deleting it.
        inside_backup = self.data / "backup"
        backup_local(self.local_db, self.media, inside_backup)
        with self.assertRaises(CliError):
            restore_local_dir(inside_backup, self.data, force=True)
        self.assertTrue((inside_backup / LOCAL_BACKUP_MANIFEST).is_file())
        self.assertTrue(self.local_db.is_file())

        # Explicit-path restore refuses a backup inside the replaced media tree.
        good_backup = self.tmp / "good-backup"
        backup_local(self.local_db, self.media, good_backup)
        nested_backup = self.media / "nested-backup"
        shutil.copytree(good_backup, nested_backup)
        with self.assertRaises(CliError):
            restore_local_paths(nested_backup, self.local_db, self.media, force=True)
        self.assertTrue((nested_backup / LOCAL_BACKUP_MANIFEST).is_file())
        self.assertTrue((self.media / "chapters/book/body.md").is_file())

    def test_restore_handles_stale_journal_sidecar(self):
        source = LocalTarget(self.local_db, self.media)
        src = self.tmp / "body.md"
        src.write_bytes(b"new body")
        source.r2_put("local", "chapters/book/body.md", src, content_type="text/markdown")
        out = self.tmp / "journal-backup"
        backup_local(self.local_db, self.media, out)

        old_root = self.tmp / "old-journal"
        old_db = old_root / "old.sqlite3"
        old_media = old_root / "media"
        old = LocalTarget(old_db, old_media)
        old.execute_sql("INSERT INTO tags (name) VALUES ('old-row')")
        journal = Path(f"{old_db}-journal")
        journal.write_bytes(b"hot journal")
        with self.assertRaises(CliError):
            restore_local_paths(out, old_db, old_media, force=False)

        real_replace = os.replace

        def fail_final_db(tmp_path, dest):
            if Path(dest).resolve() == old_db.resolve() and Path(tmp_path).name.startswith(".tmp-restore-"):
                raise OSError("disk full")
            return real_replace(tmp_path, dest)

        with patch("lib.local_target.os.replace", side_effect=fail_final_db):
            with self.assertRaises(CliError):
                restore_local_paths(out, old_db, old_media, force=True)
        self.assertEqual(journal.read_bytes(), b"hot journal")
        conn = sqlite3.connect(str(old_db))
        try:
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM tags WHERE name='old-row'").fetchone()[0], 1
            )
        finally:
            conn.close()

        restore_local_paths(out, old_db, old_media, force=True)
        self.assertFalse(journal.exists())
        self.assertEqual((old_media / "chapters/book/body.md").read_bytes(), b"new body")

    def test_manifest_rejects_traversal_and_case_variant_meta(self):
        target = LocalTarget(self.local_db, self.media)
        src = self.tmp / "body.md"
        src.write_bytes(b"body")
        target.r2_put("local", "chapters/book/body.md", src, content_type="text/markdown")
        for i, bad_rel in enumerate((
            "../escape",
            "media/../escape",
            "media/.META/file.json",
            "media/.meta./file.json",
            "media/a/../file.json",
            "media/.. /escape",
            "media/.../escape",
        )):
            with self.subTest(rel=bad_rel):
                out = self.tmp / f"bad-manifest-{i}"
                backup_local(self.local_db, self.media, out)
                manifest_path = out / LOCAL_BACKUP_MANIFEST
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                manifest["files"][bad_rel] = manifest["files"]["serialstead.sqlite3"]
                manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
                with self.assertRaises(CliError):
                    restore_local_dir(out, self.tmp / f"bad-target-{i}")


if __name__ == "__main__":
    unittest.main()
