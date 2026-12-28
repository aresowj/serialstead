"""R2 backup / restore / verify, plus SigV4 listing."""

from __future__ import annotations

import json
import unittest
from datetime import datetime, timezone
from pathlib import Path

from tests.python.helpers import TempWorkspace, run_cli

from lib import r2backup as rb2
from lib.export import parse_d1_export
from lib.r2backup import (
    MANIFEST_NAME,
    R2Object,
    _parse_list_xml,
    backup_r2,
    keys_from_parsed_export,
    restore_r2,
    sigv4_headers,
    verify_backup,
)

D1_FIXTURE = """
INSERT INTO works (id, slug, title, cover_r2_key, created_at, updated_at)
  VALUES (1, 'demo', 'Demo', 'media/demo/cover.png', 'x', 'x');
INSERT INTO chapters (id, work_id, volume_num, chapter_number, slug, title, active_version_id, updated_at)
  VALUES (10, 1, 1, 1, '001-a', 'A', 100, 'x');
INSERT INTO chapter_versions (id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)
  VALUES (100, 10, 1, 'h', 'inline', 'Body with ![pic](/api/media/works/demo/media/pic.png) link.', NULL, 3, '001-a.md', 'x');
INSERT INTO chapter_versions (id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)
  VALUES (101, 10, 2, 'h2', 'r2', NULL, 'chapters/demo/001-a.md', 400, '001-a.md', 'x');
"""


class KeyDiscoveryTests(TempWorkspace):
    def test_d1_backup_includes_candidate_and_active_covers(self):
        sql = D1_FIXTURE.replace("media/demo/cover.png", "works/demo/cover")
        sql += "INSERT INTO work_covers (id,work_id,r2_key) VALUES (1,1,'candidate.png');"
        keys = keys_from_parsed_export(parse_d1_export(sql))
        self.assertIn("candidate.png", keys)
        self.assertIn("works/demo/cover", keys)

    def test_keys_come_from_covers_chapters_and_inline_media(self):
        parsed = parse_d1_export(D1_FIXTURE)
        keys = keys_from_parsed_export(parsed)
        self.assertIn("media/demo/cover.png", keys)
        self.assertIn("chapters/demo/001-a.md", keys)
        self.assertIn("works/demo/media/pic.png", keys, "inline /api/media links must be discovered")
        self.assertEqual(
            keys["media/demo/cover.png"],
            "cover for demo",
        )

    def test_inline_media_links_are_url_decoded(self):
        sql = D1_FIXTURE.replace(
            "works/demo/media/pic.png", "works/demo/media/a%20space.png"
        )
        keys = keys_from_parsed_export(parse_d1_export(sql))
        self.assertIn("works/demo/media/a space.png", keys)

    def test_local_state_and_tree_discovery(self):
        state = self.state_dir / "ingest_state.sqlite3"
        import sqlite3

        from lib.state import IngestState

        with IngestState(state) as st:
            st.begin_run("run-1", "bootstrap")
            st.upsert_work("novel", "Novel", "novel", cover_r2_key="covers/novel.svg")
            st.upsert_chapter(
                work_slug="novel",
                slug="001-a",
                title="A",
                volume_num=1,
                chapter_number=1,
                source_path="001-a.md",
                content_hash="h",
                version_num=1,
                word_count=5,
                storage_mode="r2",
                r2_key="chapters/novel/001-a.md",
            )
        src = self.tmp / "tree"
        media = src / "novel" / "media"
        media.mkdir(parents=True)
        (media / "map.png").write_bytes(b"png")
        (media / "cover.png").write_bytes(b"cover")

        keys = rb2.keys_from_state_and_tree(state, src)
        self.assertIn("chapters/novel/001-a.md", keys)
        self.assertIn("works/novel/media/map.png", keys)
        self.assertIn("media/novel/cover.png", keys)
        # Art drawn by bootstrap/ingest is recorded in the mirror, so the
        # no-D1-dump path still backs it up.
        self.assertEqual(keys["covers/novel.svg"], "cover for novel")


