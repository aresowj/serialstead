"""The editable crawl plan: `crawl --url … --plan …` → edit → `crawl --plan … --stage-dir …`.

Covers the three new command shapes (write plan / fetch from plan / --single)
and the plan file's round trip through ``lib.crawlplan``. Everything that needs
a page runs through the offline ``FakeNetwork`` transport (imported from
test_crawl), with ``library_cli._crawl_fetcher`` pointed at it so the real
``cmd_crawl`` code path executes without a socket. Pure argument errors run as
subprocesses via ``run_cli`` — they fail before any request exists.
"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from tests.python.helpers import run_cli  # noqa: F401  (puts `scripts/` on sys.path)
from tests.python.test_crawl import (
    FakeNetwork,
    FakeResponse,
    fetcher_for,
    prose_page,
    stub_page,
    toc_page,
)

import library_cli
from lib.crawl import ChapterTarget, Discovery
from lib.crawlplan import discovery_from_plan, load_crawl_plan, render_plan
from lib.util import CliError

BOOK = "https://host.test/book/77"


def chapter_url(i: int) -> str:
    return f"{BOOK}/{i}"


def generic_routes(links: int = 3) -> dict:
    """A TOC page plus one real-looking body per chapter link."""
    routes = {BOOK: FakeResponse(BOOK, toc_page(links=links))}
    for i in range(1, links + 1):
        url = chapter_url(i)
        # paragraphs=6: comfortably over half the declared counts, so a written
        # file proves the fetch path ran, not that a guard misfired.
        routes[url] = FakeResponse(url, prose_page(number=i, paragraphs=6))
    return routes


# ---- text-level plan edits (what a human would do in an editor) ---------------
def _row_line(lines: list[str], url: str) -> int:
    for i, ln in enumerate(lines):
        if url in ln and ln.lstrip().startswith("url:"):
            return i
    raise AssertionError(f"url {url} not in the plan:\n{''.join(lines)}")


def flip_enabled(text: str, url: str, value: str = "false") -> str:
    lines = text.splitlines(keepends=True)
    i = _row_line(lines, url)
    for j in range(i + 1, len(lines)):
        stripped = lines[j].lstrip()
        if stripped.startswith("enabled:"):
            indent = lines[j][: len(lines[j]) - len(stripped)]
            lines[j] = f"{indent}enabled: {value}\n"
            return "".join(lines)
    raise AssertionError(f"no enabled row after {url}")


def drop_row(text: str, url: str) -> str:
    lines = text.splitlines(keepends=True)
    i = _row_line(lines, url)
    start = i
    while start > 0 and not lines[start].lstrip().startswith("- "):
        start -= 1
    item_indent = len(lines[start]) - len(lines[start].lstrip(" "))
    end = i + 1
    while end < len(lines):
        ln = lines[end]
        if not ln.strip() or len(ln) - len(ln.lstrip(" ")) <= item_indent:
            break
        end += 1
    return "".join(lines[:start] + lines[end:])


def add_field(text: str, url: str, key: str, value: str) -> str:
    lines = text.splitlines(keepends=True)
    i = _row_line(lines, url)
    for j in range(i + 1, len(lines)):
        stripped = lines[j].lstrip()
        if stripped.startswith("locked:"):
            indent = lines[j][: len(lines[j]) - len(stripped)]
            lines.insert(j + 1, f"{indent}{key}: {value}\n")
            return "".join(lines)
    raise AssertionError(f"no locked row end after {url}")


class Harness(unittest.TestCase):
    """Runs cmd_crawl in-process against an injected FakeNetwork."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="crawl-plan-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.stage = self.tmp / "stage"
        self.plan = self.tmp / "crawl-plan.yaml"
        self._saved_fetcher = library_cli._crawl_fetcher
        self.addCleanup(setattr, library_cli, "_crawl_fetcher", self._saved_fetcher)

    def crawl(self, net: FakeNetwork, *argv: str):
        library_cli._crawl_fetcher = lambda args: fetcher_for(net)
        args = library_cli.build_parser().parse_args(["crawl", *argv])
        out = library_cli.Out(json_mode=getattr(args, "json", False), quiet=False)
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = library_cli.cmd_crawl(args, out)
        return code, stdout.getvalue(), stderr.getvalue()

    def staged_files(self, slug: str) -> list[str]:
        return sorted(p.name for p in (self.stage / slug).glob("*.md"))


