"""Workflow contract for DEPLOY_HOSTNAME (text assertions only).

The deploy hostname is the fifth deploy input: both workflows must pass it to
the render step and hard-require it in preflight, and `deploy.yml` must derive
its public URL from it instead of a hardcoded placeholder. These tests only
read the workflow YAML as text; they never execute `scripts/deploy_config.py`.
"""

from __future__ import annotations

import unittest

from tests.python.helpers import ROOT

DEPLOY_EXPR = "${{ vars.DEPLOY_URL || format('https://{0}', vars.DEPLOY_HOSTNAME) }}"
HOSTNAME_ENV = "DEPLOY_HOSTNAME: ${{ vars.DEPLOY_HOSTNAME }}"


class DeployHostnameWorkflowTests(unittest.TestCase):
    def workflow(self, name: str) -> str:
        return (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")

    def test_both_workflows_pass_deploy_hostname_to_render_step(self):
        for name in ("deploy.yml", "backup.yml"):
            with self.subTest(workflow=name):
                text = self.workflow(name)
                self.assertIn(HOSTNAME_ENV, text)
                start = text.index("Render deploy config")
                end = text.index("python3 scripts/deploy_config.py", start)
                self.assertIn(HOSTNAME_ENV, text[start:end])

    def test_both_preflights_require_deploy_hostname(self):
        for name in ("deploy.yml", "backup.yml"):
            with self.subTest(workflow=name):
                text = self.workflow(name)
                self.assertIn('[ -z "${DEPLOY_HOSTNAME:-}" ]', text)
                self.assertIn('missing+=("var DEPLOY_HOSTNAME")', text)
                # At least preflight + render step pass the variable in.
                self.assertGreaterEqual(text.count(HOSTNAME_ENV), 2)

    def test_deploy_url_is_derived_from_deploy_hostname(self):
        text = self.workflow("deploy.yml")
        self.assertIn("format('https://{0}', vars.DEPLOY_HOSTNAME)", text)
        # Both the top-level DEPLOY_URL env and environment.url use it.
        self.assertIn(f"DEPLOY_URL: {DEPLOY_EXPR}", text)
        self.assertIn(f"url: {DEPLOY_EXPR}", text)
        self.assertEqual(text.count(DEPLOY_EXPR), 2)

    def test_no_hardcoded_placeholder_url_remains_in_workflows(self):
        for name in ("deploy.yml", "backup.yml"):
            with self.subTest(workflow=name):
                self.assertNotIn("https://library.example.com", self.workflow(name))

    def test_deployment_summary_reports_the_host(self):
        text = self.workflow("deploy.yml")
        self.assertIn("- Host: \\`${{ vars.DEPLOY_HOSTNAME }}\\`", text)

    def test_render_still_precedes_migrations_and_d1_export(self):
        deploy = self.workflow("deploy.yml")
        self.assertLess(
            deploy.index("python3 scripts/deploy_config.py"),
            deploy.index("migrations apply"),
        )
        backup = self.workflow("backup.yml")
        self.assertLess(
            backup.index("python3 scripts/deploy_config.py"),
            backup.index("--mode d1-workflow"),
        )