class SigV4Tests(unittest.TestCase):
    def test_signature_is_deterministic_and_scoped(self):
        now = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
        headers = sigv4_headers(
            method="GET",
            host="acc.r2.cloudflarestorage.com",
            path="/bucket",
            query={"list-type": "2", "prefix": "a b/"},
            access_key="AKID",
            secret_key="SECRET",
            now=now,
        )
        self.assertIn("Credential=AKID/20260102/auto/s3/aws4_request", headers["Authorization"])
        self.assertIn("SignedHeaders=host;x-amz-content-sha256;x-amz-date", headers["Authorization"])
        self.assertEqual(headers["x-amz-date"], "20260102T030405Z")
        again = sigv4_headers(
            method="GET",
            host="acc.r2.cloudflarestorage.com",
            path="/bucket",
            query={"list-type": "2", "prefix": "a b/"},
            access_key="AKID",
            secret_key="SECRET",
            now=now,
        )
        self.assertEqual(headers["Authorization"], again["Authorization"])
        different = sigv4_headers(
            method="GET",
            host="acc.r2.cloudflarestorage.com",
            path="/bucket",
            query={"list-type": "2", "prefix": "other/"},
            access_key="AKID",
            secret_key="SECRET",
            now=now,
        )
        self.assertNotEqual(headers["Authorization"], different["Authorization"])

    def test_list_xml_parses_keys_sizes_and_pagination(self):
        xml = b"""<?xml version="1.0"?>
        <ListBucketResult>
          <IsTruncated>true</IsTruncated>
          <NextContinuationToken>TOKEN123</NextContinuationToken>
          <Contents><Key>covers/one.png</Key><Size>12</Size><ETag>&quot;abc&quot;</ETag></Contents>
          <Contents><Key>works/a&amp;b/x.png</Key><Size>34</Size><ETag>&quot;def&quot;</ETag></Contents>
        </ListBucketResult>"""
        parsed = _parse_list_xml(xml)
        self.assertTrue(parsed["truncated"])
        self.assertEqual(parsed["next_token"], "TOKEN123")
        self.assertEqual(parsed["objects"][0].key, "covers/one.png")
        self.assertEqual(parsed["objects"][0].size, 12)
        self.assertEqual(parsed["objects"][1].key, "works/a&b/x.png", "XML entities must be decoded")