class PlanRoundTripTests(unittest.TestCase):
    """render_plan → file → load_crawl_plan keeps every row the human needs."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="plan-rt-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    def write(self, text: str) -> Path:
        path = self.tmp / "plan.yaml"
        path.write_text(text, encoding="utf-8")
        return path

    def discovery(self) -> Discovery:
        return Discovery(
            source="generic",
            work_url=BOOK,
            title="降服干妈的故事",
            author="剑非道",
            summary=None,
            kind="novel",
            status="ongoing",
            tags=["调教", "恋足"],
            expected_chapters=3,
            targets=[
                ChapterTarget(url="https://host.test/book/77/1", title="第1话 标题1", number=1, word_count=3000),
                ChapterTarget(url="https://host.test/book/77/3", title="第3话 标题3", number=3, word_count=3000),
            ],
            blocked=[
                ChapterTarget(
                    url="https://host.test/book/77/2", title="第2话 标题2", number=2, free=False,
                    blocked_reason="locked (price 50)", word_count=3000,
                )
            ],
            warnings=["none of the first chapter titles appear on the book page"],
        )

    def test_plan_carries_metadata_and_interleaved_rows(self):
        text = render_plan(BOOK, self.discovery(), slug="the-work")
        doc = load_crawl_plan(self.write(text))
        self.assertEqual(doc.url, BOOK)
        self.assertEqual(doc.source, "generic")
        self.assertEqual(doc.slug, "the-work")
        self.assertEqual(doc.title, "降服干妈的故事")
        self.assertEqual(doc.author, "剑非道")
        self.assertIsNone(doc.summary)
        self.assertEqual(doc.kind, "novel")
        self.assertEqual(doc.status, "ongoing")
        self.assertEqual(doc.tags, ["调教", "恋足"])
        self.assertEqual(doc.expected_chapters, 3)
        self.assertEqual(len(doc.chapters), 3)
        self.assertEqual([c.n for c in doc.chapters], [1, 2, 3], "locked rows sort between the free ones")
        locked = doc.chapters[1]
        self.assertTrue(locked.locked)
        self.assertFalse(locked.enabled, "locked rows default to disabled")
        self.assertEqual(locked.blocked_reason, "locked (price 50)")
        self.assertEqual(locked.word_count, 3000)
        self.assertTrue(doc.chapters[0].enabled)
        self.assertFalse(doc.chapters[0].locked)
        self.assertIsNone(doc.chapters[0].blocked_reason)

    def test_null_fields_are_omitted_from_the_file(self):
        found = self.discovery()
        found.author = None
        found.summary = None
        found.status = None
        found.expected_chapters = None
        text = render_plan(BOOK, found)
        for line in ("author:", "summary:", "status:", "expected_chapters:"):
            self.assertNotIn(f"\n{line}", "\n" + text)
        self.assertIn("warnings:", text)
        doc = load_crawl_plan(self.write(text))
        self.assertIsNone(doc.author)
        self.assertIsNone(doc.expected_chapters)

    def test_human_edits_survive_the_round_trip(self):
        text = render_plan(BOOK, self.discovery(), slug="the-work")
        # Drop the locked row, disable chapter 3, retitle chapter 1.
        text = drop_row(text, "/book/77/2")
        text = flip_enabled(text, "/book/77/3")
        text = text.replace("title: 第1话 标题1", "title: 第1话 我改过的标题")
        doc = load_crawl_plan(self.write(text))
        self.assertEqual([c.n for c in doc.chapters], [1, 3])
        self.assertEqual(doc.chapters[0].title, "第1话 我改过的标题")
        self.assertFalse(doc.chapters[1].enabled)
        found = discovery_from_plan(doc)
        self.assertEqual([t.number for t in found.targets], [1], "the disabled row is skipped entirely")
        self.assertEqual(found.targets[0].title, "第1话 我改过的标题")
        self.assertEqual(found.blocked, [], "the deleted locked row is gone")

    def test_discovery_from_plan_honours_include_locked(self):
        doc = load_crawl_plan(self.write(render_plan(BOOK, self.discovery())))
        held = discovery_from_plan(doc, include_locked=False)
        self.assertEqual([t.number for t in held.targets], [1, 3])
        self.assertEqual([t.blocked_reason for t in held.blocked], ["locked (price 50)"])
        bought = discovery_from_plan(doc, include_locked=True)
        self.assertEqual([t.number for t in bought.targets], [1, 2, 3])
        self.assertEqual(bought.blocked, [])
        locked = [t for t in bought.targets if t.number == 2][0]
        self.assertFalse(locked.free, "an opted-in locked row stays marked")
        self.assertEqual(locked.blocked_reason, "locked (price 50)")

    def test_plan_validation_errors(self):
        cases = [
            ("plan_version: 99\nurl: https://x.test\nchapters:\n  - url: https://x.test/1\n",
             "newer than this CLI supports"),
            ("url: https://x.test\nchapters: []\n", "`chapters` must be a non-empty list"),
            ("url: https://x.test\n", "must be a non-empty list"),
            ("chapters:\n  - url: https://x.test/1\n", "plan has no `url`"),
            ("url: https://x.test\nchapters:\n  - n: 1\n    title: 无链接\n", "missing `url`"),
            ("url: https://x.test\nchapters:\n  - 第1章\n", "must be a mapping"),
            ("\turl: https://x.test\n", "tabs are not allowed"),
        ]
        for text, needle in cases:
            with self.subTest(needle=needle):
                with self.assertRaises(CliError) as ctx:
                    load_crawl_plan(self.write(text))
                self.assertIn(needle, str(ctx.exception))

    def test_all_disabled_plan_is_refused_before_any_request(self):
        found = self.discovery()
        found.blocked = []  # the all-disabled error is about the fetch list, not locked rows
        text = render_plan(BOOK, found).replace("enabled: true", "enabled: false")
        doc = load_crawl_plan(self.write(text))
        with self.assertRaises(CliError) as ctx:
            discovery_from_plan(doc)
        self.assertIn("every chapter in the plan is disabled", str(ctx.exception))


class WritePlanCliTests(Harness):
    def test_write_fetches_only_discovery_pages(self):
        net = FakeNetwork(generic_routes(links=3))
        code, stdout, stderr = self.crawl(net, "--url", BOOK, "--plan", str(self.plan))
        self.assertEqual(code, 0, stdout + stderr)
        self.assertTrue(self.plan.exists())
        self.assertEqual(net.count(f"{BOOK}/"), 0, "plan mode must not fetch any chapter body")
        self.assertEqual(net.count(BOOK), 1, "discovery ran once against the TOC page")
        self.assertIn("3 to fetch", stdout)
        self.assertIn(f"crawl --plan {self.plan} --stage-dir", stdout)
        doc = load_crawl_plan(self.plan)
        self.assertEqual([c.url for c in doc.chapters], [chapter_url(i) for i in (1, 2, 3)])
        self.assertTrue(all(c.enabled and not c.locked for c in doc.chapters))

    def test_write_does_not_need_stage_dir_and_json_payload(self):
        net = FakeNetwork(generic_routes(links=3))
        code, stdout, stderr = self.crawl(net, "--url", BOOK, "--plan", str(self.plan), "--json")
        self.assertEqual(code, 0, stdout + stderr)
        payload = json.loads(stdout)
        self.assertEqual(payload["plan"], str(self.plan))
        self.assertEqual(payload["chapters"], 3)
        self.assertEqual(payload["locked"], 0)
        self.assertEqual(payload["source"], "generic")

    def test_existing_plan_is_not_overwritten(self):
        net = FakeNetwork(generic_routes(links=3))
        self.crawl(net, "--url", BOOK, "--plan", str(self.plan))
        self.plan.write_text("# my edits\n", encoding="utf-8")
        code, _, stderr = self.crawl(net, "--url", BOOK, "--plan", str(self.plan), "--stage-dir", str(self.stage))
        self.assertEqual(code, 1)
        self.assertIn("plan already exists", stderr)
        self.assertIn("drop --url", stderr)
        self.assertEqual(self.plan.read_text(encoding="utf-8"), "# my edits\n", "the refusal must not touch the file")
        self.assertEqual(net.count(f"{BOOK}/"), 0, "--url with a fetch-mode plan never reaches the bodies")
        self.assertFalse(self.stage.exists(), "the refusal must not stage anything")

    def test_force_plan_regenerates(self):
        net = FakeNetwork(generic_routes(links=3))
        self.crawl(net, "--url", BOOK, "--plan", str(self.plan))
        self.plan.write_text("# my edits\n", encoding="utf-8")
        code, _, stderr = self.crawl(net, "--url", BOOK, "--plan", str(self.plan), "--force-plan")
        self.assertEqual(code, 0, stderr)
        self.assertIn("chapters:", self.plan.read_text(encoding="utf-8"))

class FetchFromPlanCliTests(Harness):
    def setUp(self):
        super().setUp()
        net = FakeNetwork(generic_routes(links=3))
        code, _, stderr = self.crawl(net, "--url", BOOK, "--plan", str(self.plan))
        self.assertEqual(code, 0, stderr)

    def test_disabled_chapters_are_never_fetched(self):
        self.plan.write_text(flip_enabled(self.plan.read_text(encoding="utf-8"), chapter_url(2)), encoding="utf-8")
        net = FakeNetwork(generic_routes(links=3))
        code, stdout, stderr = self.crawl(net, "--plan", str(self.plan), "--stage-dir", str(self.stage),
                                          "--slug", "planned", "--quiet")
        self.assertEqual(code, 0, stdout + stderr)
        self.assertEqual(net.count(chapter_url(2)), 0, "a disabled row must not cost a request")
        self.assertEqual(self.staged_files("planned"), ["001-第1章_起风了.md", "003-第3章_起风了.md"])
        meta = (self.stage / "planned" / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("某本书", meta)

    def test_plan_metadata_reaches_work_yaml_and_sidecar(self):
        text = self.plan.read_text(encoding="utf-8")
        text = text.replace("kind: novel", "kind: article")
        text = text.replace("title: 某本书", "title: 改写过的书名")
        self.plan.write_text(text, encoding="utf-8")
        net = FakeNetwork(generic_routes(links=3))
        code, _, stderr = self.crawl(net, "--plan", str(self.plan), "--stage-dir", str(self.stage),
                                    "--slug", "planned", "--quiet")
        self.assertEqual(code, 0, stderr)
        meta = (self.stage / "planned" / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("title: 改写过的书名", meta)
        self.assertIn("kind: article", meta)
        sidecar = json.loads((self.stage / "planned" / ".source.json").read_text(encoding="utf-8"))
        self.assertEqual(sidecar["origin_url"], BOOK, "the plan owns the URL, recorded as the crawl origin")
        self.assertEqual(sidecar["work_url"], BOOK)

    def test_max_chapters_guard_still_runs(self):
        net = FakeNetwork(generic_routes(links=3))
        code, _, stderr = self.crawl(net, "--plan", str(self.plan), "--stage-dir", str(self.stage),
                                     "--quiet", "--max-chapters", "2")
        self.assertEqual(code, 1)
        self.assertIn("exceeds --max-chapters 2", stderr)
        self.assertEqual(net.calls, [], "the cap fires before the first request")

    def test_declared_word_count_guard_still_runs(self):
        # chapter 2 arrives as a paywall stub while the plan keeps a declared
        # 3000 words — crawl_found's gross-shortfall check must reject it.
        routes = generic_routes(links=3)
        routes[chapter_url(2)] = FakeResponse(chapter_url(2), stub_page(number=2))
        text = add_field(self.plan.read_text(encoding="utf-8"), chapter_url(2), "word_count", "3000")
        self.plan.write_text(text, encoding="utf-8")
        code, stdout, stderr = self.crawl(FakeNetwork(routes), "--plan", str(self.plan),
                                          "--stage-dir", str(self.stage), "--slug", "planned", "--quiet")
        self.assertEqual(code, 2, "a rejected stub keeps the exit code non-zero")
        self.assertIn("paywall stub", stdout)
        self.assertEqual(self.staged_files("planned"), ["001-第1章_起风了.md", "003-第3章_起风了.md"])

    def test_second_run_reuses_staged_chapters(self):
        net = FakeNetwork(generic_routes(links=3))
        self.crawl(net, "--plan", str(self.plan), "--stage-dir", str(self.stage), "--slug", "planned", "--quiet")
        before = len(net.calls)
        code, stdout, stderr = self.crawl(net, "--plan", str(self.plan), "--stage-dir", str(self.stage),
                                          "--slug", "planned", "--quiet")
        self.assertEqual(code, 0, stdout + stderr)
        self.assertEqual(len(net.calls), before, "resume must not re-download a staged work")
        self.assertIn("reused from a previous crawl: 3", stdout)

    def test_broken_plan_is_refused(self):
        self.plan.write_text(f"url: {BOOK}\nchapters: []\n", encoding="utf-8")
        net = FakeNetwork(generic_routes(links=3))
        code, _, stderr = self.crawl(net, "--plan", str(self.plan), "--stage-dir", str(self.stage))
        self.assertEqual(code, 1)
        self.assertIn("`chapters` must be a non-empty list", stderr)
        self.assertEqual(net.count(f"{BOOK}/"), 0, "a broken plan must not start fetching")


class SingleArticleCliTests(Harness):
    def test_single_stages_one_article(self):
        page = "https://host.test/articles/9"
        routes = {page: FakeResponse(page, prose_page(number=1, paragraphs=6))}
        code, stdout, stderr = self.crawl(FakeNetwork(routes), "--url", page, "--single",
                                          "--stage-dir", str(self.stage), "--slug", "one-article", "--quiet")
        self.assertEqual(code, 0, stdout + stderr)
        files = self.staged_files("one-article")
        self.assertEqual(len(files), 1)
        self.assertTrue(files[0].startswith("001-"))
        meta = (self.stage / "one-article" / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("kind: article", meta)
        self.assertIn("status: completed", meta)
        self.assertIn("via the single adapter", stdout)

    def test_single_without_stage_dir_is_refused_before_any_request(self):
        net = FakeNetwork({})
        code, _, stderr = self.crawl(net, "--url", "https://host.test/a", "--single")
        self.assertEqual(code, 1)
        self.assertIn("--single needs --stage-dir", stderr)
        self.assertEqual(net.calls, [])

    def test_single_with_dry_run_is_refused(self):
        net = FakeNetwork({})
        code, _, stderr = self.crawl(net, "--url", "https://host.test/a", "--single", "--dry-run")
        self.assertEqual(code, 1)
        self.assertIn("nothing to preview", stderr)
        self.assertEqual(net.calls, [])


class CliSurfaceTests(unittest.TestCase):
    """The subprocess-level argument errors and the advertised help."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="crawl-cli-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    def test_help_lists_the_plan_flags(self):
        proc = run_cli(["crawl", "--help"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for flag in ("--plan", "--force-plan", "--single"):
            self.assertIn(flag, proc.stdout)
        self.assertIn("editable discovery plan", proc.stdout)
        top = run_cli(["--help"])
        self.assertIn("crawl --plan ./crawl-plan.yaml --stage-dir ./stage", top.stdout)

    def test_plan_without_stage_dir_or_url_names_both_shapes(self):
        proc = run_cli(["crawl", "--plan", str(self.tmp / "missing.yaml")])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("--plan without --url needs --stage-dir", proc.stderr)
        self.assertIn("crawl --url URL --plan PATH", proc.stderr)

    def test_dry_run_and_plan_are_mutually_exclusive(self):
        proc = run_cli(["crawl", "--url", "https://127.0.0.1:1/book/1", "--plan", str(self.tmp / "p.yaml"), "--dry-run"])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("mutually exclusive", proc.stderr)

    def test_single_rejects_plan_adapter_and_link_pattern(self):
        for extra in (["--plan", str(self.tmp / "p.yaml")], ["--adapter", "generic"], ["--link-pattern", "x"]):
            proc = run_cli(["crawl", "--url", "https://127.0.0.1:1/a", "--single", *extra,
                            "--stage-dir", str(self.tmp / "stage")])
            self.assertNotEqual(proc.returncode, 0, extra)
            self.assertIn("--single cannot be combined with", proc.stderr)
            self.assertIn(extra[0], proc.stderr)

    def test_missing_plan_file_is_reported(self):
        proc = run_cli(["crawl", "--plan", str(self.tmp / "missing.yaml"), "--stage-dir", str(self.tmp / "stage")])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("plan not found", proc.stderr)

    def test_neither_url_nor_plan_is_an_error(self):
        proc = run_cli(["crawl"])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("either --url or --plan is required", proc.stderr)


if __name__ == "__main__":
    unittest.main()
