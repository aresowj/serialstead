"""Crawler parity: this implementation is the oracle for the Worker's port.

``tests/fixtures/crawl-cases.json`` is the contract — every expected value in it
was produced by the Python functions below, and ``tests/worker/crawl.test.js``
replays the same file through ``src/worker/crawl.ts`` and
``src/worker/htmltext.ts``. Changing discovery or body extraction here without
regenerating the fixtures therefore fails the Worker suite, and changing the
port fails this one.

Discovery runs against an injected stub fetcher, exactly like the Worker tests:
neither suite touches the network.
"""

from __future__ import annotations

import json
import re
import unittest

from tests.python.helpers import ROOT  # noqa: F401  (puts `scripts/` on sys.path)

from lib.crawl import (
    adapter_name_for,
    chapter_body,
    discover,
    _looks_js_rendered,
)
from lib.text import html_to_markdown
from lib.util import CliError

CASES = json.loads(
    (ROOT / "tests" / "fixtures" / "crawl-cases.json").read_text(encoding="utf-8")
)

# The Worker's interfaces are camelCase; the dataclasses are snake_case.
EXTRAS_KEYS = {
    "book_id": "bookId",
    "total_words": "totalWords",
    "content_rating": "contentRating",
    "index_url": "indexUrl",
    "path_prefix": "pathPrefix",
}


class StubFetcher:
    """Serves the fixture's URL table and records what discovery asked for."""

    def __init__(self, pages: dict):
        self.pages = pages
        self.calls: list[str] = []

    def get(self, url: str, *, headers: dict | None = None):
        self.calls.append(url)
        entry = self.pages[url]
        return type("Fetched", (), {"url": entry["url"], "text": entry["text"]})()


def anchor_titles(html: str) -> list[str]:
    """The titles of a fixture page's anchors, in the order the page printed them."""
    pairs = re.findall(r"<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", html, re.S | re.I)
    return [text for _, text in pairs]


def target_dict(target) -> dict:
    return {
        "url": target.url,
        "title": target.title,
        "number": target.number,
        "free": target.free,
        "blockedReason": target.blocked_reason,
        "wordCount": target.word_count,
    }


def discovery_dict(found) -> dict:
    return {
        "source": found.source,
        "workUrl": found.work_url,
        "title": found.title,
        "author": found.author,
        "summary": found.summary,
        "status": found.status,
        "tags": found.tags,
        "expectedChapters": found.expected_chapters,
        "targets": [target_dict(target) for target in found.targets],
        "blocked": [target_dict(target) for target in found.blocked],
        "warnings": found.warnings,
        "extras": {EXTRAS_KEYS.get(key, key): value for key, value in found.extras.items()},
    }


def assert_message(test: unittest.TestCase, actual: str, pinned: str, name: str) -> None:
    """Two pinned messages carry the parser's own wording; compare the prefix."""
    if "was not JSON: " in pinned or "link-pattern regex: " in pinned:
        prefix = pinned[: pinned.index(": ") + 2]
        test.assertTrue(
            actual.startswith(prefix),
            f"{name}: expected {actual!r} to start with {prefix!r}",
        )
    else:
        test.assertEqual(actual, pinned, name)


