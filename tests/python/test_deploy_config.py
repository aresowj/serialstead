"""Deploy inputs: binding ids come from the environment, not the repo.

Wrangler has no CLI flag for `database_id` / `bucket_name`, so the committed
`wrangler.jsonc` keeps sentinels and `scripts/deploy_config.py` substitutes the
real values from the environment before `wrangler deploy --config` runs. These
tests pin that contract, including the "refuse to deploy this" cases.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests.python.helpers import ROOT, TempWorkspace

sys.path.insert(0, str(ROOT / "scripts"))

from deploy_config import (  # noqa: E402
    BUCKET_PLACEHOLDER,
    DATABASE_PLACEHOLDER,
    ROUTE_PLACEHOLDER,
    DeployConfigError,
    access_exports,
    load_inputs,
    render,
    render_ids,
    validate,
    validate_ids,
)

SRC = ROOT / "wrangler.jsonc"
GOOD_ENV = {
    "WORKER_NAME": "serialstead-personal",
    "ACCESS_TEAM_DOMAIN": "myteam.cloudflareaccess.com",
    "ACCESS_AUD": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "DATABASE_ID": "11111111-2222-3333-4444-555555555555",
    "R2_BUCKET_NAME": "example-media-bucket",
    "DEPLOY_HOSTNAME": "books.example.org",
}


def parse_jsonc(text: str) -> dict:
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    text = re.sub(r"(?m)^\s*//.*$", "", text)
    return json.loads(text)


def run_script(args: list[str], env: dict) -> subprocess.CompletedProcess:
    merged = os.environ.copy()
    # Isolate from any developer .deploy.vars in the repo root.
    merged["DEPLOY_VARS_FILE"] = str(
        Path(tempfile.gettempdir()) / f"deploy-vars-test-{os.getpid()}-absent"
    )
    merged.update(env)
    return subprocess.run(
        [sys.executable, str(ROOT / "scripts/deploy_config.py"), *args],
        capture_output=True,
        text=True,
        env=merged,
        cwd=str(ROOT),
        timeout=60,
    )


class ValidateTests(unittest.TestCase):
    def test_accepts_a_complete_environment(self):
        values = validate(GOOD_ENV)
        self.assertEqual(values["database_id"], GOOD_ENV["DATABASE_ID"])
        self.assertEqual(values["bucket"], GOOD_ENV["R2_BUCKET_NAME"])
        self.assertEqual(values["host"], GOOD_ENV["DEPLOY_HOSTNAME"])

    def test_reports_every_missing_variable(self):
        with self.assertRaises(DeployConfigError) as ctx:
            validate({"ACCESS_TEAM_DOMAIN": "team.cloudflareaccess.com"})
        for name in ("ACCESS_AUD", "DATABASE_ID", "R2_BUCKET_NAME", "DEPLOY_HOSTNAME", "WORKER_NAME"):
            self.assertIn(name, str(ctx.exception))

    def test_aud_must_be_64_hex(self):
        for bad in ("short", "z" * 64, "a" * 63 + "!"):
            with self.assertRaises(DeployConfigError, msg=bad):
                validate(dict(GOOD_ENV, ACCESS_AUD=bad))

    def test_team_domain_must_be_a_bare_cloudflareaccess_host(self):
        cases = [
            "https://team.cloudflareaccess.com",
            "team.cloudflareaccess.com/",
            "team/x",
            "sso.example.com",
        ]
        for bad in cases:
            with self.assertRaises(DeployConfigError, msg=bad) as ctx:
                validate(dict(GOOD_ENV, ACCESS_TEAM_DOMAIN=bad))
            self.assertIn("ACCESS_TEAM_DOMAIN", str(ctx.exception))

    def test_database_id_must_be_a_uuid(self):
        for bad in ("library", "not-a-uuid", ""):
            with self.assertRaises(DeployConfigError, msg=bad):
                validate(dict(GOOD_ENV, DATABASE_ID=bad))

    def test_refuses_to_deploy_with_the_placeholder_id(self):
        with self.assertRaises(DeployConfigError) as ctx:
            validate(dict(GOOD_ENV, DATABASE_ID=DATABASE_PLACEHOLDER))
        self.assertIn("DATABASE_ID", str(ctx.exception))

    def test_bucket_must_look_like_a_bucket(self):
        for bad in ("AB", "has space", "-leading", "trailing-", "x" * 64):
            with self.assertRaises(DeployConfigError, msg=bad):
                validate(dict(GOOD_ENV, R2_BUCKET_NAME=bad))

    def test_refuses_to_deploy_with_the_placeholder_bucket(self):
        with self.assertRaises(DeployConfigError) as ctx:
            validate(dict(GOOD_ENV, R2_BUCKET_NAME=BUCKET_PLACEHOLDER))
        self.assertIn("R2_BUCKET_NAME", str(ctx.exception))

    def test_deploy_hostname_must_be_a_bare_host(self):
        self.assertEqual(
            validate(dict(GOOD_ENV, DEPLOY_HOSTNAME="books.example.org"))["host"],
            "books.example.org",
        )
        for bad in ("https://books.example.org", "books.example.org/", "http://books.example.org", "books.example.org/path"):
            with self.assertRaises(DeployConfigError, msg=bad) as ctx:
                validate(dict(GOOD_ENV, DEPLOY_HOSTNAME=bad))
            self.assertIn("DEPLOY_HOSTNAME", str(ctx.exception))

    def test_refuses_to_deploy_with_the_route_placeholder(self):
        with self.assertRaises(DeployConfigError) as ctx:
            validate(dict(GOOD_ENV, DEPLOY_HOSTNAME=ROUTE_PLACEHOLDER))
        self.assertIn("DEPLOY_HOSTNAME", str(ctx.exception))

    def test_refuses_the_route_placeholder_case_insensitively(self):
        # Hostnames are case-insensitive: LIBRARY.EXAMPLE.COM is the same
        # reserved placeholder and must not slip past the exact-match check.
        for bad in (ROUTE_PLACEHOLDER.upper(), "Library.Example.Com"):
            with self.assertRaises(DeployConfigError, msg=bad) as ctx:
                validate(dict(GOOD_ENV, DEPLOY_HOSTNAME=bad))
            self.assertIn("DEPLOY_HOSTNAME", str(ctx.exception))

    def test_worker_target_must_be_explicit(self):
        for name in ("", " ", "-bad", "bad-", "a/b", "a.b", "a" * 64):
            with self.subTest(name=name), self.assertRaisesRegex(DeployConfigError, "WORKER_NAME"):
                render(SRC, dict(GOOD_ENV, WORKER_NAME=name))
        env = GOOD_ENV.copy()
        del env["WORKER_NAME"]
        with self.assertRaisesRegex(DeployConfigError, "WORKER_NAME"):
            render(SRC, env)
        env["WORKER_NAME"] = "serialstead"
        self.assertEqual(parse_jsonc(render(SRC, env))["name"], "serialstead")

    def test_refuses_a_workers_dev_hostname(self):
        with self.assertRaises(DeployConfigError) as ctx:
            validate(dict(GOOD_ENV, DEPLOY_HOSTNAME="lib.workers.dev"))
        self.assertIn("DEPLOY_HOSTNAME", str(ctx.exception))


class RenderTests(unittest.TestCase):
    def test_substitutes_both_placeholders(self):
        data = parse_jsonc(render(SRC, GOOD_ENV))
        self.assertEqual(data["d1_databases"][0]["database_id"], GOOD_ENV["DATABASE_ID"])
        self.assertEqual(data["r2_buckets"][0]["bucket_name"], GOOD_ENV["R2_BUCKET_NAME"])
        self.assertEqual(data["routes"][0]["pattern"], GOOD_ENV["DEPLOY_HOSTNAME"])
        self.assertNotIn(DATABASE_PLACEHOLDER, json.dumps(data))
        self.assertNotIn(BUCKET_PLACEHOLDER, json.dumps(data))
        self.assertNotIn(ROUTE_PLACEHOLDER, json.dumps(data))

    def test_preserves_everything_else(self):
        data = parse_jsonc(render(SRC, GOOD_ENV))
        self.assertEqual(data["name"], GOOD_ENV["WORKER_NAME"])
        self.assertFalse(data["workers_dev"])
        self.assertFalse(data["preview_urls"])
        self.assertTrue(data["assets"]["run_worker_first"])
        self.assertEqual(data["routes"][0]["pattern"], GOOD_ENV["DEPLOY_HOSTNAME"])
        self.assertEqual(data["vars"]["DEV_BYPASS_ACCESS"], "false")
        # A CLI_TOKEN var would shadow the Cloudflare secret with "".
        self.assertNotIn("CLI_TOKEN", data["vars"])

    def test_refuses_dev_bypass(self):
        src = SRC.read_text(encoding="utf-8").replace(
            '"DEV_BYPASS_ACCESS": "false"', '"DEV_BYPASS_ACCESS": "true"'
        )
        path = ROOT / "tmp_bypass.jsonc"
        try:
            path.write_text(src, encoding="utf-8")
            with self.assertRaises(DeployConfigError) as ctx:
                render(path, GOOD_ENV)
            self.assertIn("DEV_BYPASS_ACCESS", str(ctx.exception))
        finally:
            path.unlink(missing_ok=True)

    def test_refuses_any_cli_token_in_config(self):
        # Even an empty value is refused: it deploys a plain-text binding that
        # shadows the secret, and the Worker reads "" as "token auth off".
        for value in ('""', '"leaked"'):
            src = SRC.read_text(encoding="utf-8").replace(
                '"DEV_BYPASS_ACCESS": "false"',
                f'"DEV_BYPASS_ACCESS": "false",\n    "CLI_TOKEN": {value}',
            )
            path = ROOT / "tmp_token.jsonc"
            try:
                path.write_text(src, encoding="utf-8")
                with self.assertRaises(DeployConfigError) as ctx:
                    render(path, GOOD_ENV)
                self.assertIn("wrangler secret put CLI_TOKEN", str(ctx.exception))
            finally:
                path.unlink(missing_ok=True)

    def test_refuses_a_config_without_placeholders(self):
        src = SRC.read_text(encoding="utf-8").replace(DATABASE_PLACEHOLDER, GOOD_ENV["DATABASE_ID"])
        path = ROOT / "tmp_noplaceholder.jsonc"
        try:
            path.write_text(src, encoding="utf-8")
            with self.assertRaises(DeployConfigError) as ctx:
                render(path, GOOD_ENV)
            self.assertIn("placeholders", str(ctx.exception))
        finally:
            path.unlink(missing_ok=True)

    def test_a_host_containing_the_placeholder_substring_renders(self):
        # `library.example.company` contains the placeholder text but is a
        # legitimate, different hostname. The placeholder check runs on the
        # source before substitution, so this must not be refused.
        data = parse_jsonc(render(SRC, dict(GOOD_ENV, DEPLOY_HOSTNAME="library.example.company")))
        self.assertEqual(data["routes"][0]["pattern"], "library.example.company")

    def test_refuses_a_config_repeating_a_placeholder(self):
        src = SRC.read_text(encoding="utf-8").replace(
            f'"{ROUTE_PLACEHOLDER}"', f'"{ROUTE_PLACEHOLDER}", "{ROUTE_PLACEHOLDER}"'
        )
        path = ROOT / "tmp_duproute.jsonc"
        try:
            path.write_text(src, encoding="utf-8")
            with self.assertRaises(DeployConfigError) as ctx:
                render(path, GOOD_ENV)
            self.assertIn("exactly once", str(ctx.exception))
            self.assertIn(ROUTE_PLACEHOLDER, str(ctx.exception))
        finally:
            path.unlink(missing_ok=True)

    def test_refuses_a_config_without_the_route_placeholder(self):
        src = SRC.read_text(encoding="utf-8").replace(ROUTE_PLACEHOLDER, GOOD_ENV["DEPLOY_HOSTNAME"])
        path = ROOT / "tmp_noroute.jsonc"
        try:
            path.write_text(src, encoding="utf-8")
            with self.assertRaises(DeployConfigError) as ctx:
                render(path, GOOD_ENV)
            self.assertIn("placeholders", str(ctx.exception))
            self.assertIn(ROUTE_PLACEHOLDER, str(ctx.exception))
        finally:
            path.unlink(missing_ok=True)


class RenderIdsTests(TempWorkspace):
    """The CLI needs the database id without caring about Access."""

    def test_render_ids_needs_no_access_values(self):
        text = render_ids(SRC, {"DATABASE_ID": GOOD_ENV["DATABASE_ID"],
                                "R2_BUCKET_NAME": GOOD_ENV["R2_BUCKET_NAME"]})
        data = parse_jsonc(text)
        self.assertEqual(data["d1_databases"][0]["database_id"], GOOD_ENV["DATABASE_ID"])
        self.assertEqual(data["r2_buckets"][0]["bucket_name"], GOOD_ENV["R2_BUCKET_NAME"])
        # Without DEPLOY_HOSTNAME the route placeholder survives untouched:
        # D1/R2 CLI commands ignore routes, so it is never required here.
        self.assertEqual(data["routes"][0]["pattern"], ROUTE_PLACEHOLDER)

    def test_render_ids_substitutes_the_host_when_provided(self):
        text = render_ids(SRC, GOOD_ENV)
        data = parse_jsonc(text)
        self.assertEqual(data["routes"][0]["pattern"], GOOD_ENV["DEPLOY_HOSTNAME"])

    def test_render_ids_rejects_an_invalid_host_when_provided(self):
        with self.assertRaises(DeployConfigError) as ctx:
            render_ids(SRC, dict(GOOD_ENV, DEPLOY_HOSTNAME=ROUTE_PLACEHOLDER))
        self.assertIn("DEPLOY_HOSTNAME", str(ctx.exception))

    def test_render_ids_rejects_the_placeholders(self):
        with self.assertRaises(DeployConfigError):
            validate_ids({"DATABASE_ID": DATABASE_PLACEHOLDER, "R2_BUCKET_NAME": "ok-bucket"})
        with self.assertRaises(DeployConfigError):
            validate_ids({"DATABASE_ID": GOOD_ENV["DATABASE_ID"], "R2_BUCKET_NAME": BUCKET_PLACEHOLDER})

    def test_cli_ids_only_writes_a_config(self):
        out = self.tmp / "ids.jsonc"
        proc = run_script(
            ["--ids-only", "--out", str(out)],
            {"DATABASE_ID": GOOD_ENV["DATABASE_ID"], "R2_BUCKET_NAME": GOOD_ENV["R2_BUCKET_NAME"]},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = parse_jsonc(out.read_text(encoding="utf-8"))
        self.assertEqual(data["d1_databases"][0]["database_id"], GOOD_ENV["DATABASE_ID"])


class LoadInputsTests(TempWorkspace):
    """`.deploy.vars` in a temp root: file first, non-empty environment wins."""

    def setUp(self):
        super().setUp()
        self.root = self.tmp / "project"
        self.root.mkdir()

    def write_vars(self, text: str) -> None:
        (self.root / ".deploy.vars").write_text(text, encoding="utf-8")

    def test_absent_file_is_fine(self):
        self.assertEqual(load_inputs({}, self.root), {})
        self.assertEqual(
            load_inputs({"DATABASE_ID": GOOD_ENV["DATABASE_ID"]}, self.root),
            {"DATABASE_ID": GOOD_ENV["DATABASE_ID"]},
        )

    def test_file_is_parsed(self):
        self.write_vars(
            "# a comment\n"
            "\n"
            "DATABASE_ID = " + GOOD_ENV["DATABASE_ID"] + "  \n"
            "R2_BUCKET_NAME=example-media-bucket\n"
            "DEPLOY_HOSTNAME=books.example.org\n"
        )
        self.assertEqual(
            load_inputs({}, self.root),
            {
                "DATABASE_ID": GOOD_ENV["DATABASE_ID"],
                "R2_BUCKET_NAME": "example-media-bucket",
                "DEPLOY_HOSTNAME": "books.example.org",
            },
        )

    def test_environment_beats_file_and_empty_environment_does_not(self):
        self.write_vars("DATABASE_ID=file-database-id\nR2_BUCKET_NAME=file-bucket\n")
        values = load_inputs({"DATABASE_ID": "env-database-id", "R2_BUCKET_NAME": ""}, self.root)
        self.assertEqual(values["DATABASE_ID"], "env-database-id")
        self.assertEqual(values["R2_BUCKET_NAME"], "file-bucket")

    def test_deploy_env_selects_a_named_file(self):
        (self.root / ".deploy.vars.work").write_text(
            "DATABASE_ID=" + GOOD_ENV["DATABASE_ID"] + "\n"
            "APP_NAME=Example Library\n",
            encoding="utf-8",
        )
        self.write_vars("DATABASE_ID=root-database-id\n")
        self.assertEqual(
            load_inputs({"DEPLOY_ENV": "work"}, self.root),
            {"DATABASE_ID": GOOD_ENV["DATABASE_ID"], "APP_NAME": "Example Library"},
        )

    def test_deploy_var_file_wins_over_deploy_env(self):
        (self.root / ".deploy.vars.work").write_text(
            "DATABASE_ID=env-file\n", encoding="utf-8"
        )
        custom = self.tmp / "custom.vars"
        custom.write_text("DATABASE_ID=" + GOOD_ENV["DATABASE_ID"] + "\n", encoding="utf-8")
        self.assertEqual(
            load_inputs(
                {"DEPLOY_ENV": "work", "DEPLOY_VARS_FILE": str(custom)}, self.root
            ),
            {"DATABASE_ID": GOOD_ENV["DATABASE_ID"]},
        )

    def test_deploy_env_rejects_path_characters(self):
        with self.assertRaises(DeployConfigError) as ctx:
            load_inputs({"DEPLOY_ENV": "../evil"}, self.root)
        self.assertIn("DEPLOY_ENV", str(ctx.exception))

    def test_unknown_key_errors_naming_the_allowed_keys(self):
        self.write_vars("NOT_A_DEPLOY_KEY=oops\n")
        with self.assertRaises(DeployConfigError) as ctx:
            load_inputs({}, self.root)
        message = str(ctx.exception)
        self.assertIn("NOT_A_DEPLOY_KEY", message)
        for name in ("ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "DATABASE_ID", "R2_BUCKET_NAME", "DEPLOY_HOSTNAME", "WORKER_NAME"):
            self.assertIn(name, message)

    def test_cli_token_is_refused(self):
        self.write_vars("CLI_TOKEN=secret-value\n")
        with self.assertRaises(DeployConfigError) as ctx:
            load_inputs({}, self.root)
        message = str(ctx.exception)
        self.assertIn("CLI_TOKEN", message)
        self.assertIn("wrangler secret put CLI_TOKEN", message)
        self.assertIn("shadow", message)

    def test_deploy_vars_file_override_replaces_the_root_file(self):
        self.write_vars("DATABASE_ID=root-database-id\n")
        custom = self.tmp / "custom.vars"
        custom.write_text(
            "DATABASE_ID=" + GOOD_ENV["DATABASE_ID"] + "\n", encoding="utf-8"
        )
        self.assertEqual(
            load_inputs({"DEPLOY_VARS_FILE": str(custom)}, self.root),
            {"DATABASE_ID": GOOD_ENV["DATABASE_ID"]},
        )

    def test_empty_deploy_vars_file_override_disables_the_file(self):
        self.write_vars("DATABASE_ID=" + GOOD_ENV["DATABASE_ID"] + "\n")
        self.assertEqual(load_inputs({"DEPLOY_VARS_FILE": ""}, self.root), {})

    def test_missing_deploy_vars_file_override_is_fine(self):
        self.write_vars("DATABASE_ID=" + GOOD_ENV["DATABASE_ID"] + "\n")
        missing = self.tmp / "absent.vars"
        self.assertEqual(load_inputs({"DEPLOY_VARS_FILE": str(missing)}, self.root), {})


class WranglerConfigResolutionTests(TempWorkspace):
    """A remote command must never run against the committed placeholder id."""

    def setUp(self):
        super().setUp()
        self.root = self.tmp / "project"
        self.root.mkdir()
        (self.root / "wrangler.jsonc").write_text(SRC.read_text(encoding="utf-8"), encoding="utf-8")

    def ensure(self, **kwargs):
        sys.path.insert(0, str(ROOT / "scripts"))
        from lib.wrangler import ensure_wrangler_config

        kwargs.setdefault("root", self.root)
        return ensure_wrangler_config(**kwargs)

    def test_local_commands_keep_the_committed_config(self):
        self.assertIsNone(self.ensure(remote=False, environ={}))

    def test_remote_without_ids_explains_the_7404(self):
        from lib.util import CliError

        with self.assertRaises(CliError) as ctx:
            self.ensure(remote=True, environ={})
        message = str(ctx.exception) + " " + (ctx.exception.hint or "")
        self.assertIn("7404", message)
        self.assertIn("DATABASE_ID", message)
        self.assertIn(".deploy.vars", message)

    def test_remote_renders_from_the_environment(self):
        path = self.ensure(
            remote=True,
            environ={"DATABASE_ID": GOOD_ENV["DATABASE_ID"],
                     "R2_BUCKET_NAME": GOOD_ENV["R2_BUCKET_NAME"]},
        )
        self.assertEqual(path, self.root / "wrangler.deploy.jsonc")
        data = parse_jsonc(path.read_text(encoding="utf-8"))
        self.assertEqual(data["d1_databases"][0]["database_id"], GOOD_ENV["DATABASE_ID"])

    def test_remote_satisfies_database_id_from_deploy_vars_file(self):
        (self.root / ".deploy.vars").write_text(
            "DATABASE_ID=" + GOOD_ENV["DATABASE_ID"] + "\n"
            "R2_BUCKET_NAME=" + GOOD_ENV["R2_BUCKET_NAME"] + "\n"
            "DEPLOY_HOSTNAME=" + GOOD_ENV["DEPLOY_HOSTNAME"] + "\n",
            encoding="utf-8",
        )
        path = self.ensure(remote=True, environ={})
        self.assertEqual(path, self.root / "wrangler.deploy.jsonc")
        data = parse_jsonc(path.read_text(encoding="utf-8"))
        self.assertEqual(data["d1_databases"][0]["database_id"], GOOD_ENV["DATABASE_ID"])
        self.assertEqual(data["r2_buckets"][0]["bucket_name"], GOOD_ENV["R2_BUCKET_NAME"])
        self.assertEqual(data["routes"][0]["pattern"], GOOD_ENV["DEPLOY_HOSTNAME"])

    def test_remote_reuses_an_existing_render_without_env(self):
        rendered = self.root / "wrangler.deploy.jsonc"
        rendered.write_text(render_ids(SRC, GOOD_ENV), encoding="utf-8")
        self.assertEqual(self.ensure(remote=True, environ={}), rendered)

    def test_stale_render_with_a_different_database_id_is_refused(self):
        from lib.util import CliError

        rendered = self.root / "wrangler.deploy.jsonc"
        rendered.write_text(render_ids(SRC, GOOD_ENV), encoding="utf-8")
        with self.assertRaises(CliError) as ctx:
            self.ensure(
                remote=True,
                environ={"DATABASE_ID": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"},
            )
        self.assertIn("R2_BUCKET_NAME", str(ctx.exception))

    def test_stale_render_with_a_different_bucket_is_refused(self):
        from lib.util import CliError

        rendered = self.root / "wrangler.deploy.jsonc"
        rendered.write_text(render_ids(SRC, GOOD_ENV), encoding="utf-8")
        with self.assertRaises(CliError):
            self.ensure(
                remote=True,
                environ={
                    "DATABASE_ID": GOOD_ENV["DATABASE_ID"],
                    "R2_BUCKET_NAME": "another-media-bucket",
                    "DEPLOY_HOSTNAME": ROUTE_PLACEHOLDER,  # invalid host forces render_ids to fail
                },
            )

    def test_explicit_config_wins(self):
        explicit = self.tmp / "custom.jsonc"
        explicit.write_text("{}", encoding="utf-8")
        self.assertEqual(self.ensure(explicit=str(explicit), remote=True, environ={}), explicit.resolve())

    def test_env_wrangler_config_is_respected(self):
        other = self.tmp / "other.jsonc"
        self.assertEqual(
            self.ensure(remote=True, environ={"WRANGLER_CONFIG": str(other)}),
            other,
        )


class R2BucketResolutionTests(TempWorkspace):
    def setUp(self):
        super().setUp()
        self.root = self.tmp / "project"
        self.root.mkdir()
        (self.root / "wrangler.jsonc").write_text(SRC.read_text(encoding="utf-8"), encoding="utf-8")

    def test_r2_bucket_name_env_wins(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from lib.wrangler import resolve_r2_bucket

        self.assertEqual(
            resolve_r2_bucket(environ={"R2_BUCKET_NAME": "from-env"}, root=self.root),
            "from-env",
        )

    def test_placeholder_is_never_returned(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from lib.wrangler import resolve_r2_bucket

        self.assertIsNone(resolve_r2_bucket(environ={}, root=self.root))

    def test_rendered_config_is_preferred_over_the_committed_one(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from lib.wrangler import resolve_r2_bucket

        (self.root / "wrangler.deploy.jsonc").write_text(
            render_ids(SRC, GOOD_ENV), encoding="utf-8"
        )
        self.assertEqual(
            resolve_r2_bucket(environ={}, root=self.root), GOOD_ENV["R2_BUCKET_NAME"]
        )


class CliTests(TempWorkspace):
    def test_writes_a_deployable_config(self):
        out = self.tmp / "wrangler.deploy.jsonc"
        proc = run_script(["--out", str(out)], GOOD_ENV)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = parse_jsonc(out.read_text(encoding="utf-8"))
        self.assertEqual(data["d1_databases"][0]["database_id"], GOOD_ENV["DATABASE_ID"])
        self.assertEqual(data["r2_buckets"][0]["bucket_name"], GOOD_ENV["R2_BUCKET_NAME"])
        self.assertEqual(data["routes"][0]["pattern"], GOOD_ENV["DEPLOY_HOSTNAME"])
        self.assertIn("wrote", proc.stdout)
        self.assertIn("  host:  " + GOOD_ENV["DEPLOY_HOSTNAME"], proc.stdout)

    def test_check_mode_writes_nothing(self):
        out = self.tmp / "nope.jsonc"
        proc = run_script(["--check", "--out", str(out)], GOOD_ENV)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(out.exists())
        self.assertIn("host:", proc.stdout)

    def test_missing_environment_exits_two(self):
        proc = run_script([], {"ACCESS_TEAM_DOMAIN": "", "ACCESS_AUD": "", "DATABASE_ID": "", "R2_BUCKET_NAME": "", "DEPLOY_HOSTNAME": ""})
        self.assertEqual(proc.returncode, 2)
        self.assertIn("missing environment variable", proc.stderr)

    def test_invalid_input_exits_one(self):
        proc = run_script([], dict(GOOD_ENV, DATABASE_ID="nope"))
        self.assertEqual(proc.returncode, 1)
        self.assertIn("DATABASE_ID", proc.stderr)

    def test_access_exports_formats_the_validated_access_values(self):
        self.assertEqual(
            access_exports(validate(GOOD_ENV)),
            "export ACCESS_TEAM_DOMAIN=myteam.cloudflareaccess.com\n"
            "export ACCESS_AUD=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )

    def test_access_exports_cli_prints_only_exports_to_stdout(self):
        # `npm run deploy` captures stdout and evals it, so the summary must
        # go to stderr and stdout must be exactly the two export lines; the
        # rendered config is still written.
        out = self.tmp / "wrangler.deploy.jsonc"
        proc = run_script(["--access-exports", "--out", str(out)], GOOD_ENV)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(
            proc.stdout.strip(),
            "export ACCESS_TEAM_DOMAIN=myteam.cloudflareaccess.com\n"
            "export ACCESS_AUD=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        self.assertIn("wrote", proc.stderr)
        self.assertIn("host:", proc.stderr)
        data = parse_jsonc(out.read_text(encoding="utf-8"))
        self.assertEqual(data["routes"][0]["pattern"], GOOD_ENV["DEPLOY_HOSTNAME"])

    def test_access_exports_cannot_be_combined_with_ids_only(self):
        proc = run_script(["--access-exports", "--ids-only"], GOOD_ENV)
        self.assertEqual(proc.returncode, 2)
        self.assertIn("--access-exports cannot be combined with --ids-only", proc.stderr)


class CommittedConfigTests(unittest.TestCase):
    def test_repo_holds_no_real_binding_ids(self):
        text = SRC.read_text(encoding="utf-8")
        self.assertIn(DATABASE_PLACEHOLDER, text)
        self.assertIn(BUCKET_PLACEHOLDER, text)
        # No UUID other than the deliberate all-zero placeholder.
        uuids = re.findall(
            r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
            text,
        )
        self.assertEqual(set(uuids), {DATABASE_PLACEHOLDER}, uuids)
        self.assertNotIn("example-media-bucket", text)
        self.assertNotIn("11111111-2222", text)

    def test_placeholders_are_valid_so_local_dev_works(self):
        data = parse_jsonc(SRC.read_text(encoding="utf-8"))
        # Must satisfy Wrangler's own validation, or `wrangler dev` fails.
        self.assertRegex(data["d1_databases"][0]["database_id"], r"^[0-9a-f-]{36}$")
        bucket = data["r2_buckets"][0]["bucket_name"]
        self.assertRegex(bucket, r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$")

    def test_route_placeholder_appears_exactly_once(self):
        # Substitution replaces the first occurrence, so the literal must not
        # be repeated in comments.
        self.assertEqual(SRC.read_text(encoding="utf-8").count(ROUTE_PLACEHOLDER), 1)

    def test_optional_app_vars_are_rendered_into_the_config(self):
        data = parse_jsonc(
            render(
                SRC,
                dict(
                    GOOD_ENV,
                    APP_NAME="Example Library",
                    APP_SHORT_NAME="example-lib",
                    DEV_BYPASS_ACCESS="false",
                ),
            )
        )
        self.assertEqual(data["vars"]["APP_NAME"], "Example Library")
        self.assertEqual(data["vars"]["APP_SHORT_NAME"], "example-lib")
        self.assertEqual(data["vars"]["DEV_BYPASS_ACCESS"], "false")

    def test_optional_app_vars_default_to_the_committed_values(self):
        data = parse_jsonc(render(SRC, GOOD_ENV))
        self.assertEqual(data["vars"]["APP_NAME"], "Serialstead")
        self.assertEqual(data["vars"]["APP_SHORT_NAME"], "Serialstead")

    def test_refuses_dev_bypass_from_deploy_inputs(self):
        with self.assertRaises(DeployConfigError) as ctx:
            validate(dict(GOOD_ENV, DEV_BYPASS_ACCESS="true"))
        self.assertIn("DEV_BYPASS_ACCESS", str(ctx.exception))

    def test_generated_config_is_gitignored(self):
        patterns = {
            line.strip()
            for line in (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
        }
        for name in ("wrangler.deploy.json", "wrangler.deploy.jsonc", ".deploy.vars"):
            with self.subTest(pattern=name):
                self.assertIn(name, patterns)
        self.assertIn(".deploy.vars.*", patterns)
        self.assertIn("!.deploy.vars.example", patterns)

    def test_deploy_vars_example_documents_the_required_keys(self):
        text = (ROOT / ".deploy.vars.example").read_text(encoding="utf-8")
        self.assertIn("# Copy to .deploy.vars for local deploys; the environment always wins.", text)
        for name in ("ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "DATABASE_ID", "R2_BUCKET_NAME", "DEPLOY_HOSTNAME", "WORKER_NAME"):
            with self.subTest(key=name):
                self.assertIn(name + "=", text)
        self.assertIn("Never put CLI_TOKEN here", text)
        self.assertIn("wrangler secret put CLI_TOKEN", text)
        self.assertIn("DEPLOY_VARS_FILE", text)

    def test_the_ai_binding_is_declared_by_every_config(self):
        """The AI assist reads `env.AI`.

        A deployed config without the binding does not fail loudly — every
        suggest call answers `502 ai_failed` — so the binding must be pinned in
        the committed config, and the rendered one must inherit it.
        """
        data = parse_jsonc(SRC.read_text(encoding="utf-8"))
        self.assertEqual(data["ai"]["binding"], "AI")
        self.assertEqual(parse_jsonc(render(SRC, GOOD_ENV))["ai"]["binding"], "AI")

    def test_the_follow_cron_is_declared_by_every_config(self):
        """`src/worker/follow.ts` only runs from the scheduled handler.

        A config that lost `triggers` deploys silently and simply never follows
        anything: the work pages keep showing the last check they were given,
        with nothing writing `last_follow_at` again. So the schedule is pinned
        in the committed config and must survive rendering.
        """
        data = parse_jsonc(SRC.read_text(encoding="utf-8"))
        self.assertEqual(data["triggers"]["crons"], ["0 */6 * * *"])
        rendered = parse_jsonc(render(SRC, GOOD_ENV))
        self.assertEqual(rendered["triggers"]["crons"], ["0 */6 * * *"])


class WorkflowContractTests(unittest.TestCase):
    def workflow(self, name: str) -> str:
        return (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")

    def test_deploy_renders_from_vars_and_deploys_the_rendered_config(self):
        text = self.workflow("deploy.yml")
        self.assertIn("python3 scripts/deploy_config.py", text)
        self.assertIn("DATABASE_ID: ${{ vars.DATABASE_ID }}", text)
        self.assertIn("R2_BUCKET_NAME: ${{ vars.R2_BUCKET_NAME }}", text)
        self.assertIn("--config wrangler.deploy.jsonc", text)

    def test_access_values_still_go_through_var(self):
        text = self.workflow("deploy.yml")
        self.assertIn('--var "ACCESS_TEAM_DOMAIN:${ACCESS_TEAM_DOMAIN}"', text)
        self.assertIn('--var "ACCESS_AUD:${ACCESS_AUD}"', text)

    def test_migrations_run_before_deploy(self):
        text = self.workflow("deploy.yml")
        self.assertLess(
            text.index("migrations apply"),
            text.index("npx wrangler deploy"),
            "schema must be applied before the new code is live",
        )

    def test_backup_renders_before_touching_d1(self):
        text = self.workflow("backup.yml")
        self.assertIn("python3 scripts/deploy_config.py", text)
        self.assertLess(text.index("deploy_config.py"), text.index("--mode d1-workflow"))
        downloads = text.split("Back up R2 objects referenced by D1")[1].split("--mode r2-verify")[0]
        self.assertEqual(downloads.count("--config wrangler.deploy.jsonc"), 2)

    def test_backup_retries_interrupted_rebuild_and_rejects_partial_downloads(self):
        text = self.workflow("backup.yml")
        self.assertIn("serialstead_fts_backup", text)
        self.assertIn('--file "$BACKUP_DIR/rebuild-fts.sql"', text)
        self.assertIn('[ "$status" -eq 2 ]', text)
        self.assertIn('[ ! -s "$BACKUP_DIR/d1-export.sql" ]', text)
        self.assertNotIn('${{ secrets.BACKUP_PASSPHRASE }}', text.split("Encrypt the backup")[1].split("env:")[0])

    def test_both_workflows_require_and_render_deploy_hostname(self):
        # Full render now requires DEPLOY_HOSTNAME, so both workflows must
        # hard-require it in preflight and pass it to the render step;
        # otherwise a fresh checkout fails with a missing-variable error.
        for name in ("deploy.yml", "backup.yml"):
            with self.subTest(workflow=name):
                text = self.workflow(name)
                self.assertIn('[ -z "${DEPLOY_HOSTNAME:-}" ]', text)
                self.assertIn('missing+=("var WORKER_NAME")', text)
                self.assertGreaterEqual(text.count("WORKER_NAME: ${{ vars.WORKER_NAME }}"), 2)
                self.assertIn('missing+=("var DEPLOY_HOSTNAME")', text)
                self.assertGreaterEqual(text.count("DEPLOY_HOSTNAME: ${{ vars.DEPLOY_HOSTNAME }}"), 2)
                start = text.index("Render deploy config")
                end = text.index("python3 scripts/deploy_config.py", start)
                self.assertIn("DEPLOY_HOSTNAME: ${{ vars.DEPLOY_HOSTNAME }}", text[start:end])

    def test_deploy_skips_until_the_api_token_exists(self):
        text = self.workflow("deploy.yml")
        self.assertIn("::warning::CLOUDFLARE_API_TOKEN is not set", text)
        self.assertIn("needs.preflight.outputs.ready == 'true'", text)

    def test_backup_skips_only_when_nothing_is_deployed(self):
        text = self.workflow("backup.yml")
        self.assertIn("needs.preflight.outputs.ready == 'true'", text)
        tail = text.split("::warning::CLOUDFLARE_API_TOKEN is not set", 1)[1]
        self.assertIn("BACKUP_PASSPHRASE", tail)
        self.assertIn("::error::Missing repository configuration", tail)

    def test_cli_token_is_uploaded_and_verified_as_a_secret(self):
        text = self.workflow("deploy.yml")
        self.assertIn(
            "wrangler secret put CLI_TOKEN --config wrangler.deploy.jsonc", text
        )
        self.assertIn("wrangler secret list", text)
        # A secret cannot be installed while a var of the same name is deployed
        # (API 10053), so the secret upload must come after the deploy.
        self.assertLess(
            text.index("npx wrangler deploy"),
            text.index("wrangler secret put CLI_TOKEN"),
            "CLI_TOKEN must be installed after the deploy drops any same-named var",
        )
        # The config must not carry the token as a var.
        self.assertNotRegex(
            SRC.read_text(encoding="utf-8"), r'(?m)^\s*"CLI_TOKEN"\s*:'
        )

    def test_deploy_is_gated_to_shippable_paths(self):
        """A CLI or docs commit must not redeploy the Worker."""
        text = self.workflow("deploy.yml")
        block = text[text.index("paths:"): text.index("workflow_dispatch:")]
        for needed in ("src/**", "public/**", "wrangler.jsonc", "migrations/**",
                       "package.json", "package-lock.json", "tsconfig.json"):
            self.assertIn(needed, block, needed)
        for ignored in ("scripts/", "tests/", "docs/", "README"):
            self.assertNotIn(ignored, block, ignored)

    def test_plaintext_dumps_are_never_uploaded(self):
        text = self.workflow("backup.yml")
        upload = text[text.index("actions/upload-artifact"):]
        self.assertIn("path: backup-${{ env.STAMP }}.tar.gz.enc", upload)
        self.assertNotIn("path: backups", upload)

    def test_local_deploy_script_matches_ci(self):
        scripts = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]
        deploy = scripts["deploy"]
        self.assertIn("scripts/deploy_config.py", deploy)
        self.assertIn("migrations apply library --remote --config wrangler.deploy.jsonc", deploy)
        self.assertIn("--config wrangler.deploy.jsonc", deploy)
        self.assertIn('--var "ACCESS_TEAM_DOMAIN:${ACCESS_TEAM_DOMAIN}"', deploy)
        # File-only Access values (.deploy.vars, no shell exports) must reach
        # Wrangler: the merged values are captured from deploy_config.py and
        # eval'd into the shell before the --var expansions run. Keeping the
        # capture as a standalone assignment in the && chain means a render
        # failure stops the deploy instead of being masked by eval.
        self.assertIn(
            "ACCESS_EXPORTS=$(python3 scripts/deploy_config.py --access-exports)", deploy
        )
        self.assertIn('eval "$ACCESS_EXPORTS"', deploy)
        self.assertLess(deploy.index("--access-exports"), deploy.index("--var"))

    def test_d1_export_script_can_use_the_rendered_config(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from lib.export import d1_export_workflow

        script = d1_export_workflow(
            "library", Path("/tmp/x.sql"), remote=True, wrangler_bin="wrangler",
            config="wrangler.deploy.jsonc",
        )
        self.assertIn('CONFIG=(--config wrangler.deploy.jsonc)', script)
        self.assertIn('"${CONFIG[@]}"', script)
        # Without a config the array is empty, so the flags vanish cleanly.
        plain = d1_export_workflow("library", Path("/tmp/x.sql"), remote=False, wrangler_bin="wrangler")
        self.assertIn("CONFIG=()", plain)


class PlaceholderIsNotABucketTests(TempWorkspace):
    def test_cli_does_not_hand_out_the_placeholder_bucket(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from lib.wrangler import resolve_r2_bucket

        root = self.tmp / "project"
        root.mkdir()
        (root / "wrangler.jsonc").write_text(SRC.read_text(encoding="utf-8"), encoding="utf-8")
        self.assertIsNone(
            resolve_r2_bucket("MEDIA_BUCKET", root=root, environ={}),
            "the committed placeholder must never be treated as a real bucket",
        )