class R2BackupTests(TempWorkspace):
    def _seed_bucket(self, objects: dict[str, bytes]) -> None:
        for key, data in objects.items():
            dest = self.r2_dir / "test-media" / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

    def test_backup_downloads_referenced_objects_and_writes_a_manifest(self):
        self._seed_bucket(
            {
                "media/demo/cover.png": b"cover-bytes",
                "chapters/demo/001-a.md": b"chapter body from r2",
                "works/demo/media/pic.png": b"image-bytes",
            }
        )
        keys = {
            "media/demo/cover.png": "cover for demo",
            "chapters/demo/001-a.md": "chapter body",
            "works/demo/media/pic.png": "inline media",
        }
        out = self.tmp / "backup"
        result = backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys=keys,
            progress=False,
        )
        self.assertEqual(result.objects, 3)
        self.assertEqual(result.failures, [])
        self.assertEqual(result.bytes, len(b"cover-bytes") + len(b"chapter body from r2") + len(b"image-bytes"))

        manifest = json.loads((out / MANIFEST_NAME).read_text(encoding="utf-8"))
        self.assertEqual(manifest["bucket"], "test-media")
        self.assertEqual(len(manifest["objects"]), 3)
        self.assertEqual(
            (out / "objects" / "media" / "demo" / "cover.png").read_bytes(),
            b"cover-bytes",
        )
        paths = {entry["key"]: entry["path"] for entry in manifest["objects"]}
        self.assertEqual(paths["chapters/demo/001-a.md"], "objects/chapters/demo/001-a.md")

        report = verify_backup(out)
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["objects"], 3)

    def test_backup_is_resumable_and_skips_matching_files(self):
        self._seed_bucket({"covers/a.png": b"aaaa", "covers/b.png": b"bbbb"})
        out = self.tmp / "backup"
        args = dict(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"covers/a.png": "x", "covers/b.png": "y"},
            progress=False,
        )
        backup_r2(**args)
        first_downloads = len([l for l in self.logs() if l.get("kind") == "r2" and l.get("action") == "get"])
        self.assertEqual(first_downloads, 2)

        # Second run: nothing changed, so no new downloads.
        second = backup_r2(**args)
        self.assertEqual(second.objects, 2)
        self.assertEqual(second.skipped, 2)
        total_downloads = len([l for l in self.logs() if l.get("kind") == "r2" and l.get("action") == "get"])
        self.assertEqual(total_downloads, first_downloads, "unchanged files must not be re-downloaded")

        # Corrupt a local copy: only that file is fetched again.
        (out / "objects" / "covers" / "a.png").write_bytes(b"tampered")
        third = backup_r2(**args)
        self.assertEqual(third.skipped, 1)
        self.assertEqual(third.objects, 2)
        self.assertEqual((out / "objects" / "covers" / "a.png").read_bytes(), b"aaaa")
        # Reusing the path for another target must not relabel cached bytes.
        from lib.util import CliError
        for change in ({"bucket": "another-bucket"}, {"remote": False}):
            with self.assertRaisesRegex(CliError, "different"):
                backup_r2(**{**args, **change})

    def test_missing_remote_object_keeps_good_files_but_fails_verification(self):
        self._seed_bucket({"covers/present.png": b"ok"})
        out = self.tmp / "backup"
        result = backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"covers/present.png": "ok", "covers/gone.png": "missing"},
            progress=False,
        )
        self.assertEqual(result.objects, 1)
        self.assertEqual(len(result.failures), 1)
        self.assertEqual(result.failures[0]["key"], "covers/gone.png")
        report = verify_backup(out)
        self.assertFalse(report["ok"])
        self.assertEqual(report["missing"], ["covers/gone.png"])
        restored = restore_r2(backup_dir=out, bucket="destination", remote=False,
                              wrangler_bin=str(self.wrangler_cmd()[1]), progress=False)
        self.assertEqual(restored.uploaded, 0)
        self.assertEqual(restored.failures, result.failures)

    def test_unsafe_keys_cannot_escape_the_backup_directory(self):
        self._seed_bucket({"covers/x.png": b"x"})
        out = self.tmp / "backup"
        result = backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"../../etc/passwd": "evil", "covers/x.png": "ok"},
            progress=False,
        )
        # The traversal key is flattened into the objects dir, never outside it.
        for path in (out / "objects").rglob("*"):
            self.assertTrue(str(path.resolve()).startswith(str((out / "objects").resolve())))
        self.assertFalse((self.tmp / "etc").exists())

    def test_restore_round_trip_and_hash_verification(self):
        self._seed_bucket({"covers/a.png": b"alpha", "chapters/x.md": b"body"})
        out = self.tmp / "backup"
        backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"covers/a.png": "c", "chapters/x.md": "b"},
            progress=False,
        )

        # Wipe the bucket, then restore from the backup.
        import shutil

        shutil.rmtree(self.r2_dir / "test-media")
        result = restore_r2(
            backup_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            progress=False,
        )
        self.assertEqual(result.uploaded, 2)
        self.assertEqual(result.failures, [])
        self.assertEqual((self.r2_dir / "test-media" / "covers" / "a.png").read_bytes(), b"alpha")
        self.assertEqual((self.r2_dir / "test-media" / "chapters" / "x.md").read_bytes(), b"body")

    def test_restore_refuses_corrupt_files(self):
        self._seed_bucket({"covers/a.png": b"alpha"})
        out = self.tmp / "backup"
        backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"covers/a.png": "c"},
            progress=False,
        )
        (out / "objects" / "covers" / "a.png").write_bytes(b"corrupted")
        result = restore_r2(
            backup_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            progress=False,
        )
        self.assertEqual(result.uploaded, 0)
        self.assertEqual(len(result.failures), 1)
        self.assertIn("sha256 mismatch", result.failures[0]["error"])

    def test_restore_dry_run_uploads_nothing(self):
        self._seed_bucket({"covers/a.png": b"alpha"})
        out = self.tmp / "backup"
        backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"covers/a.png": "c"},
            progress=False,
        )
        import shutil

        shutil.rmtree(self.r2_dir / "test-media")
        result = restore_r2(
            backup_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            dry_run=True,
            progress=False,
        )
        self.assertEqual(result.uploaded, 0)
        self.assertEqual(result.skipped, 1)
        self.assertFalse((self.r2_dir / "test-media").exists())

    def test_verify_detects_missing_and_corrupt_objects(self):
        self._seed_bucket({"a.png": b"a", "b.png": b"b"})
        out = self.tmp / "backup"
        backup_r2(
            out_dir=out,
            bucket="test-media",
            remote=True,
            wrangler_bin=str(self.wrangler_cmd()[1]),
            mode="keys",
            keys={"a.png": "a", "b.png": "b"},
            progress=False,
        )
        (out / "objects" / "a.png").unlink()
        (out / "objects" / "b.png").write_bytes(b"tampered")
        report = verify_backup(out)
        self.assertFalse(report["ok"])
        self.assertEqual(report["missing"], ["a.png"])
        self.assertEqual(report["corrupt"], ["b.png"])

    def test_s3_mode_requires_credentials(self):
        from lib.util import CliError

        with self.assertRaises(CliError) as ctx:
            backup_r2(
                out_dir=self.tmp / "backup",
                bucket="b",
                remote=True,
                wrangler_bin=str(self.wrangler_cmd()[1]),
                mode="s3",
                progress=False,
            )
        self.assertIn("missing: R2_ACCOUNT_ID", str(ctx.exception))
        self.assertIn("NOT a Cloudflare API token", str(ctx.exception.hint or ""))

    def test_s3_403_explains_the_api_token_trap(self):
        import urllib.error
        import urllib.request

        import lib.r2backup as mod

        def opener(request):
            raise urllib.error.HTTPError(
                request.full_url, 403, "Forbidden", {}, _Body(b"<Error>SignatureDoesNotMatch</Error>")
            )

        class _Body:
            def __init__(self, data: bytes):
                self._data = data

            def read(self):
                return self._data

            def close(self):
                return None

        original = mod.urllib.request.urlopen
        try:
            mod.urllib.request.urlopen = opener
            with self.assertRaises(Exception) as ctx:
                mod.list_objects_s3(
                    account_id="acc",
                    bucket="b",
                    access_key="api-token-id",
                    secret_key="api-token-value",
                )
            hint = getattr(ctx.exception, "hint", "") or ""
            self.assertIn("Cloudflare API token", hint)
            self.assertIn("Access Key ID", hint)
        finally:
            mod.urllib.request.urlopen = original
        void = urllib.request

    def test_s3_mode_lists_and_downloads_every_object(self):
        import urllib.request

        self._seed_bucket({"orphan.bin": b"orphaned", "a/known.png": b"known"})

        class FakeResponse:
            def __init__(self, payload: bytes):
                self.payload = payload

            def read(self):
                return self.payload

        xml = b"""<?xml version="1.0"?><ListBucketResult>
          <IsTruncated>false</IsTruncated>
          <Contents><Key>orphan.bin</Key><Size>8</Size><ETag>&quot;x&quot;</ETag></Contents>
          <Contents><Key>a/known.png</Key><Size>5</Size><ETag>&quot;y&quot;</ETag></Contents>
        </ListBucketResult>"""

        seen: list[str] = []

        def opener(request):
            seen.append(request.full_url)
            return FakeResponse(xml)

        import lib.r2backup as mod

        original = mod.list_objects_s3
        try:
            mod.list_objects_s3 = lambda **kwargs: [
                R2Object("orphan.bin", 8, "x"),
                R2Object("a/known.png", 5, "y"),
            ]
            result = backup_r2(
                out_dir=self.tmp / "backup",
                bucket="test-media",
                remote=True,
                wrangler_bin=str(self.wrangler_cmd()[1]),
                mode="s3",
                account_id="acc",
                access_key="ak",
                secret_key="sk",
                progress=False,
            )
        finally:
            mod.list_objects_s3 = original
        self.assertEqual(result.objects, 2)
        self.assertTrue((self.tmp / "backup" / "objects" / "orphan.bin").exists())
        self.assertTrue((self.tmp / "backup" / "objects" / "a" / "known.png").exists())
        void = urllib.request  # keep import meaningful
        void = opener
        void = seen


