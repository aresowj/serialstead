"""Export / backup pathways (API tree, D1 helper workflow, .sql parsing)."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import threading
import unittest
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from tests.python.helpers import TempWorkspace, run_cli

from lib.export import (
    DROP_FTS_SQL, RECREATE_FTS_SQL, backup_state, export_via_api, parse_d1_export, rebuild_from_export,
)


def library_handler(record: list[dict]):
    class Handler(BaseHTTPRequestHandler):
        fail_path = None
        invalid_path = None

        def log_message(self, *args):  # silence
            pass

        def do_GET(self):  # noqa: N802
            record.append({"path": self.path, "headers": dict(self.headers)})
            path = self.path.split("?")[0]
            if path == self.fail_path:
                return self._json({"error": "offline"}, status=503)
            if path == self.invalid_path:
                return self._json({})
            if path == "/api/works":
                return self._json({
                    "items": [
                        {"slug": "novel-a", "title": "Novel A", "kind": "novel", "tags": ["t1"]},
                        {"slug": "essay-b", "title": "Essay B", "kind": "article", "tags": []},
                    ],
                    "nextCursor": None,
                })
            if path == "/api/works/novel-a":
                return self._json({
                    "work": {"id": 1, "slug": "novel-a", "title": "Novel A", "author": "Anon", "kind": "novel",
                             "status": "completed", "summary": "Sum", "wordCountTotal": 5, "favorite": True},
                    "tags": ["t1"],
                    "collections": [{"slug": "series", "title": "Series", "position": 0}],
                    "progress": {"chapterId": 10, "chapterSlug": "001-one", "paragraphIndex": 2, "scrollRatio": 0.4, "updatedAt": "2026-01-01T00:00:00Z"},
                    "bookmarkCount": 1,
                    "chapters": [
                        {"id": 10, "slug": "001-one", "title": "One", "chapterNumber": 1, "volumeNum": 1, "volumeLabel": None},
                        {"id": 11, "slug": "002-two", "title": "Two", "chapterNumber": 2, "volumeNum": 1, "volumeLabel": None},
                    ],
                })
            if path == "/api/works/essay-b":
                return self._json({
                    "work": {"id": 2, "slug": "essay-b", "title": "Essay B", "author": None, "kind": "article",
                             "status": "oneshot", "summary": None, "wordCountTotal": 2},
                    "tags": [],
                    "collections": [],
                    "chapters": [{"id": 20, "slug": "001-essay", "title": "Essay", "chapterNumber": 1, "volumeNum": 1, "volumeLabel": None}],
                })
            if path == "/api/works/novel-a/chapters/001-one":
                return self._chapter(10, "001-one", "One", "# One\n\nBody one.\n", 1)
            if path == "/api/works/novel-a/chapters/002-two":
                return self._chapter(11, "002-two", "Two", "# Two\n\nBody two.\n", 1)
            if path == "/api/works/essay-b/chapters/001-essay":
                return self._chapter(20, "001-essay", "Essay", "Essay body.\n", 1)
            if path == "/api/works/novel-a/chapters/10/versions":
                return self._json({"versions": [
                    {"id": 100, "versionNum": 1, "contentHash": "a", "storageMode": "inline", "wordCount": 2, "createdAt": "2026-01-01T00:00:00Z", "isActive": True},
                ]})
            if path == "/api/works/novel-a/chapters/10/versions/1":
                return self._json({
                    "chapter": {"id": 10, "slug": "001-one", "title": "One", "workSlug": "novel-a", "activeVersionId": 100},
                    "version": {"id": 100, "versionNum": 1, "contentHash": "a", "storageMode": "inline", "wordCount": 2, "createdAt": "2026-01-01T00:00:00Z", "isActive": True},
                    "body": "# One\n\nBody one.\n",
                })
            if path == "/api/bookmarks":
                return self._json({
                    "items": [
                        {"id": 1, "workSlug": "novel-a", "chapterSlug": "001-one", "kind": "place",
                         "label": "Spot", "quote_exact": "Body one.", "created_at": "2026-01-01T00:00:00Z"},
                    ],
                    "nextCursor": None,
                })
            if path.endswith("/versions") or "/versions/" in path:
                return self._json({"versions": []})
            return self._json({"error": {"code": "not_found", "message": "nope"}}, status=404)

        def _chapter(self, cid, slug, title, body, version):
            return self._json({
                "work": {"id": 1, "slug": "novel-a", "title": "Novel A", "kind": "novel"},
                "chapter": {"id": cid, "slug": slug, "title": title, "volumeNum": 1, "volumeLabel": None,
                            "chapterNumber": int(slug[:3]), "activeVersionId": 100},
                "version": {"id": 100, "versionNum": version, "contentHash": "a", "storageMode": "inline",
                            "wordCount": 2, "createdAt": "2026-01-01T00:00:00Z", "sourceFilename": f"{slug}.md"},
                "body": body,
                "prev": None,
                "next": None,
                "bookmarks": [],
            })

        def _json(self, payload, status=200):
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return Handler


class StateBackupTests(TempWorkspace):
    def test_snapshot_contains_committed_rows_still_in_wal(self):
        path = self.state_dir / "ingest_state.sqlite3"
        with closing(sqlite3.connect(path)) as live:
            live.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE runs (id TEXT);
                PRAGMA wal_checkpoint(TRUNCATE);
                INSERT INTO runs VALUES ('latest');
            """)
            with closing(sqlite3.connect(backup_state(path, self.out))) as snapshot:
                self.assertEqual(snapshot.execute("SELECT id FROM runs").fetchall(), [("latest",)])


