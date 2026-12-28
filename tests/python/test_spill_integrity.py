"""Regression coverage for CLI chapter versions stored in R2."""

from pathlib import Path
from unittest.mock import patch

from tests.python.helpers import FAKE_WRANGLER, SCHEMA, TempWorkspace

from lib.bootstrap import load_plan, run_full_bootstrap, run_scan
from lib.ingest import run_ingest
from lib.r2backup import keys_from_state_and_tree
from lib.state import IngestState
from lib.util import CliError, sha256_text
from lib.wrangler import Wrangler


class SpillIntegrityTests(TempWorkspace):
    def setUp(self):
        super().setUp()
        self.state = IngestState(self.state_dir / "state.sqlite3")
        self.addCleanup(self.state.close)
        self.wrangler = Wrangler(str(FAKE_WRANGLER), "library", self.tmp)
        self.source = self.stage / "book" / "001-book.md"
        self.source.parent.mkdir(parents=True)
        self.plan = self.tmp / "plan.yaml"

    def ingest(self, bucket="media", spill=True):
        return run_ingest(
            source_dir=self.stage, out_dir=self.out, state=self.state, wrangler=self.wrangler,
            r2_bucket=bucket, r2_spillover=spill, generated_covers=False, progress=False,
        )

    def bootstrap(self, *, resume=False, bucket="media"):
        if not self.plan.exists():
            raw = self.raw / "articles" / "book.md"
            raw.parent.mkdir()
            raw.write_text("word " * 15_980, encoding="utf-8")  # 79,900 bytes
            run_scan(self.raw, self.stage, self.plan)
            plan = load_plan(self.plan)
            plan.works[0].split_strategy = "none"
            self.plan.write_text(plan.to_yaml(), encoding="utf-8")
        return run_full_bootstrap(
            raw_dir=self.raw, stage_dir=self.stage, plan_path=self.plan, out_dir=self.out,
            state=self.state, wrangler=self.wrangler, schema_path=SCHEMA, r2_bucket=bucket,
            r2_spillover=True, apply=True, remote=False, run_id="initial", resume=resume,
            generated_covers=False, progress=False,
        )

    def test_bootstrap_and_ingest_keep_each_versions_bytes_and_backup_keys(self):
        self.bootstrap()
        original = self.source.read_bytes()
        self.source.write_text("new " * 21_000, encoding="utf-8")
        self.ingest()
        versions = self.db.execute("SELECT r2_key, content_hash FROM chapter_versions ORDER BY version_num").fetchall()
        self.assertEqual(len(versions), 2)
        self.assertNotEqual(versions[0][0], versions[1][0])
        backup_keys = keys_from_state_and_tree(self.state.path, None)
        for key, digest in versions:
            body = (self.r2_dir / "media" / key).read_text(encoding="utf-8")
            self.assertEqual(sha256_text(body), digest)
            self.assertIn(key, backup_keys)
        self.assertEqual((self.r2_dir / "media" / versions[0][0]).read_bytes(), original)

    def test_failed_d1_append_and_retry_leave_original_object_and_staging_intact(self):
        self.source.write_text("old " * 21_000, encoding="utf-8")
        key = self.ingest()["uploads"][0]["key"]
        staged = next((self.out / "r2").glob("*.md"))
        original = staged.read_bytes()
        self.source.write_text("new " * 21_000, encoding="utf-8")
        with patch.object(self.wrangler, "execute_file", side_effect=CliError("interrupted")):
            with self.assertRaisesRegex(CliError, "interrupted"):
                self.ingest()
        self.assertEqual((self.r2_dir / "media" / key).read_bytes(), original)
        self.assertEqual(staged.read_bytes(), original)
        self.ingest()
        self.assertEqual(self.count("SELECT COUNT(DISTINCT r2_key) FROM chapter_versions"), 2)

    def test_identical_r2_chapter_needs_no_new_version_upload_or_spill_flag(self):
        self.source.write_text("word " * 17_000, encoding="utf-8")
        self.ingest()
        for spill in (True, False):
            self.assertIsNone(self.ingest(spill=spill)["sql"])
        self.assertEqual(len([row for row in self.logs() if row["kind"] == "r2"]), 1)
        self.assertEqual(self.state.stats()["versions"], 1)

    def test_ingest_requires_bucket_before_applying_sql(self):
        self.source.write_text("word " * 17_000, encoding="utf-8")
        with self.assertRaisesRegex(CliError, "(?i)bucket"):
            self.ingest(bucket=None)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 0)
        self.assertEqual(self.state.stats()["versions"], 0)

    def test_bootstrap_requires_bucket_before_applying_schema(self):
        with patch.object(self.wrangler, "execute_file") as execute:
            with self.assertRaisesRegex(CliError, "(?i)bucket"):
                self.bootstrap(bucket=None)
            execute.assert_not_called()

    def test_resume_requires_same_bucket_when_upload_completed_before_interruption(self):
        with patch.object(self.wrangler, "execute_file", side_effect=CliError("interrupted")):
            with self.assertRaisesRegex(CliError, "interrupted"):
                self.bootstrap()
        self.assertEqual(len(self.state.uploaded_keys("initial")), 1)
        with self.assertRaisesRegex(CliError, "(?i)bucket"):
            self.bootstrap(resume=True, bucket="different-media")
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 0)

    def test_spill_decision_counts_insert_overhead_escaped_quotes_and_utf8_fts(self):
        for i, text in enumerate(("word " * 15_980, "a'" * 27_000, "🔭" * 20_001), 1):
            (self.source.parent / f"{i:03d}-book.md").write_text(text, encoding="utf-8")
        self.ingest()
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions WHERE storage_mode='r2'"), 3)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts WHERE length(body_text)>0"), 3)

    def test_resume_rejects_lost_upload_checkpoints(self):
        with patch.object(self.wrangler, "r2_put", side_effect=CliError("interrupted")):
            with self.assertRaisesRegex(CliError, "interrupted"):
                self.bootstrap()
        with self.state.tx() as conn:
            conn.execute("DELETE FROM r2_uploads")
        with self.assertRaisesRegex(CliError, "(?i)upload"):
            self.bootstrap(resume=True)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 0)
        self.assertFalse(self.r2_dir.exists())

    def test_resume_refuses_missing_changed_or_unconfigured_upload_before_schema(self):
        with patch.object(self.wrangler, "execute_file") as execute:
            with patch.object(self.wrangler, "r2_put", side_effect=CliError("interrupted")):
                with self.assertRaisesRegex(CliError, "interrupted"):
                    self.bootstrap()
            pending = self.state.pending_uploads("initial")
            path = Path(pending[0]["source_path"])
            original = path.read_bytes()
            with self.assertRaisesRegex(CliError, "(?i)bucket"):
                self.bootstrap(resume=True, bucket=None)
            path.write_bytes(b"changed")
            with self.assertRaisesRegex(CliError, "(?i)upload"):
                self.bootstrap(resume=True)
            path.unlink()
            with self.assertRaisesRegex(CliError, "(?i)upload"):
                self.bootstrap(resume=True)
            execute.assert_not_called()
            path.write_bytes(original)
        self.assertTrue(self.bootstrap(resume=True)["applied"])