class R2CliTests(TempWorkspace):
    def _seed_bucket(self, objects: dict[str, bytes]) -> None:
        for key, data in objects.items():
            dest = self.r2_dir / "test-media" / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

    def test_cli_backs_up_r2_from_a_d1_export(self):
        self._seed_bucket(
            {
                "media/demo/cover.png": b"cover-bytes",
                "chapters/demo/001-a.md": b"chapter body",
                "works/demo/media/pic.png": b"pic",
            }
        )
        export_file = self.tmp / "d1.sql"
        export_file.write_text(D1_FIXTURE, encoding="utf-8")
        out = self.tmp / "backup"
        proc = run_cli([
            "export", "--mode", "r2",
            "--r2-bucket", "test-media",
            "--remote",
            "--export-file", str(export_file),
            "--out-dir", str(out),
            *self.wrangler_cmd(),
            "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertTrue((out / MANIFEST_NAME).exists())
        self.assertTrue((out / "objects" / "media" / "demo" / "cover.png").exists())
        self.assertTrue((out / "objects" / "works" / "demo" / "media" / "pic.png").exists())

        # Verify via the CLI.
        verify = run_cli(["export", "--mode", "r2-verify", "--out-dir", str(out), "--quiet"])
        self.assertEqual(verify.returncode, 0, verify.stderr + verify.stdout)

        # The manifest alone cannot detect a legacy key overwritten by a later version.
        import hashlib
        latest = hashlib.sha256(b"chapter body").hexdigest()
        export_file.write_text(D1_FIXTURE + f"""
          INSERT INTO chapter_versions (id,chapter_id,version_num,content_hash,storage_mode,r2_key)
          VALUES (102,10,3,'{latest}','r2','chapters/demo/001-a.md');
        """)
        audit = run_cli(["export", "--mode", "r2-verify", "--out-dir", str(out),
                         "--export-file", str(export_file), "--json"])
        self.assertEqual(audit.returncode, 2, audit.stderr)
        report = json.loads(audit.stdout)
        self.assertEqual(report["shared_keys"], {"chapters/demo/001-a.md": [101, 102]})
        self.assertEqual(report["mismatched_versions"], [101])

    def test_cli_r2_verify_fails_on_damage(self):
        self._seed_bucket({"a.png": b"a"})
        export_file = self.tmp / "d1.sql"
        export_file.write_text(
            "INSERT INTO chapter_versions (id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)\n"
            "VALUES (1, 1, 1, 'h', 'r2', NULL, 'a.png', 1, 'a.md', 'x');",
            encoding="utf-8",
        )
        out = self.tmp / "backup"
        run_cli([
            "export", "--mode", "r2", "--r2-bucket", "test-media", "--remote",
            "--export-file", str(export_file), "--out-dir", str(out),
            *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        (out / "objects" / "a.png").write_bytes(b"damaged")
        verify = run_cli(["export", "--mode", "r2-verify", "--out-dir", str(out), "--quiet"])
        self.assertNotEqual(verify.returncode, 0)
        self.assertIn("sha256", verify.stderr.lower())

    def test_cli_restore_round_trip(self):
        self._seed_bucket({"covers/a.png": b"alpha"})
        export_file = self.tmp / "d1.sql"
        export_file.write_text(
            "INSERT INTO works (id, slug, title, cover_r2_key, created_at, updated_at)\n"
            "VALUES (1, 'w', 'W', 'covers/a.png', 'x', 'x');",
            encoding="utf-8",
        )
        out = self.tmp / "backup"
        run_cli([
            "export", "--mode", "r2", "--r2-bucket", "test-media", "--remote",
            "--export-file", str(export_file), "--out-dir", str(out),
            *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        import shutil

        shutil.rmtree(self.r2_dir / "test-media")
        proc = run_cli([
            "export", "--mode", "r2-restore", "--r2-bucket", "test-media", "--remote",
            "--out-dir", str(out), *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual((self.r2_dir / "test-media" / "covers" / "a.png").read_bytes(), b"alpha")

    def test_cli_with_no_referenced_keys_warns_and_writes_an_empty_manifest(self):
        # The repo's wrangler.jsonc supplies a bucket, so this must not error;
        # it should explain how to find keys and still leave a manifest behind.
        proc = run_cli([
            "export", "--mode", "r2", "--r2-bucket", "test-media", "--remote",
            "--out-dir", str(self.out), *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("no R2 keys found", proc.stderr)
        self.assertTrue((self.out / MANIFEST_NAME).exists())
