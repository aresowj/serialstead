"""Smoke test the pinned Wrangler with local D1 and R2 only."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "scripts/library_cli.py"
WRANGLER = ROOT / "node_modules/.bin/wrangler"


class LocalLibraryTests(unittest.TestCase):
    def test_import_repeat_backup_and_restore(self):
        with tempfile.TemporaryDirectory(prefix="serialstead local ") as tmp:
            folder = Path(tmp)
            config = folder / "local config.json"
            config.write_text(json.dumps({
                "name": "local-test",
                "d1_databases": [
                    {"binding": name.upper(), "database_name": name, "database_id": str(i) * 8 +
                     "-1111-1111-1111-111111111111"} for i, name in enumerate(("source", "restored"), 1)
                ],
                "r2_buckets": [{"binding": "MEDIA_BUCKET", "bucket_name": "test-media"}],
            }))
            env = dict(os.environ, WRANGLER_SEND_METRICS="false", LIBRARY_R2_BUCKET="", R2_BUCKET_NAME="")

            def run(*args):
                result = subprocess.run(args, cwd=folder, env=env, text=True, capture_output=True, timeout=120)
                self.assertEqual(result.returncode, 0, result.stdout[-1000:] + result.stderr[-1500:])
                return result.stdout

            def d1(db, *args):
                return run(WRANGLER, "d1", "execute", db, "--local", "--config", config, "--yes", *args)

            def ingest():
                return json.loads(run(sys.executable, CLI, "ingest", "--source", "tree", "--out-dir", "sql",
                                      "--state-dir", "state", "--db", "source", "--config", config,
                                      "--no-generated-covers", "--r2-spillover", "--json"))

            schema = folder / "schema.sql"
            schema.write_text((ROOT / "schema.sql").read_text().replace("PRAGMA foreign_keys = ON;", ""))
            d1("source", "--file", schema)
            book = folder / "tree/book"
            book.mkdir(parents=True)
            for i in range(1, 4):
                (book / f"00{i}-part.txt").write_text(str(i) * 40000)
            giant = book / "004-large.txt"
            giant.write_text("originalvolume " * 6000)
            self.assertGreater(ingest()["apply"]["applied_batches"], 1)
            replacement = "A reader's notes.\n\n第二章\n"
            (book / "003-part.txt").write_text(replacement)
            giant.write_text("revisedvolume " * 6000)
            self.assertEqual(ingest()["summary"]["updated"], 2)
            self.assertFalse(ingest()["applied"])

            cover = folder / "cover.png"
            cover.write_bytes(b"test cover")
            run(WRANGLER, "r2", "object", "put", "test-media/covers/book.png",
                "--file", cover, "--local", "--config", config)
            d1("source", "--command", """
                UPDATE works SET cover_r2_key='covers/book.png';
                INSERT INTO reading_progress (work_id,chapter_id,paragraph_index,updated_at)
                  SELECT work_id,id,7,'today' FROM chapters WHERE slug='004-large';
                INSERT INTO bookmarks (work_id,chapter_id,version_id,paragraph_index,note,created_at,updated_at)
                  SELECT work_id,id,active_version_id,7,'my note','today','today'
                  FROM chapters WHERE slug='004-large';
            """)
            run(sys.executable, CLI, "export", "--mode", "d1-workflow", "--db", "source",
                "--config", config, "--out-dir", "backup", "--state-dir", "state")
            backup = folder / "backup"
            run("bash", backup / "d1-export.sh")
            for filename in ("d1-export.sql", "rebuild-fts.sql"):
                d1("restored", "--file", backup / filename)

            snapshots = []
            for db in ("source", "restored"):
                rows = json.loads(d1(db, "--json", "--command",
                    "SELECT c.slug, v.id, v.version_num, v.content_hash, v.r2_key, "
                    "c.active_version_id=v.id AS active FROM chapters c "
                    "JOIN chapter_versions v ON v.chapter_id=c.id ORDER BY c.slug, v.version_num"
                ))[0]["results"]
                self.assertEqual(len(rows), 6)
                snapshots.append(rows)
                self.assertEqual(rows[3]["content_hash"], hashlib.sha256(replacement.encode()).hexdigest())
                self.assertTrue(rows[3]["active"])
                self.assertNotEqual(rows[4]["r2_key"], rows[5]["r2_key"])
                hits = json.loads(d1(db, "--json", "--command",
                    "SELECT chapter_slug FROM chapters_fts WHERE chapters_fts MATCH 'revisedvolume'"
                ))[0]["results"]
                self.assertEqual(hits, [{"chapter_slug": "004-large"}])
                progress = json.loads(d1(db, "--json", "--command",
                    "SELECT p.paragraph_index,b.note,b.version_id FROM bookmarks b "
                    "JOIN reading_progress p ON p.chapter_id=b.chapter_id"
                ))[0]["results"]
                self.assertEqual(progress, [{"paragraph_index": 7, "note": "my note", "version_id": rows[-1]["id"]}])
            self.assertEqual(*snapshots)

            r2 = [sys.executable, CLI, "export", "--local", "--out-dir", backup / "r2"]
            for mode in ("r2", "r2-verify"):
                run(*r2, "--mode", mode, "--config", config, "--export-file", backup / "d1-export.sql")
            target = folder / "restore.json"
            target.write_text(config.read_text().replace("test-media", "restored-media"))
            run(*r2, "--mode", "r2-restore", "--config", target)
            obj = folder / "object"
            run(WRANGLER, "r2", "object", "get", "restored-media/covers/book.png",
                "--file", obj, "--local", "--config", target)
            self.assertEqual(obj.read_bytes(), cover.read_bytes())
            for row in rows[-2:]:
                run(WRANGLER, "r2", "object", "get", "restored-media/" + row["r2_key"],
                    "--file", obj, "--local", "--config", target)
                self.assertEqual(hashlib.sha256(obj.read_bytes()).hexdigest(), row["content_hash"])

            sys.path.insert(0, str(ROOT / "scripts"))
            from lib.export import parse_d1_export
            parsed = parse_d1_export((backup / "d1-export.sql").read_text())
            self.assertEqual(len(parsed.versions), 6)
            self.assertIn(replacement, [v["body_text"] for v in parsed.versions])


if __name__ == "__main__":
    unittest.main()
