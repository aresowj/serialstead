"""The UI build has a web target (public/) and a Capacitor app target (dist/app).

`--app` must define LIBRARY_APP for the local SQLite data seam, ship the
committed webfonts with the shell, and never touch the committed public/ build.
`--check` stays web-only and verifies the committed public/ output.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests.python.helpers import ROOT

sys.path.insert(0, str(ROOT / "scripts"))

import build_ui  # noqa: E402

PUBLIC = ROOT / "public"
APP_ICON_RELS = sorted(
    f"icons/{p.name}" for p in (ROOT / "src" / "ui" / "icons").glob("*.png")
)
FONT_RELS = sorted(
    f"fonts/{p.name}" for p in (PUBLIC / "fonts").iterdir() if p.is_file()
)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def snapshot(root: Path) -> dict[str, tuple[int, str]]:
    return {
        str(p.relative_to(root)): (p.stat().st_size, sha256_file(p))
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }


class AppBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="build-ui-app-test-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.app_out = self.tmp / "dist" / "app"
        self._orig_app_out = build_ui.APP_OUT
        build_ui.APP_OUT = self.app_out
        self.addCleanup(setattr, build_ui, "APP_OUT", self._orig_app_out)

    def test_app_cli_builds_expected_bundle_without_touching_public(self):
        self.assertEqual(self._orig_app_out, ROOT / "dist" / "app")
        # A previous app build (or older script) may have left sw.js behind.
        self.app_out.mkdir(parents=True)
        (self.app_out / "sw.js").write_text("stale", encoding="utf-8")
        (self.app_out / "stale.txt").write_text("stale", encoding="utf-8")
        before_public = snapshot(PUBLIC)
        commands: list[list[str]] = []
        real_run = build_ui.subprocess.run

        def spy(cmd, *args, **kwargs):
            commands.append(list(cmd))
            return real_run(cmd, *args, **kwargs)

        stdout = io.StringIO()
        with (
            mock.patch.object(sys, "argv", ["build_ui.py", "--app"]),
            mock.patch.object(build_ui.subprocess, "run", side_effect=spy),
            contextlib.redirect_stdout(stdout),
        ):
            rc = build_ui.main()

        self.assertEqual(rc, 0)
        self.assertIn("built dist/app", stdout.getvalue())
        self.assertEqual(len(commands), 1)
        cmd = commands[0]
        self.assertIn("--define:LIBRARY_APP=true", cmd)
        self.assertIn("--minify", cmd)
        self.assertIn(f"--outfile={self.app_out / 'assets' / 'app.js'}", cmd)

        expected = [
            "index.html",
            "assets/app.js",
            "assets/app.css",
            "manifest.webmanifest",
            "favicon.svg",
            "build-manifest.json",
            *APP_ICON_RELS,
            *FONT_RELS,
        ]
        for rel in expected:
            self.assertTrue((self.app_out / rel).is_file(), rel)
        self.assertFalse((self.app_out / "sw.js").exists())
        self.assertFalse((self.app_out / "stale.txt").exists())

        self.assertEqual(
            (self.app_out / "assets" / "app.css").read_bytes(),
            (ROOT / "src" / "ui" / "app.css").read_bytes(),
        )
        self.assertEqual(
            (self.app_out / "manifest.webmanifest").read_bytes(),
            (ROOT / "src" / "ui" / "manifest.webmanifest").read_bytes(),
        )
        self.assertEqual(
            (self.app_out / "favicon.svg").read_bytes(),
            (ROOT / "src" / "ui" / "favicon.svg").read_bytes(),
        )
        for rel in APP_ICON_RELS:
            self.assertEqual(
                (self.app_out / rel).read_bytes(),
                (ROOT / "src" / "ui" / rel).read_bytes(),
            )
        for rel in FONT_RELS:
            self.assertEqual(
                (self.app_out / rel).read_bytes(),
                (PUBLIC / rel).read_bytes(),
            )

        manifest = json.loads(
            (self.app_out / "build-manifest.json").read_text(encoding="utf-8")
        )
        self.assertEqual(
            manifest["js"], sha256_file(self.app_out / "assets" / "app.js")[:10]
        )
        self.assertEqual(
            manifest["css"], sha256_file(self.app_out / "assets" / "app.css")[:10]
        )
        self.assertIn("assets/app.js", manifest["files"])
        self.assertIn("index.html", manifest["files"])
        self.assertIn("fonts/old-song.woff2", manifest["files"])
        self.assertNotIn("sw.js", manifest["files"])
        self.assertNotIn("build-manifest.json", manifest["files"])

        index = (self.app_out / "index.html").read_text(encoding="utf-8")
        self.assertIn(f"/assets/app.css?v={manifest['css']}", index)
        self.assertIn(f"/assets/app.js?v={manifest['js']}", index)
        self.assertNotIn('href="/assets/app.css"', index)
        self.assertNotIn('src="/assets/app.js"', index)

        self.assertEqual(snapshot(PUBLIC), before_public)


class DefineTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="build-ui-define-test-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    def test_define_app_replaces_library_app_and_web_leaves_it_undefined(self):
        entry = self.tmp / "entry.js"
        entry.write_text(
            'console.log(typeof LIBRARY_APP !== "undefined" && LIBRARY_APP ? "app" : "web");\n',
            encoding="utf-8",
        )

        app_js = self.tmp / "app.js"
        build_ui.run_esbuild(entry, app_js, minify=False, define_app=True)
        app_text = app_js.read_text(encoding="utf-8")
        self.assertNotIn("LIBRARY_APP", app_text)
        self.assertIn('"app"', app_text)

        web_js = self.tmp / "web.js"
        build_ui.run_esbuild(entry, web_js, minify=False, define_app=False)
        web_text = web_js.read_text(encoding="utf-8")
        self.assertIn("LIBRARY_APP", web_text)
        self.assertIn('"web"', web_text)


class WebBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="build-ui-web-test-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.web_out = self.tmp / "public"
        # The web build leaves the committed fonts in place; seed them so the
        # temp build mirrors a real checkout (sw.js hashes these faces).
        shutil.copytree(PUBLIC / "fonts", self.web_out / "fonts")

        self._orig_out = build_ui.OUT
        self._orig_manifest = build_ui.MANIFEST
        build_ui.OUT = self.web_out
        build_ui.MANIFEST = self.web_out / "build-manifest.json"
        self.addCleanup(setattr, build_ui, "OUT", self._orig_out)
        self.addCleanup(setattr, build_ui, "MANIFEST", self._orig_manifest)

    def test_web_build_matches_committed_public_and_needs_no_define(self):
        commands: list[list[str]] = []
        real_run = build_ui.subprocess.run

        def spy(cmd, *args, **kwargs):
            commands.append(list(cmd))
            return real_run(cmd, *args, **kwargs)

        with mock.patch.object(build_ui.subprocess, "run", side_effect=spy):
            manifest = build_ui.build()

        self.assertEqual(len(commands), 1)
        cmd = commands[0]
        self.assertFalse(any(c.startswith("--define:") for c in cmd))
        self.assertIn(f"--outfile={self.web_out / 'assets' / 'app.js'}", cmd)

        committed = json.loads(
            (PUBLIC / "build-manifest.json").read_text(encoding="utf-8")
        )
        self.assertEqual(manifest, committed)
        for rel in committed["files"]:
            self.assertEqual(
                (self.web_out / rel).read_bytes(),
                (PUBLIC / rel).read_bytes(),
                rel,
            )
        self.assertEqual(
            (self.web_out / "build-manifest.json").read_bytes(),
            (PUBLIC / "build-manifest.json").read_bytes(),
        )


class CheckModeTests(unittest.TestCase):
    def test_check_cli_still_passes_on_committed_public(self):
        stdout = io.StringIO()
        with (
            mock.patch.object(sys, "argv", ["build_ui.py", "--check"]),
            contextlib.redirect_stdout(stdout),
        ):
            rc = build_ui.main()
        self.assertEqual(rc, 0)
        self.assertIn("public/ is up to date", stdout.getvalue())

    def test_app_and_check_are_mutually_exclusive(self):
        stderr = io.StringIO()
        with (
            mock.patch.object(sys, "argv", ["build_ui.py", "--app", "--check"]),
            contextlib.redirect_stderr(stderr),
            self.assertRaises(SystemExit) as ctx,
        ):
            build_ui.main()
        self.assertEqual(ctx.exception.code, 2)
        self.assertIn("not allowed with argument", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
