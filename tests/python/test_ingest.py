"""Incremental ingest: dedupe, versioning, pruning, split, state safety."""

from __future__ import annotations

import json
import sqlite3
import unittest
from pathlib import Path

from tests.python.helpers import TempWorkspace, run_cli, split_sql_statements

from lib.util import sha256_text


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def make_work(root: Path, slug: str, title: str, chapters: dict[str, str], *, kind: str = "novel") -> None:
    work = root / slug
    work.mkdir(parents=True, exist_ok=True)
    (work / "work.yaml").write_text(
        f"slug: {slug}\ntitle: {title}\nkind: {kind}\nstatus: completed\n", encoding="utf-8"
    )
    for name, body in chapters.items():
        write(work / name, body)


class IngestTests(TempWorkspace):
    def ingest(self, *extra: str, db: bool = True) -> "subprocess.CompletedProcess":
        args = [
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir),
        ]
        if db:
            args += ["--db", "library", *self.wrangler_cmd()]
        if extra:
            args += list(extra)
        return run_cli(args, env=self.env())

    def setUp(self) -> None:
        super().setUp()
        self.stage = self.tmp / "source"
        make_work(
            self.stage,
            "novel-a",
            "Novel A",
            {
                "001-one.md": "# One\n\nFirst chapter body with uniqueword.\n\nSecond paragraph.",
                "002-two.md": "# Two\n\nSecond chapter body.\n",
            },
        )

    def test_refuses_to_emit_into_the_source_tree(self):
        # `ingest` writes batches and (with --r2-spillover) split parts; pointing
        # --out-dir at the source would put generated files among the chapters.
        for out_dir in (self.stage, self.stage / "_sql"):
            proc = run_cli([
                "ingest", "--source", str(self.stage), "--out-dir", str(out_dir),
                "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(),
            ], env=self.env())
            self.assertNotEqual(proc.returncode, 0, out_dir)
            self.assertIn("read-only", (proc.stderr + proc.stdout).lower())
        self.assertEqual([p.name for p in self.stage.rglob("batch_*.sql")], [])

    def test_first_ingest_creates_work_chapters_and_fts(self):
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 1)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 2)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), 2)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), 2)
        self.assertEqual(len(self.search("uniqueword")), 1)

        # Second run: no changes, no new versions.
        before = self.count("SELECT COUNT(*) FROM chapter_versions")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("No changes", proc.stdout)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), before)

    def test_changed_file_increments_version_and_resyncs_fts(self):
        self.ingest()
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nRewritten body with differentword.\n")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("updated", proc.stdout.lower())
        active = self.one(
            """SELECT cv.version_num FROM chapters c JOIN chapter_versions cv ON cv.id = c.active_version_id
               WHERE c.slug = '001-one'"""
        )
        self.assertEqual(active[0], 2)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions WHERE chapter_id = (SELECT id FROM chapters WHERE slug='001-one')"), 2)
        self.assertEqual(len(self.search("uniqueword")), 0, "old text must leave the active index")
        self.assertEqual(len(self.search("differentword")), 1)
        # History preserved.
        old = self.one(
            """SELECT body_text FROM chapter_versions WHERE chapter_id = (SELECT id FROM chapters WHERE slug='001-one')
               AND version_num = 1"""
        )
        self.assertIn("uniqueword", old[0])

    def test_ingest_appends_on_top_of_a_browser_created_version(self):
        """A web edit is invisible to local state; an import must not overwrite it.

        The version number is chosen in SQL (MAX + 1) so the import lands after
        whatever the browser already saved instead of colliding with it.
        """
        self.ingest()
        chapter_id = self.one("SELECT id FROM chapters WHERE slug='001-one'")[0]
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                "INSERT INTO chapter_versions (chapter_id, version_num, content_hash, storage_mode, body_text, "
                "word_count, source_filename, created_at) VALUES (?, 2, 'webhash', 'inline', ?, 3, 'web:edit', ?)",
                (chapter_id, "Web edited body.", "2026-01-01T00:00:00.000Z"),
            )
            conn.execute(
                "UPDATE chapters SET active_version_id = "
                "(SELECT id FROM chapter_versions WHERE chapter_id=? AND version_num=2) WHERE id=?",
                (chapter_id, chapter_id),
            )
            conn.commit()
        finally:
            conn.close()

        write(self.stage / "novel-a" / "001-one.md", "# One\n\nFile changed after a web edit.\n")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)

        active = self.one(
            "SELECT cv.version_num FROM chapters c JOIN chapter_versions cv ON cv.id = c.active_version_id "
            "WHERE c.slug = '001-one'"
        )
        self.assertEqual(active[0], 3, "import should append a new version, not collide")
        web = self.one(
            "SELECT body_text FROM chapter_versions WHERE chapter_id = ? AND version_num = 2", (chapter_id,)
        )
        self.assertEqual(web[0], "Web edited body.", "the browser version must remain untouched")
        self.assertEqual(
            self.count("SELECT COUNT(*) FROM chapter_versions WHERE chapter_id = ?", (chapter_id,)), 3
        )
        # The append must be decided in SQL, not from the (possibly stale) state.
        sql = "".join(p.read_text(encoding="utf-8") for p in sorted(self.out.glob("import_*.sql")))
        self.assertIn("MAX(version_num)", sql)
        self.assertIn("DO NOTHING", sql)

    def test_identical_rewrite_is_not_a_new_version(self):
        self.ingest()
        before = self.count("SELECT COUNT(*) FROM chapter_versions")
        # Touch mtime only.
        path = self.stage / "novel-a" / "001-one.md"
        text = path.read_text(encoding="utf-8")
        with path.open("w", encoding="utf-8") as fh:
            fh.write(text)
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), before)

    def test_missing_file_is_untouched_without_prune(self):
        self.ingest()
        (self.stage / "novel-a" / "002-two.md").unlink()
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"), 2)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), 2)

    def test_prune_soft_deletes_and_preserves_history(self):
        self.ingest()
        (self.stage / "novel-a" / "002-two.md").unlink()
        proc = self.ingest("--prune")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        row = self.one("SELECT archived_at, active_version_id FROM chapters WHERE slug='002-two'")
        self.assertIsNotNone(row[0])
        self.assertIsNone(row[1])
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts WHERE chapter_slug='002-two'"), 0)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions WHERE chapter_id=(SELECT id FROM chapters WHERE slug='002-two')"), 1)
        # Un-pruning by restoring the file works.
        write(self.stage / "novel-a" / "002-two.md", "# Two\n\nRestored.\n")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        row = self.one("SELECT archived_at, active_version_id FROM chapters WHERE slug='002-two'")
        self.assertIsNone(row[0])
        self.assertIsNotNone(row[1])

    def test_prune_removes_entirely_missing_work_and_archives_it(self):
        self.ingest()
        import shutil
        shutil.rmtree(self.stage / "novel-a")
        proc = self.ingest("--prune", "--allow-empty-prune")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"), 0)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), 0)
        row = self.one("SELECT archived_at FROM works WHERE slug='novel-a'")
        self.assertIsNotNone(row[0])
        # Restoring the directory unarchives the work.
        write(self.stage / "novel-a" / "work.yaml", "slug: novel-a\ntitle: Novel A\nkind: novel\n")
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nBack again.\n")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIsNone(self.one("SELECT archived_at FROM works WHERE slug='novel-a'")[0])
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"), 1)

    def test_dry_run_writes_nothing(self):
        proc = self.ingest("--dry-run", db=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 0)
        self.assertFalse((self.out / "import.sql").exists())
        state = sqlite3.connect(str(self.state_dir / "ingest_state.sqlite3"))
        try:
            self.assertEqual(state.execute("SELECT COUNT(*) FROM chapters").fetchone()[0], 0)
        finally:
            state.close()

    def test_emitted_sql_does_not_advance_state_until_marked(self):
        proc = self.ingest(db=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue((self.out / "import.sql").exists())
        state = sqlite3.connect(str(self.state_dir / "ingest_state.sqlite3"))
        try:
            self.assertEqual(state.execute("SELECT COUNT(*) FROM chapters").fetchone()[0], 0)
        finally:
            state.close()
        self.assertIn("NOT advanced", proc.stderr)

        # Apply manually, then record.
        import sqlite3 as sq

        conn = sq.connect(str(self.db_path))
        conn.executescript((self.out / "import.sql").read_text(encoding="utf-8"))
        conn.commit()
        conn.close()

        proc = self.ingest("--mark-applied", db=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("No changes", proc.stdout)

    def test_fresh_state_adopts_existing_d1_versions(self):
        self.ingest()
        # Delete the local state file: a new machine / lost state.
        (self.state_dir / "ingest_state.sqlite3").unlink()
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nAnother revision.\n")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        active = self.one(
            """SELECT cv.version_num FROM chapters c JOIN chapter_versions cv ON cv.id = c.active_version_id
               WHERE c.slug='001-one'"""
        )
        self.assertEqual(active[0], 2, "version numbering must not restart at 1")

    def test_split_pattern_handles_oversized_file(self):
        big = []
        for i in range(1, 4):
            big.append(f"## Scene {i}\n\n" + ("lorem ipsum dolor sit amet. " * 1700))
        oversized = "\n\n".join(big)
        make_work(self.stage, "mono", "Monolithic", {"001-all.md": oversized})
        proc = self.ingest("--split-pattern", r"^## Scene")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        n = self.count("SELECT COUNT(*) FROM chapters WHERE work_id=(SELECT id FROM works WHERE slug='mono')")
        self.assertEqual(n, 3)
        for row in self.one("SELECT body_text FROM chapter_versions WHERE chapter_id=(SELECT id FROM chapters WHERE work_id=(SELECT id FROM works WHERE slug='mono') LIMIT 1)") or []:
            pass

    def test_split_literal_handles_oversized_file(self):
        parts = ["Intro text." if i == 0 else f"Body {i}." for i in range(1, 4)]
        oversized = "\n\n----\n\n".join(
            part + "\n\n" + ("lorem ipsum dolor sit amet. " * 1700) for part in parts
        )
        make_work(self.stage, "mono-lit", "Monolithic Literal", {"001-all.md": oversized})
        proc = self.ingest("--split-literal", "----")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        conn = sqlite3.connect(str(self.db_path))
        try:
            rows = conn.execute(
                "SELECT title FROM chapters WHERE work_id=(SELECT id FROM works WHERE slug='mono-lit') "
                "ORDER BY chapter_number"
            ).fetchall()
        finally:
            conn.close()
        self.assertEqual([row[0] for row in rows], ["Chapter 1", "Chapter 2"])

    def test_invalid_split_pattern_is_a_clean_error(self):
        proc = self.ingest("--split-pattern", "[unclosed")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("Invalid --split-pattern regex", proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)

    def test_empty_split_literal_is_a_clean_error(self):
        proc = self.ingest("--split-literal", "   ")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("empty", proc.stderr.lower())
        self.assertNotIn("Traceback", proc.stderr)

    def test_split_pattern_and_literal_are_mutually_exclusive(self):
        proc = self.ingest("--split-pattern", "^Scene", "--split-literal", "----")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("not allowed with", proc.stderr)

    def test_oversized_file_without_spillover_or_split_fails_clearly(self):
        make_work(self.stage, "mono2", "Mono2", {"001-all.md": "word " * 30_000})
        proc = self.ingest()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("r2-spillover", proc.stderr)

    def test_work_metadata_updates(self):
        self.ingest()
        (self.stage / "novel-a" / "work.yaml").write_text(
            "slug: novel-a\ntitle: Renamed Novel\nkind: novel\nstatus: ongoing\nauthor: Someone\ntags:\n  - fantasy\n  - long\n",
            encoding="utf-8",
        )
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        row = self.one("SELECT title, status, author FROM works WHERE slug='novel-a'")
        self.assertEqual(tuple(row), ("Renamed Novel", "ongoing", "Someone"))
        self.assertEqual(self.count("SELECT COUNT(*) FROM work_tags wt JOIN works w ON w.id=wt.work_id WHERE w.slug='novel-a'"), 2)

    def test_chapter_frontmatter_overrides_title_and_volume(self):
        body = "---\ntitle: Front Matter Title\nvolume: 2\nvolume_label: Book Two\nchapter: 9\n---\n\nActual body.\n"
        write(self.stage / "novel-a" / "005-front.md", body)
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        row = self.one("SELECT title, volume_num, volume_label, chapter_number FROM chapters WHERE slug='005-front'")
        self.assertEqual(tuple(row), ("Front Matter Title", 2, "Book Two", 9))
        stored = self.one("SELECT body_text FROM chapter_versions WHERE chapter_id=(SELECT id FROM chapters WHERE slug='005-front')")[0]
        self.assertNotIn("title:", stored)
        self.assertIn("Actual body.", stored)

    def test_cover_is_declared_and_uploaded(self):
        self.ingest()
        media = self.stage / "novel-a" / "media"
        media.mkdir(parents=True, exist_ok=True)
        (media / "cover.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        meta = self.stage / "novel-a" / "work.yaml"
        meta.write_text(
            meta.read_text(encoding="utf-8") + "cover: media/cover.png\n", encoding="utf-8"
        )
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        row = self.one("SELECT cover_r2_key FROM works WHERE slug='novel-a'")
        self.assertEqual(row[0], "media/novel-a/cover.png")
        uploads = [l for l in self.logs() if l.get("kind") == "r2"]
        self.assertTrue(any(u["target"].endswith("media/novel-a/cover.png") for u in uploads))

    def test_inline_media_is_rewritten_and_uploaded(self):
        media = self.stage / "novel-a" / "media"
        media.mkdir(parents=True, exist_ok=True)
        (media / "pic.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        write(self.stage / "novel-a" / "001-one.md", "# One\n\n![pic](media/pic.png)\n\nBody.\n")
        proc = self.ingest()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        body = self.one("SELECT body_text FROM chapter_versions WHERE chapter_id=(SELECT id FROM chapters WHERE slug='001-one')")[0]
        self.assertIn("/api/media/works/novel-a/media/pic.png", body)
        uploads = [l for l in self.logs() if l.get("kind") == "r2"]
        self.assertTrue(any(u["target"].endswith("works/novel-a/media/pic.png") for u in uploads))

    def test_word_count_recalculated(self):
        self.ingest()
        first = self.one("SELECT word_count_total FROM works WHERE slug='novel-a'")[0]
        write(self.stage / "novel-a" / "003-three.md", "# Three\n\n" + ("word " * 100) + "\n")
        self.ingest()
        second = self.one("SELECT word_count_total FROM works WHERE slug='novel-a'")[0]
        self.assertGreater(second, first)


class RollbackTests(TempWorkspace):
    def setUp(self) -> None:
        super().setUp()
        self.stage = self.tmp / "source"
        make_work(
            self.stage,
            "rb",
            "Rollback",
            {"001-ch.md": "# Ch\n\nOriginal text oldtoken.\n"},
        )
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        write(self.stage / "rb" / "001-ch.md", "# Ch\n\nRevised text newtoken.\n")
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_rollback_sql_updates_active_version_and_fts(self):
        body_file = self.tmp / "v1.md"
        body_file.write_text("# Ch\n\nOriginal text oldtoken.\n", encoding="utf-8")
        rollback_out = self.tmp / "rollback"
        proc = run_cli([
            "rollback", "--work", "rb", "--chapter", "001-ch", "--version", "1",
            "--out-dir", str(rollback_out), "--state-dir", str(self.state_dir),
            "--body-file", str(body_file), "--title", "Ch",
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        version = self.one("SELECT cv.version_num FROM chapters c JOIN chapter_versions cv ON cv.id=c.active_version_id WHERE c.slug='001-ch'")[0]
        self.assertEqual(version, 1)
        self.assertEqual(len(self.search("oldtoken")), 1)
        self.assertEqual(len(self.search("newtoken")), 0)
        # both versions still exist
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions WHERE chapter_id=(SELECT id FROM chapters WHERE slug='001-ch')"), 2)

        # Local state reflects the rollback.
        state = sqlite3.connect(str(self.state_dir / "ingest_state.sqlite3"))
        try:
            row = state.execute("SELECT version_num FROM chapters WHERE work_slug='rb' AND slug='001-ch'").fetchone()
            self.assertEqual(row[0], 1)
        finally:
            state.close()

    def test_rollback_from_ingest_state_version_numbers(self):
        # A second edit after rollback must become v3, not overwrite v2.
        body_file = self.tmp / "v1.md"
        body_file.write_text("Original text oldtoken.\n", encoding="utf-8")
        rollback_out = self.tmp / "rollback"
        run_cli([
            "rollback", "--work", "rb", "--chapter", "001-ch", "--version", "1",
            "--out-dir", str(rollback_out), "--state-dir", str(self.state_dir),
            "--body-file", str(body_file), "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        write(self.stage / "rb" / "001-ch.md", "# Ch\n\nThird revision.\n")
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        active = self.one("SELECT cv.version_num FROM chapters c JOIN chapter_versions cv ON cv.id=c.active_version_id WHERE c.slug='001-ch'")[0]
        self.assertEqual(active, 3)


class FavoriteIngestTests(TempWorkspace):
    """`works.favorite` is set in the browser only: the CLI must never erase it."""

    def setUp(self) -> None:
        super().setUp()
        self.stage = self.tmp / "source"
        make_work(self.stage, "novel-a", "Novel A", {"001-one.md": "# One\n\nFirst body.\n"})
        self.ingest()
        self.db.execute("UPDATE works SET favorite = 1 WHERE slug = 'novel-a'")
        self.db.commit()

    def ingest(self) -> None:
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def favorite(self) -> int:
        return int(self.one("SELECT favorite FROM works WHERE slug = 'novel-a'")[0])

    def test_reingesting_edited_chapters_keeps_the_star(self):
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nRewritten body.\n")
        self.ingest()
        self.assertEqual(self.favorite(), 1, "a re-import is not a reason to lose your shelf")

    def test_works_upsert_never_names_the_column(self):
        # Belt and braces on the statement itself: `favorite` is absent from both
        # the column list and the ON CONFLICT SET list, so no future edit can
        # reset it from the CLI without that test failing loudly.
        sql = (self.out / "import.sql").read_text(encoding="utf-8")
        upserts = [s for s in split_sql_statements(sql) if "INSERT INTO works" in s]
        self.assertTrue(upserts, "the batch does upsert the work")
        for statement in upserts:
            self.assertNotIn("favorite", statement)


class CrawlProvenanceIngestTests(TempWorkspace):
    """`crawl`'s `.source.json` sidecar becomes `source_url` / `source_adapter` provenance.

    The columns exist so an ongoing work can be re-followed from its URL later,
    so what matters is that a crawl records them and a later edit is never
    overwritten by a re-import.
    """

    SIDECAR_DEFAULTS = {
        "schema": 1,
        "origin_url": "https://site.test/books/412880",
        "work_url": "https://site.test/books/412880/1",
        "adapter": "generic",
        "index_url": "https://site.test/books/412880",
        "crawled_at": "2026-11-27T00:00:00Z",
        "expected_chapters": 2,
        "user_agent": "Mozilla/5.0 (library-cli)",
        "chapters": {
            "1": {"url": "https://site.test/books/412880/1", "title": "One",
                  "file": "001-one.md", "sha256": "aaa", "bytes": 33},
            "2": {"url": "https://site.test/books/412880/2", "title": "Two",
                  "file": "002-two.md", "sha256": "bbb", "bytes": 21},
        },
    }

    def setUp(self) -> None:
        super().setUp()
        self.stage = self.tmp / "source"
        self.work = self.stage / "novel-a"
        make_work(
            self.stage,
            "novel-a",
            "Novel A",
            {
                "001-one.md": "# One\n\nFirst chapter body.\n",
                "002-two.md": "# Two\n\nSecond chapter body.\n",
            },
        )

    def ingest(self):
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)
        return proc

    def write_sidecar(self, **overrides) -> None:
        data = dict(self.SIDECAR_DEFAULTS)
        data.update(overrides)
        (self.work / ".source.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

    def work_row(self):
        return self.one("SELECT source_url, source_adapter FROM works WHERE slug='novel-a'")

    def chapter_urls(self) -> dict:
        conn = sqlite3.connect(str(self.db_path))
        try:
            rows = conn.execute(
                "SELECT slug, source_url FROM chapters "
                "WHERE work_id = (SELECT id FROM works WHERE slug='novel-a') ORDER BY chapter_number"
            ).fetchall()
        finally:
            conn.close()
        return {str(row[0]): row[1] for row in rows}

    def set_provenance(self, work_url: str, chapter_url: str) -> None:
        """Stand in for an edit made in the browser between imports."""
        self.db.execute("UPDATE works SET source_url = ?, source_adapter = 'generic' WHERE slug='novel-a'",
                        (work_url,))
        self.db.execute(
            "UPDATE chapters SET source_url = ? WHERE work_id = (SELECT id FROM works WHERE slug='novel-a')",
            (chapter_url,),
        )
        self.db.commit()

    def test_sidecar_records_the_work_url_adapter_and_chapter_urls(self):
        self.write_sidecar()
        self.ingest()
        self.assertEqual(
            tuple(self.work_row()),
            ("https://site.test/books/412880/1", "generic"),
        )
        self.assertEqual(self.chapter_urls(), {
            "001-one": "https://site.test/books/412880/1",
            "002-two": "https://site.test/books/412880/2",
        })

    def test_origin_url_is_the_fallback_for_a_missing_work_url(self):
        self.write_sidecar(work_url=None)
        self.ingest()
        self.assertEqual(self.work_row()[0], "https://site.test/books/412880")

    def test_a_chapter_the_sidecar_does_not_know_stays_null(self):
        sidecar = dict(self.SIDECAR_DEFAULTS["chapters"])
        sidecar.pop("2")
        self.write_sidecar(chapters=sidecar)
        self.ingest()
        self.assertEqual(self.chapter_urls(), {
            "001-one": "https://site.test/books/412880/1",
            "002-two": None,
        })

    def test_no_sidecar_changes_nothing(self):
        self.ingest()
        self.assertEqual(tuple(self.work_row()), (None, None))
        self.assertEqual(self.chapter_urls(), {"001-one": None, "002-two": None})

    def test_malformed_sidecar_is_a_warning_not_a_failure(self):
        (self.work / ".source.json").write_text('{"schema": 1, "chapters": ', encoding="utf-8")
        proc = self.ingest()
        self.assertIn(".source.json", proc.stderr)
        self.assertEqual(tuple(self.work_row()), (None, None))
        self.assertEqual(self.chapter_urls(), {"001-one": None, "002-two": None})

    def test_a_sidecar_that_is_not_an_object_is_ignored(self):
        (self.work / ".source.json").write_text("[1, 2, 3]", encoding="utf-8")
        proc = self.ingest()
        self.assertIn(".source.json", proc.stderr)
        self.assertEqual(tuple(self.work_row()), (None, None))

    def test_a_non_object_chapters_map_keeps_the_work_level_url(self):
        # The resume index is a convenience; a strange shape must not lose the
        # work URL, and must not invent chapter URLs.
        self.write_sidecar(chapters=["https://site.test/books/412880/1"])
        self.ingest()
        self.assertEqual(self.work_row()[0], "https://site.test/books/412880/1")
        self.assertEqual(self.chapter_urls(), {"001-one": None, "002-two": None})

    def test_reingest_never_overwrites_provenance_that_is_already_set(self):
        self.write_sidecar()
        self.ingest()
        self.set_provenance("https://reader.test/my-copy", "https://reader.test/my-copy/ch1")

        # Force real work: one chapter rewritten, one appended, so both upserts run.
        write(self.work / "001-one.md", "# One\n\nRewritten body after re-crawl.\n")
        write(self.work / "003-three.md", "# Three\n\nA newly published chapter.\n")
        self.write_sidecar(chapters={
            **self.SIDECAR_DEFAULTS["chapters"],
            "3": {"url": "https://site.test/books/412880/3", "title": "Three",
                  "file": "003-three.md", "sha256": "ccc", "bytes": 25},
        })
        self.ingest()

        self.assertEqual(
            tuple(self.work_row()),
            ("https://reader.test/my-copy", "generic"),
            "a URL edited in the library outranks the sidecar",
        )
        urls = self.chapter_urls()
        self.assertEqual(urls["001-one"], "https://reader.test/my-copy/ch1")
        self.assertEqual(urls["002-two"], "https://reader.test/my-copy/ch1")
        self.assertEqual(
            urls["003-three"], "https://site.test/books/412880/3",
            "a brand new chapter does get its crawled URL",
        )

    def test_reingest_fills_provenance_that_was_missing(self):
        # Imported from local files first: nothing is known about a source.
        self.ingest()
        self.assertEqual(tuple(self.work_row()), (None, None))

        # The work is crawled later, and one chapter's text moved.
        self.write_sidecar()
        write(self.work / "002-two.md", "# Two\n\nCorrected body from the source.\n")
        self.ingest()

        self.assertEqual(
            tuple(self.work_row()),
            ("https://site.test/books/412880/1", "generic"),
            "an empty provenance column is filled by the next import",
        )
        self.assertEqual(self.chapter_urls()["002-two"], "https://site.test/books/412880/2")

    def test_a_frontmatter_chapter_number_still_matches_the_file(self):
        # `chapter:` overrides what the row stores; the sidecar key is the number
        # the crawler put in the file name, so provenance must survive the rename.
        write(self.work / "001-one.md", "---\nchapter: 7\n---\n\n# One\n\nBody.\n")
        self.write_sidecar()
        self.ingest()
        self.assertEqual(self.chapter_urls()["001-one"], "https://site.test/books/412880/1")
        self.assertEqual(
            self.one("SELECT chapter_number FROM chapters WHERE slug='001-one'")[0], 7
        )

    def test_a_file_name_keyed_sidecar_is_the_shape_the_crawler_writes_now(self):
        # `crawl` keys the map by staged file name because two volumes of one work
        # both number their first chapter 1; the number keys collide, these don't.
        self.write_sidecar(chapters={
            "001-one.md": {"number": 1, "url": "https://site.test/v1/1", "file": "001-one.md",
                           "sha256": "aaa", "bytes": 33},
            "002-two.md": {"number": 1, "url": "https://site.test/v2/1", "file": "002-two.md",
                           "sha256": "bbb", "bytes": 21},
        })
        self.ingest()
        self.assertEqual(self.chapter_urls(), {
            "001-one": "https://site.test/v1/1",
            "002-two": "https://site.test/v2/1",
        })

    def test_the_reader_indexes_both_keys_and_prefers_the_file_name(self):
        from lib.ingest import chapter_source_url, read_source_sidecar

        self.write_sidecar(chapters={
            "001-one.md": {"number": 1, "url": "https://site.test/by-file", "file": "001-one.md"},
            "001-other.md": {"number": 1, "url": "https://site.test/by-number", "file": "001-other.md"},
            "2": {"url": "https://site.test/legacy/2", "file": "002-two.md"},
        })
        provenance = read_source_sidecar(self.work)

        self.assertEqual(
            chapter_source_url(provenance, chapter_number=1, file_number=1, filename="001-one.md"),
            "https://site.test/by-file",
            "the file name is the key a restarted numbering cannot collide on",
        )
        self.assertEqual(
            chapter_source_url(provenance, chapter_number=1, file_number=1),
            "https://site.test/by-number",
            "a number-only lookup still answers",
        )
        self.assertEqual(
            chapter_source_url(provenance, chapter_number=2, file_number=2, filename="002-two.md"),
            "https://site.test/legacy/2",
            "an old number-keyed sidecar keeps resolving",
        )
        self.assertIsNone(chapter_source_url(provenance, chapter_number=5, file_number=5, filename="005-x.md"))

    def test_upserts_coalesce_to_the_existing_row(self):
        # Belt and braces on the emitted SQL: the direction of each COALESCE is
        # the whole contract, so pin it here as well as in the row assertions.
        self.write_sidecar()
        self.ingest()
        sql = (self.out / "import.sql").read_text(encoding="utf-8")
        self.assertIn("  source_url = COALESCE(works.source_url, excluded.source_url),", sql)
        self.assertIn("  source_adapter = COALESCE(works.source_adapter, excluded.source_adapter),", sql)
        self.assertIn("  source_url = COALESCE(chapters.source_url, excluded.source_url),", sql)
        for statement in split_sql_statements(sql):
            if "INSERT INTO works" in statement:
                self.assertNotIn("last_follow_at", statement)
                self.assertNotIn("follow_error", statement)


class ValidationTests(TempWorkspace):
    def test_ingest_rejects_missing_source(self):
        proc = run_cli(["ingest", "--source", str(self.tmp / "nope"), "--out-dir", str(self.out), "--state-dir", str(self.state_dir), "--quiet"])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("not found", proc.stderr)

    def test_ingest_without_db_emits_sql_only(self):
        make_work(self.stage, "w", "W", {"001-a.md": "# A\n\nBody.\n"})
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        sql = (self.out / "import.sql").read_text(encoding="utf-8")
        self.assertIn("INSERT INTO works", sql)
        self.assertNotRegex(sql, r"(?im)^\\s*(BEGIN|COMMIT)\\b")