class ApiExportTests(TempWorkspace):
    def setUp(self):
        super().setUp()
        self.record: list[dict] = []
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), library_handler(self.record))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def test_reconstructs_canonical_tree(self):
        result = export_via_api(self.base, self.out, cli_token="tok", progress=False)
        self.assertEqual(result.works, 2)
        self.assertEqual(result.chapters, 3)
        self.assertTrue((self.out / "novel-a" / "work.yaml").exists())
        self.assertTrue((self.out / "novel-a" / "001-one.md").exists())
        self.assertIn("Body one", (self.out / "novel-a" / "001-one.md").read_text(encoding="utf-8"))
        self.assertTrue((self.out / "novel-a" / ".versions" / "001-one" / "v0001.md").exists())
        metadata = json.loads((self.out / "library-export.json").read_text(encoding="utf-8"))
        self.assertEqual(len(metadata["works"]), 2)
        self.assertEqual(metadata["works"][0]["progress"]["chapterSlug"], "001-one")
        # A star is reader state, so the API backup is the only place it survives.
        self.assertIs(metadata["works"][0]["favorite"], True)
        self.assertIs(metadata["works"][1]["favorite"], False)
        bookmarks = json.loads((self.out / "bookmarks.json").read_text(encoding="utf-8"))
        self.assertEqual(len(bookmarks), 1)
        self.assertEqual(bookmarks[0]["workSlug"], "novel-a")
        # Auth header propagated
        def header(rec):
            return {k.lower(): v for k, v in rec["headers"].items()}.get("x-library-cli-token")

        self.assertTrue(all(header(r) == "tok" for r in self.record if r["path"].startswith("/api/")))

    def test_cli_export_api_mode_and_state_snapshot(self):
        proc = run_cli([
            "export", "--mode", "api", "--base-url", self.base, "--out-dir", str(self.out),
            "--cli-token", "tok", "--state-dir", str(self.state_dir), "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue((self.out / "library-export.json").exists())
        snapshots = list(self.out.glob("ingest_state-*.sqlite3"))
        self.assertEqual(len(snapshots), 1)

    def test_auth_failure_is_actionable(self):
        class Deny(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):  # noqa: N802
                self.send_response(403)
                self.end_headers()
                self.wfile.write(b"denied")

        server = ThreadingHTTPServer(("127.0.0.1", 0), Deny)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            proc = run_cli([
                "export", "--mode", "api", "--base-url", f"http://127.0.0.1:{server.server_port}",
                "--out-dir", str(self.out), "--quiet",
            ])
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("Cloudflare Access", proc.stderr)
        finally:
            server.shutdown()
            server.server_close()

    def test_partial_export_fails_even_if_only_the_version_list_is_unavailable(self):
        for endpoint in ("/api/bookmarks", "/api/works/novel-a/chapters/10/versions"):
            with self.subTest(endpoint=endpoint):
                self.server.RequestHandlerClass.fail_path = endpoint
                proc = run_cli([
                    "export", "--mode", "api", "--base-url", self.base, "--out-dir", str(self.out),
                    "--state-dir", str(self.state_dir), "--json",
                ])
                self.assertEqual(proc.returncode, 2, proc.stderr)
                self.assertIn(endpoint, json.loads(proc.stdout)["warnings"][0])

    def test_empty_api_responses_are_not_valid_exports(self):
        for endpoint in ("/api/works", "/api/works/novel-a/chapters/001-one",
                         "/api/works/novel-a/chapters/10/versions/1"):
            with self.subTest(endpoint=endpoint):
                self.server.RequestHandlerClass.invalid_path = endpoint
                proc = run_cli([
                    "export", "--mode", "api", "--base-url", self.base, "--out-dir", str(self.out),
                    "--state-dir", str(self.state_dir), "--quiet"
                ])
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(endpoint, proc.stderr)


class D1WorkflowTests(TempWorkspace):
    def seed_search(self):
        self.db.executescript("""
            INSERT INTO works (id,slug,title,created_at,updated_at) VALUES (1,'demo','Demo','x','x');
            INSERT INTO chapters (id,work_id,slug,title,active_version_id,updated_at)
              VALUES (1,1,'first','First',11,'x'), (2,1,'second','Second',22,'x');
            INSERT INTO chapter_versions
              (id,chapter_id,version_num,content_hash,storage_mode,body_text,r2_key,source_filename,created_at)
              VALUES (11,1,1,'h','inline','Inline text',NULL,'a','x'),
                     (22,2,1,'h','r2',NULL,'b.md','b','x');
            INSERT INTO chapters_fts VALUES ('demo','first','First','Inline text'),
                                            ('demo','second','Second','Searchable excerpt');
        """)

    def assert_search(self, db):
        self.assertEqual(db.execute("SELECT count(*) FROM chapters_fts").fetchone()[0], 2)
        self.assertEqual(db.execute(
            "SELECT count(*) FROM chapters_fts WHERE chapters_fts MATCH 'excerpt'"
        ).fetchone()[0], 1)

    def test_script_keeps_search_on_success_failure_and_restore(self):
        self.seed_search()
        wrangler = self.tmp / "test wrangler"
        wrangler.write_text("""#!/usr/bin/env python3
import os, sqlite3, sys
from pathlib import Path
args = sys.argv
def option(name):
    return args[args.index(name) + 1]
assert Path(option('--config')) == Path(__file__).parent / 'config file.jsonc'
db = sqlite3.connect(os.environ['FAKE_WRANGLER_DB'])
if args[2] == 'execute':
    sql = option('--command') if '--command' in args else Path(option('--file')).read_text()
    assert not sql.startswith('--')
    db.executescript(sql)
else:
    assert args[2] == 'export'
    assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='chapters_fts'").fetchone()
    if os.environ.get('FAIL_EXPORT'):
        sys.exit(1)
    Path(option('--output')).write_text('\\n'.join(db.iterdump()))
""")
        wrangler.chmod(0o755)
        (self.tmp / "config file.jsonc").write_text("{}")
        proc = run_cli([
            "export", "--mode", "d1-workflow", "--db", "library", "--out-dir", str(self.out),
            "--wrangler-bin", str(wrangler), "--config", "config file.jsonc",
        ], cwd=self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for fail in ("", "1"):
            proc = subprocess.run(["bash", self.out / "d1-export.sh"], capture_output=True, text=True,
                                  env={**os.environ, "FAIL_EXPORT": fail})
            self.assertEqual(proc.returncode, int(bool(fail)), proc.stderr)
            self.assert_search(self.db)
        restored = sqlite3.connect(":memory:")
        self.addCleanup(restored.close)
        restored.executescript((self.out / "d1-export.sql").read_text())
        for _ in range(2):
            restored.executescript((self.out / "rebuild-fts.sql").read_text())
            self.assert_search(restored)

    def test_retry_after_interrupted_backup_preserves_staged_search(self):
        self.seed_search()
        self.db.executescript(DROP_FTS_SQL)
        self.db.executescript(DROP_FTS_SQL)
        self.db.executescript(RECREATE_FTS_SQL)
        self.assert_search(self.db)

    def test_wrangler_dump_round_trips_escaped_multiline_text(self):
        sql = r"""
            INSERT INTO "works" ("id","slug","title") VALUES(1,'demo','Demo');
            INSERT INTO "chapters" ("id","work_id","slug","title","active_version_id") VALUES(2,1,'a','A',3);
            INSERT INTO "chapter_versions" ("id","chapter_id","storage_mode","body_text")
              VALUES(3,2,'inline',replace(replace('It''s; -- ready,\r\n二\n','\r',char(13)),'\n',char(10)));
        """
        dump = self.tmp / "dump.sql"
        dump.write_text(sql)
        result = rebuild_from_export(dump, self.out)
        self.assertEqual(result.chapters, 1)
        self.assertEqual((self.out / "demo/001-a.md").read_bytes(), "It's; -- ready,\r\n二\n".encode())

    def test_incomplete_sql_exports_fail_without_writing_empty_chapters(self):
        dump = self.tmp / "dump.sql"
        for version in ("", "'inline',NULL", "'r2',NULL", "'inline',unsupported('body')"):
            with self.subTest(version=version):
                sql = """
                    INSERT INTO works (id,slug,title) VALUES (1,'demo','Demo');
                    INSERT INTO chapters (id,work_id,slug,title,active_version_id) VALUES (2,1,'a','A',3);
                """
                if version:
                    sql += f"INSERT INTO chapter_versions (id,chapter_id,storage_mode,body_text) VALUES(3,2,{version});"
                dump.write_text(sql)
                proc = run_cli(["export", "--mode", "sql-parse", "--export-file", str(dump),
                                "--out-dir", str(self.out), "--quiet"])
                self.assertNotEqual(proc.returncode, 0)
                self.assertFalse(list(self.out.rglob("*.md")))

    def test_empty_or_unrecognized_dump_is_not_a_successful_reconstruction(self):
        dump = self.tmp / "dump.sql"
        dump.write_text("PRAGMA defer_foreign_keys=TRUE;")
        proc = run_cli(["export", "--mode", "sql-parse", "--export-file", str(dump),
                        "--out-dir", str(self.out), "--quiet"])
        self.assertNotEqual(proc.returncode, 0)

    def test_d1_workflow_script_is_safe_and_complete(self):
        proc = run_cli([
            "export", "--mode", "d1-workflow", "--db", "library", "--out-dir", str(self.out),
            "--r2-bucket", "media-bucket", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        script_path = self.out / "d1-export.sh"
        self.assertTrue(script_path.exists())
        script = script_path.read_text(encoding="utf-8")
        self.assertIn("DROP TABLE IF EXISTS chapters_fts", script)
        self.assertIn("d1 export", script)
        self.assertIn("CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts", script)
        self.assertIn("chapter_versions", script)
        self.assertIn("--skip-confirmation", script)
        self.assertIn("restoring the search index", script)
        # The README must reference the bucket for the R2 restore.
        readme = (self.out / "RESTORE.md").read_text(encoding="utf-8")
        self.assertIn("media-bucket", readme)
        self.assertIn("--file=d1-export.sql", readme)
        self.assertTrue((self.out / "rebuild-fts.sql").exists())
        self.assertTrue((self.out / "schema.sql").exists())
        # The script must restore the index even when export fails.
        self.assertIn("if !", script)
        self.assertIn("restore_index", script)

    def test_parse_d1_export_and_rebuild_tree(self):
        sql = """
        INSERT INTO works (id, slug, title, author, kind, status, summary, word_count_total, created_at, updated_at) VALUES (1, 'parsed', 'Parsed Work', 'A. Author', 'novel', 'completed', NULL, 4, 'x', 'x');
        INSERT INTO chapters (id, work_id, volume_num, volume_label, chapter_number, slug, title, active_version_id, archived_at, updated_at) VALUES (10, 1, 1, NULL, 1, '001-a', 'Alpha', 100, NULL, 'x');
        INSERT INTO chapter_versions (id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at) VALUES (100, 10, 1, 'h', 'inline', 'Body alpha.', NULL, 2, '001-a.md', 'x');
        INSERT INTO chapter_versions (id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at) VALUES (101, 10, 2, 'h2', 'inline', 'Body beta.', NULL, 2, '001-a.md', 'x');
        """
        parsed = parse_d1_export(sql)
        self.assertIn("parsed", parsed.works)
        self.assertEqual(len(parsed.chapters), 1)
        self.assertEqual(len(parsed.versions), 2)

        export_file = self.tmp / "export.sql"
        export_file.write_text(sql, encoding="utf-8")
        result = rebuild_from_export(export_file, self.out)
        self.assertEqual(result.works, 1)
        work_dir = self.out / "parsed"
        self.assertTrue((work_dir / "work.yaml").exists())
        body = (work_dir / "001-alpha.md").read_text(encoding="utf-8")
        self.assertIn("Body alpha.", body, "active version (id 100) should be exported")
        meta = (work_dir / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("title: Parsed Work", meta)

    def test_inline_list_plan_human_editability(self):
        # A plan from bootstrap must round-trip through the CLI loader.
        from tests.python.test_bootstrap import write

        write(self.raw / "notes" / "n.md", "# Note\n\nBody.\n")
        plan = self.tmp / "plan.yaml"
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        text = plan.read_text(encoding="utf-8")
        text = text.replace("kind: note", "kind: article")
        plan.write_text(text, encoding="utf-8")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--stage", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        metas = list(self.stage.glob("*/work.yaml"))
        self.assertEqual(len(metas), 1)
        meta = metas[0].read_text(encoding="utf-8")
        self.assertIn("kind: article", meta)