class DiscoveryFixtureTests(unittest.TestCase):
    def test_cases(self):
        self.assertGreaterEqual(len(CASES["discovery"]), 12, "the fixture file lost its discovery cases")
        for case in CASES["discovery"]:
            with self.subTest(case["name"]):
                fetcher = StubFetcher(case["pages"])
                options = case.get("options") or {}
                try:
                    found = discover(
                        fetcher,
                        case["url"],
                        adapter=options.get("adapter"),
                        link_pattern=options.get("linkPattern"),
                        max_tags=options.get("maxTags", 10),
                    )
                except CliError as exc:
                    expected = case["expected"].get("error")
                    self.assertIsNotNone(expected, f"{case['name']}: unexpected failure {exc}")
                    assert_message(self, str(exc), expected["message"], case["name"])
                    self.assertEqual(exc.hint or "", expected["hint"], case["name"])
                else:
                    self.assertNotIn("error", case["expected"], case["name"])
                    expected = dict(case["expected"])
                    calls = expected.pop("calls")
                    self.assertEqual(discovery_dict(found), expected, case["name"])
                    self.assertEqual(fetcher.calls, calls, f"{case['name']}: requests made")

    def test_the_announced_total_travels_with_the_found_list(self):
        """The invariant the port must keep: totals are surfaced, never assumed."""
        case = next(c for c in CASES["discovery"] if "共261章" in c["name"])
        found = discover(StubFetcher(case["pages"]), case["url"])
        self.assertEqual(found.expected_chapters, 261, "the page announced 261")
        self.assertEqual(len(found.targets), 10, "the page rendered only ten links")
        self.assertEqual(found.blocked, [])

    def test_blocked_rows_never_appear_in_targets(self):
        for case in CASES["discovery"]:
            fetcher = StubFetcher(case["pages"])
            try:
                found = discover(fetcher, case["url"])
            except CliError:
                continue
            queued = {target.url for target in found.targets}
            self.assertFalse(queued & {target.url for target in found.blocked}, case["name"])
            for target in found.blocked:
                self.assertTrue(target.blocked_reason, target.url)
                self.assertNotIn(target.url, fetcher.calls, "a blocked chapter was fetched")

    def test_generic_mode_warns_when_the_page_offers_more_rows(self):
        case = next(c for c in CASES["discovery"] if "expand control" in c["name"])
        found = discover(StubFetcher(case["pages"]), case["url"])
        self.assertIsNone(found.expected_chapters, "that page prints no chapter count")
        self.assertTrue(any("may be truncated" in w for w in found.warnings), found.warnings)

    def test_a_newest_first_list_is_reversed_and_says_so(self):
        """The port must reverse the list *and* warn, never silently reorder."""
        case = next(c for c in CASES["discovery"] if "newest-first list is reversed" in c["name"])
        page_order = anchor_titles(case["pages"][case["url"]]["text"])
        found = discover(StubFetcher(case["pages"]), case["url"])
        self.assertEqual([target.title for target in found.targets], page_order[::-1])
        self.assertEqual([target.number for target in found.targets], list(range(1, len(page_order) + 1)))
        self.assertTrue(any("newest-first" in w for w in found.warnings), found.warnings)
        for other in ("oldest-first", "unnumbered list"):
            kept = next(c for c in CASES["discovery"] if other in c["name"])
            self.assertEqual(
                [t.title for t in discover(StubFetcher(kept["pages"]), kept["url"]).targets],
                anchor_titles(kept["pages"][kept["url"]]["text"]),
                f"{other}: document order is the reading order",
            )

    def test_generic_pages_surface_their_announced_total(self):
        case = next(c for c in CASES["discovery"] if "共261章" in c["name"])
        found = discover(StubFetcher(case["pages"]), case["url"])
        self.assertEqual(found.expected_chapters, 261)
        self.assertEqual(len(found.targets), 10, "the page rendered a tenth of what it announced")
        for name, total in (("English page announces", 87), ("latest-chapter banner", 98)):
            entry = next(c for c in CASES["discovery"] if name in c["name"])
            self.assertEqual(discover(StubFetcher(entry["pages"]), entry["url"]).expected_chapters, total)


class AdapterSelectionTests(unittest.TestCase):
    def test_host_suffix(self):
        for case in CASES["adapters"]:
            with self.subTest(case["url"]):
                self.assertEqual(adapter_name_for(case["url"]), case["expected"])


class BodyFixtureTests(unittest.TestCase):
    def test_cases(self):
        self.assertGreaterEqual(len(CASES["body"]), 5, "the fixture file lost its body cases")
        for case in CASES["body"]:
            with self.subTest(case["name"]):
                html = case["html"]
                expected = case["expected"]
                self.assertEqual(html_to_markdown(html), expected["markdown"], "html_to_markdown")
                text, dropped = chapter_body(html)
                self.assertEqual(text, expected["text"], "chapter_body text")
                self.assertEqual(dropped, expected["dropped"], "dropped lines")
                self.assertEqual(_looks_js_rendered(html), expected["jsRendered"], "looks_js_rendered")


if __name__ == "__main__":
    unittest.main()
