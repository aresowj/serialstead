"""Cross-platform behaviour: Windows is the awkward one.

Wrangler emits UTF-8 regardless of platform, while Windows text mode decodes
pipes with the ANSI code page (cp1252, cp936, …). Decoding those bytes that way
raises UnicodeDecodeError inside subprocess's reader thread, which surfaces as a
wall of tracebacks and a half-finished import.
"""

from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

from tests.python.helpers import TempWorkspace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))

from lib.wrangler import default_runner, find_wrangler  # noqa: E402


class SubprocessDecodingTests(TempWorkspace):
    def test_utf8_output_from_a_child_process_is_decoded_not_fatal(self):
        # Bytes that are invalid as cp1252 continuation garbage but valid UTF-8.
        script = self.tmp / "emit.py"
        script.write_text(
            "import sys\n"
            "sys.stdout.buffer.write('🌀 progress — ok…\\n'.encode('utf-8'))\n"
            "sys.stderr.buffer.write('✨ done\\n'.encode('utf-8'))\n",
            encoding="utf-8",
        )
        code, out, err = default_runner([sys.executable, str(script)])
        self.assertEqual(code, 0)
        self.assertIn("progress — ok…", out)
        self.assertIn("✨ done", err)

    def test_runner_requests_utf8_explicitly(self):
        calls = {}

        def fake_run(*args, **kwargs):
            calls.update(kwargs)

            class Result:
                returncode = 0
                stdout = ""
                stderr = ""

            return Result()

        original = subprocess.run
        subprocess.run = fake_run  # type: ignore[assignment]
        try:
            default_runner(["echo", "hi"])
        finally:
            subprocess.run = original  # type: ignore[assignment]

        self.assertEqual(calls.get("encoding"), "utf-8")
        self.assertEqual(calls.get("errors"), "replace")
        self.assertNotIn("text", calls, "text=True would use the locale codec")


class WranglerResolutionTests(unittest.TestCase):
    def test_explicit_binary_wins(self):
        self.assertEqual(find_wrangler("/custom/wrangler"), "/custom/wrangler")

    def test_windows_prefers_the_cmd_shim(self):
        """The extensionless npm shim is a shell script CreateProcess cannot run."""
        source = (Path(__file__).resolve().parents[2] / "scripts/lib/wrangler.py").read_text(
            encoding="utf-8"
        )
        self.assertIn('"wrangler.cmd"', source)
        # It must come before the extensionless name, and only on win32.
        self.assertLess(source.index('"wrangler.cmd"'), source.index('"wrangler.ps1"'))
        self.assertIn("win32", source)


class StdioTests(unittest.TestCase):
    def test_configure_stdio_never_raises(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
        from library_cli import _configure_stdio

        class Broken:
            def reconfigure(self, **kwargs):
                raise ValueError("not supported")

        original = sys.stdout
        sys.stdout = Broken()  # type: ignore[assignment]
        try:
            _configure_stdio()  # must swallow the error
        finally:
            sys.stdout = original
