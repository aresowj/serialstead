"""End-to-end checks for repeated CLI imports against disposable libraries."""

import json
import shutil
import sqlite3
import subprocess
import unittest

from tests.python.helpers import ROOT, TempWorkspace, new_db, run_cli
from tests.python.test_ingest import make_work, write


class ImportSafetyTests(TempWorkspace):
    def setUp(self):
        super().setUp()
        make_work(self.stage, "book", "Book", {"001-first.md": "Original chapter."})

    def ingest(self, *args, source=None, env=None, state_dir=None):
        return run_cli([
            "ingest", "--source", str(source or self.stage), "--out-dir", str(self.out),
            "--state-dir", str(state_dir or self.state_dir), "--db", "library", "--json",
            *self.wrangler_cmd(), *args,
        ], env=env or self.env())

    def success(self, proc):
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_smaller_delta_cannot_replay_previous_batches(self):
        for number, name in enumerate(("first", "middle", "ending"), 1):
            write(self.stage / "book" / f"{number:03d}-{name}.md", str(number) * 40000)
        first = self.success(self.ingest())
        self.assertGreater(first["apply"]["applied_batches"], 1)
        write(self.stage / "book/003-ending.md", "Replacement ending.")
        update = self.success(self.ingest())
        self.assertEqual(self.one(
            "SELECT version_num, body_text FROM chapters c JOIN chapter_versions v "
            "ON c.active_version_id=v.id WHERE c.slug='003-ending'"
        ), (2, "Replacement ending.\n"))
        self.assertEqual(update["apply"]["applied_batches"], 1)
        self.assertEqual(len(self.search("Replacement")), 1)
        self.assertFalse(self.success(self.ingest())["applied"])

    def test_rollback_only_applies_current_sql_and_refreshes_preview(self):
        self.success(self.ingest())
        write(self.stage / "book/001-first.md", "Revision.")
        self.success(self.ingest())
        write(self.out / "rollback_002.sql", "UPDATE works SET title='Stale';")
        write(self.out / "rollback.sql", "Obsolete preview")
        proc = run_cli([
            "rollback", "--work", "book", "--chapter", "001-first", "--version", "1",
            "--out-dir", str(self.out), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(),
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.one("SELECT title FROM works")[0], "Book")
        self.assertIn("cv.version_num = 1", (self.out / "rollback.sql").read_text())

    def config(self, db_id="11111111-1111-1111-1111-111111111111", bucket="selected-media"):
        config = self.tmp / "profile.jsonc"
        write(config, json.dumps({
            "d1_databases": [{"binding": "DB", "database_name": "library", "database_id": db_id}],
            "r2_buckets": [{"binding": "MEDIA_BUCKET", "bucket_name": bucket}],
        }))
        return str(config)

    def test_explicit_config_governs_every_query_batch_and_upload(self):
        path = self.config()
        env = dict(self.env(), LIBRARY_R2_BUCKET="", R2_BUCKET_NAME="")
        self.success(self.ingest("--config", path, env=env))
        calls = [r["argv"] for r in self.logs() if r["kind"] == "invoke"]
        for call in calls:
            self.assertIn("--config", call)
            self.assertEqual(call[call.index("--config") + 1], path)
        self.assertTrue((self.r2_dir / "selected-media/covers/book.svg").is_file())

    def test_r2_backup_and_restore_respect_the_selected_profile(self):
        profile = self.config()
        env = dict(self.env(), LIBRARY_R2_BUCKET="", R2_BUCKET_NAME="")
        self.success(self.ingest("--config", profile, env=env))
        dump = self.tmp / "dump.sql"
        write(dump, "INSERT INTO works (slug,cover_r2_key) VALUES ('book','covers/book.svg');")
        common = ["--local", "--config", profile, "--out-dir", str(self.out), *self.wrangler_cmd()]
        for mode in ("r2", "r2-restore"):
            proc = run_cli(["export", "--mode", mode, *common, "--export-file", str(dump)], env=env)
            self.assertEqual(proc.returncode, 0, proc.stderr)
        calls = [r["argv"] for r in self.logs() if r["kind"] == "invoke" and r["argv"][0] == "r2"]
        self.assertEqual([argv[2] for argv in calls], ["put", "get", "put"])
        for argv in calls:
            self.assertTrue(argv[3].startswith("selected-media/"))
            self.assertIn("--config", argv)
            self.assertEqual(argv[argv.index("--config") + 1], profile)

    def test_jsonc_profile_with_inline_comments_and_trailing_commas(self):
        profile = self.tmp / "profile.jsonc"
        write(profile, """{
          "d1_databases": [{"binding":"DB", "database_name":"library", "database_id":"local-id",}], // test
          "vars": {"URL":"https://example.com/path/*",},
        }""")
        self.success(self.ingest("--config", str(profile)))

    def test_config_and_bucket_must_agree_before_writing(self):
        proc = self.ingest("--config", self.config(), "--r2-bucket", "different-bucket")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("bucket", proc.stderr.lower())
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 0)

    def test_target_change_requires_independent_state(self):
        path = self.config(bucket="test-media")
        self.success(self.ingest("--config", path))
        self.config("22222222-2222-2222-2222-222222222222", "test-media")
        other = self.tmp / "second.sqlite"
        new_db(other).close()
        env = dict(self.env(), FAKE_WRANGLER_DB=str(other))
        refused = self.ingest("--config", path, env=env)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("--state-dir", refused.stderr)
        self.success(self.ingest("--config", path, env=env, state_dir=self.tmp / "second"))
        with sqlite3.connect(other) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM chapters").fetchone()[0], 1)

    def test_separate_local_config_directories_can_have_identical_database_ids(self):
        path = self.config(bucket="test-media")
        self.success(self.ingest("--config", path))
        other = self.tmp / "other/profile.jsonc"
        other.parent.mkdir()
        shutil.copy(path, other)
        refused = self.ingest("--config", str(other))
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("--state-dir", refused.stderr)

    def test_recreated_empty_database_cannot_be_skipped_by_local_hashes(self):
        self.success(self.ingest())
        other = self.tmp / "empty.sqlite"
        new_db(other).close()
        result = self.success(self.ingest(env=dict(self.env(), FAKE_WRANGLER_DB=str(other))))
        self.assertEqual(result["summary"]["added"], 1)
        with sqlite3.connect(other) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM chapters").fetchone()[0], 1)

    def test_pruning_respects_source_folder_and_remote_only_chapters(self):
        self.success(self.ingest())
        other = self.tmp / "other"
        make_work(other, "other", "Other", {"001-test.txt": "Separate collection."})
        self.success(self.ingest(source=other))
        # A different machine can add chapters to an existing work.
        make_work(other, "book", "Book", {"002-followed.txt": "Followed chapter."})
        self.success(self.ingest(source=other, state_dir=self.tmp / "other-state"))
        self.db.execute("UPDATE chapter_versions SET source_filename='web:edit' WHERE source_filename='002-followed.txt'")
        self.db.commit()
        preview = self.success(self.ingest("--prune", "--dry-run"))
        self.assertEqual(preview["summary"]["pruned"], 0)
        self.success(self.ingest("--prune"))
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"), 3)

    def test_empty_source_requires_explicit_consent_to_prune_all(self):
        self.success(self.ingest())
        shutil.rmtree(self.stage / "book")
        result = self.ingest("--prune")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--allow-empty-prune", result.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"), 1)

    def test_unchanged_source_preserves_newer_browser_edit_and_excludes_it_from_prune(self):
        self.success(self.ingest())
        self.db.executescript("""
            INSERT INTO chapter_versions (chapter_id,version_num,content_hash,storage_mode,
                body_text,word_count,source_filename,created_at)
                SELECT id,2,'webhash','inline','Edited online',2,'web:edit',updated_at FROM chapters;
            UPDATE chapters SET active_version_id=last_insert_rowid();
        """)
        self.success(self.ingest())
        self.assertEqual(self.one("SELECT body_text FROM chapter_versions WHERE id="
                                  "(SELECT active_version_id FROM chapters)")[0], "Edited online")
        (self.stage / "book/001-first.md").unlink()
        write(self.stage / "book/002-next.md", "Next chapter.")
        self.success(self.ingest("--prune"))
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE archived_at IS NULL"), 2)

    def test_volume_only_work_is_included_in_scan(self):
        write(self.stage / "series/vol-2/001-first.txt", "Volume two.")
        result = self.success(self.ingest())
        self.assertEqual(result["summary"]["added"], 2)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters WHERE volume_num=2"), 1)

    def test_bootstrap_does_not_record_unapplied_text_when_upload_fails(self):
        write(self.raw / "story.txt", "An unfinished upload.")
        args = ["bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
                "--plan", str(self.tmp / "plan.json"), "--state-dir", str(self.state_dir)]
        self.assertEqual(run_cli(args).returncode, 0)
        # Make the test double's R2 root a file so the upload cannot complete.
        write(self.r2_dir, "not a bucket")
        args += ["--apply", "--db", "library", *self.wrangler_cmd()]
        failed = run_cli(args, env=self.env())
        self.assertNotEqual(failed.returncode, 0)
        with sqlite3.connect(self.state_dir / "ingest_state.sqlite3") as state:
            self.assertEqual(state.execute("SELECT COUNT(*) FROM chapters").fetchone()[0], 0)
        self.r2_dir.unlink()
        resumed = run_cli([*args, "--resume"], env=self.env())
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        with sqlite3.connect(self.state_dir / "ingest_state.sqlite3") as state:
            row = state.execute("SELECT source_root, imported_hash=content_hash FROM chapters").fetchone()
            self.assertEqual(row, (str(self.stage), 1))

    def test_export_retains_two_volumes_with_the_same_opening_title(self):
        from lib.export import rebuild_from_export
        from lib.layout import scan_work_dir

        dump = self.tmp / "export.sql"
        sql = ["INSERT INTO works (id, slug, title) VALUES (1,'serial','Serial');"]
        for i in (1, 2):
            sql.extend([
                f"INSERT INTO chapters (id,work_id,volume_num,chapter_number,slug,title,active_version_id) "
                f"VALUES ({i},1,{i},1,'prologue-{i}','Prologue',{i});",
                f"INSERT INTO chapter_versions (id,chapter_id,storage_mode,body_text) "
                f"VALUES ({i},{i},'inline','Opening {i}');",
            ])
        write(dump, "\n".join(sql))
        rebuilt = rebuild_from_export(dump, self.out)
        self.assertEqual(rebuilt.chapters, 2)
        book = scan_work_dir(self.out / "serial")
        self.assertEqual([(ch.volume_num, ch.path.read_text().strip()) for ch in book.sorted_chapters()],
                         [(1, "Opening 1"), (2, "Opening 2")])

    def test_interrupted_bootstrap_cannot_reuse_replaced_sql(self):
        write(self.raw / "story.txt", "Example chapter.")
        args = ["bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
                "--plan", str(self.tmp / "plan.json"), "--state-dir", str(self.state_dir)]
        scan = run_cli(args)
        self.assertEqual(scan.returncode, 0, scan.stderr)
        args += ["--apply", "--db", "library", *self.wrangler_cmd()]
        first = run_cli(args, env=self.env())
        self.assertEqual(first.returncode, 0, first.stderr)
        with sqlite3.connect(self.state_dir / "ingest_state.sqlite3") as state:
            state.execute("UPDATE runs SET status='interrupted'")
            state.execute("UPDATE bootstrap_batches SET status='pending'")
        write(self.stage / "_sql/batch_001.sql", "UPDATE works SET title='Stale';")
        resume = run_cli([*args, "--resume"], env=self.env())
        self.assertNotEqual(resume.returncode, 0)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works WHERE title='Stale'"), 0)


class PrivatePathsTests(unittest.TestCase):
    def test_quickstart_paths_are_ignored_in_a_fresh_clone(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["git", "init", "-q"], cwd=folder, check=True)
            shutil.copy(ROOT / ".gitignore", folder)
            paths = ["raw/Story.txt", "canonical/story/work.yaml", "plan.json",
                     "backup/story/001-first.md", "backup/ingest_state-20261227.sqlite3"]
            result = subprocess.run(["git", "-c", "core.excludesfile=/dev/null", "check-ignore", *paths],
                                    cwd=folder, text=True, capture_output=True)
            self.assertCountEqual(result.stdout.splitlines(), paths)
