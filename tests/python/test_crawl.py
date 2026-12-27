"""URL crawling into the canonical tree: discovery, guards, staging, resume.

Everything runs against an injected opener — the suite never touches the network.
Fixtures are synthetic stand-ins for the two shapes found in the wild: a Next.js
book page whose real chapter list lives behind a JSON index, and a forum thread
whose body text never appears in the HTML at all.
"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from tests.python.helpers import ROOT, run_cli  # noqa: F401  (puts `scripts/` on sys.path)

from lib.crawl import (
    ChapterTarget,
    CrawlOptions,
    Discovery,
    Fetcher,
    chapter_body,
    crawl,
    crawl_found,
    crawl_single,
    discover,
    preview,
)
from lib.layout import parse_chapter_filename, scan_work_dir
from lib.util import CliError, count_words, sha256_file, write_text_atomic


# ---- fake transport -----------------------------------------------------------
class FakeResponse:
    """A response template. FakeNetwork hands out a fresh copy per request."""

    def __init__(self, url: str, body: str, content_type: str = "text/html; charset=utf-8", status: int = 200):
        self.url = url
        self.status = status
        self.content_type = content_type
        self.body = body.encode("utf-8") if isinstance(body, str) else body
        self._buf = io.BytesIO(self.body)
        self.headers = {"Content-Type": content_type, "Content-Length": str(len(self.body))}

    def read(self, size: int = -1) -> bytes:
        return self._buf.read(size) if size and size > 0 else self._buf.read()

    def close(self) -> None:
        pass


def http_error(url: str, code: int, body: str = "nope") -> urllib.error.HTTPError:
    return urllib.error.HTTPError(url, code, f"status {code}", {}, io.BytesIO(body.encode()))


class FakeNetwork:
    """URL → response(s). A list is consumed one per call, so retries are testable."""

    def __init__(self, routes: dict):
        self.routes = dict(routes)
        self.calls: list[str] = []

    def __call__(self, request: urllib.request.Request, timeout: float | None = None):
        url = request.full_url
        self.calls.append(url)
        entry = self.routes.get(url)
        if entry is None:
            raise urllib.error.URLError(f"no route for {url}")
        if isinstance(entry, list):
            entry = entry[0] if len(entry) == 1 else entry.pop(0)
        if isinstance(entry, Exception):
            raise entry
        if isinstance(entry, FakeResponse):
            return FakeResponse(url, entry.body, entry.content_type, entry.status)
        if callable(entry):
            return entry(url)
        return entry

    def count(self, needle: str) -> int:
        return sum(1 for url in self.calls if needle in url)


def fetcher_for(net: FakeNetwork, **kw) -> Fetcher:
    kw.setdefault("delay", 0.0)
    kw.setdefault("sleep", lambda _s: None)
    return Fetcher(opener=net, **kw)


# ---- fixtures ----------------------------------------------------------------
def prose_page(number: int = 1, paragraphs: int = 4, *, words: int = 320) -> str:
    """A chapter page with one <div> per paragraph and some page chrome."""
    filler = "窗外落着雨，屋里没有点灯，她把窗关上又打开，这句话重复了许多遍。"
    body = "".join(
        f'<div data-indent-line="{i}"><div>她说了第{number}段的第{i}句，灯那么暗，谁的脸都看不真切。'
        f"{filler * max(1, words // len(filler))}</div></div>"
        for i in range(paragraphs)
    )
    return (
        f"<html><head><title>第{number}章 标题{number} - 某本书</title></head>"
        f'<body><div class="ChapterContent_content__tKggX"><h1>某本书</h1>{body}</div>'
        "<div>上一章 目录 下一章</div>"
        "<div>我们使用 Cookie 和浏览器本地存储来保持你的登录状态，详情请参阅 Cookie 政策。</div>"
        "</body></html>"
    )


def stub_page(number: int = 1) -> str:
    """A paywalled chapter page: the opening paragraph is all the HTML serves."""
    return prose_page(number=number, paragraphs=1, words=40)


def script_only_page() -> str:
    """A host that paints text from an obfuscated blob instead of shipping HTML."""
    return (
        "<html><head><title>正文</title></head><body>"
        '<div id="postmessage_1"><div id="content_loading"><p>内容正在加载...</p></div>'
        '<canvas id="canvas_deiy"></canvas></div>'
        "<script>var string = 'fh0HEVwETUBTBRsq';</script>"
        '<script src="static/js/no_robot.js"></script>'
        "</body></html>"
    )


def toc_page(links: int = 5, *, base: str = "/book/77", titles: list[str] | None = None, announced: int | None = None) -> str:
    titles = titles or [f"第{i}章 起风了" for i in range(1, links + 1)]
    anchors = "".join(
        f'<a href="{base}/{i}">{titles[i - 1]}</a>' for i in range(1, links + 1)
    )
    total = f"<p>共{announced}章</p>" if announced is not None else ""
    return (
        "<html><head><title>某本书 - 站名</title></head><body>"
        '<nav><a href="/">首页</a><a href="/book/77">刷新</a></nav>'
        f'<div class="list">{anchors}</div>{total}'
        '<a href="/book/88">相关推荐：别的书</a>'
        "</body></html>"
    )


# ---- fetcher -----------------------------------------------------------------
class FetcherTests(unittest.TestCase):
    def test_refuses_non_http_scheme(self):
        net = FakeNetwork({})
        with self.assertRaises(CliError) as ctx:
            fetcher_for(net).get("file:///etc/passwd")
        self.assertIn("scheme", str(ctx.exception).lower())
        self.assertEqual(net.calls, [])

    def test_retries_a_server_error_once(self):
        url = "https://x.test/a"
        net = FakeNetwork({url: [http_error(url, 503), FakeResponse(url, "hello")]})
        page = fetcher_for(net, delay=0.0).get(url)
        self.assertEqual(page.text, "hello")
        self.assertEqual(len(net.calls), 2)

    def test_gives_up_on_404_and_explains_session(self):
        url = "https://x.test/a"
        net = FakeNetwork({url: http_error(url, 403)})
        with self.assertRaises(CliError) as ctx:
            fetcher_for(net).get(url)
        self.assertIn("--cookie", ctx.exception.hint or "")

    def test_caps_page_size(self):
        url = "https://x.test/big"
        net = FakeNetwork({url: FakeResponse(url, "x" * 5000)})
        with self.assertRaises(CliError):
            fetcher_for(net, max_page_bytes=1000).get(url)

    def test_decodes_meta_charset_declared_as_gbk(self):
        url = "https://x.test/gbk"
        html = "<html><head><meta charset=\"gbk\"></head><body>第一章 风起</body></html>"
        net = FakeNetwork({url: FakeResponse(url, html.encode("gb18030"), "text/html")})
        page = fetcher_for(net).get(url)
        self.assertIn("风起", page.text)
        self.assertEqual(page.charset, "gbk")

    def test_waits_between_requests(self):
        slept: list[float] = []
        urls = {"https://x.test/1": FakeResponse("https://x.test/1", "a"), "https://x.test/2": FakeResponse("https://x.test/2", "b")}
        net = FakeNetwork(urls)
        f = Fetcher(opener=net, sleep=slept.append, delay=1.0)
        f.get("https://x.test/1")
        f.get("https://x.test/2")
        self.assertTrue(slept and slept[0] > 0, "a politeness delay must run between requests")


# ---- discovery ---------------------------------------------------------------
class GenericAdapterTests(unittest.TestCase):
    def test_collects_same_host_links_in_document_order(self):
        url = "https://host.test/book/77"
        net = FakeNetwork({url: FakeResponse(url, toc_page(links=4))})
        found = discover(fetcher_for(net), url, adapter="generic")
        self.assertEqual([t.url for t in found.targets], [f"{url}/{i}" for i in range(1, 5)])
        self.assertEqual(found.targets[0].title, "第1章 起风了")
        self.assertEqual(found.title, "某本书")

    def test_anchor_tail_of_wordcount_and_date_is_stripped(self):
        url = "https://host.test/book/77"
        html = '<html><body><a href="/book/77/1">第一章获得系统1,550字·2026.09.21 18:38</a><a href="/book/77/2">第二章破处4,467字·2026.09.01 23:36</a></body></html>'
        found = discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic")
        self.assertEqual([t.title for t in found.targets], ["第一章获得系统", "第二章破处"])

    def test_start_reading_anchor_does_not_rename_chapter_one(self):
        url = "https://host.test/book/77"
        html = (
            '<html><body><a href="/book/77/1">开始阅读</a>'
            '<a href="/book/77/1">第一章 起风了</a><a href="/book/77/2">第二章 落雨了</a></body></html>'
        )
        found = discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic")
        self.assertEqual(len(found.targets), 2)
        self.assertEqual(found.targets[0].title, "第一章 起风了")

    def test_warns_when_the_page_offers_an_expand_control(self):
        url = "https://host.test/book/77"
        html = toc_page(links=3).replace("</body>", "<button>展开全部</button></body>")
        found = discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic")
        self.assertTrue(any("truncated" in w for w in found.warnings))

    def test_refuses_a_page_with_one_link(self):
        url = "https://host.test/book/77"
        net = FakeNetwork({url: FakeResponse(url, '<html><body><a href="/book/77/1">第一章</a></body></html>')})
        with self.assertRaises(CliError) as ctx:
            discover(fetcher_for(net), url, adapter="generic")
        self.assertIn("--link-pattern", ctx.exception.hint or "")

    def test_link_pattern_selects_the_chapter_urls(self):
        url = "https://host.test/book/77"
        html = '<html><body><a href="/chapter/1">a</a><a href="/chapter/2">b</a><a href="/user/9">c</a></body></html>'
        found = discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic", link_pattern=r"^/chapter/")
        self.assertEqual([t.url for t in found.targets], ["https://host.test/chapter/1", "https://host.test/chapter/2"])

    def test_bad_link_pattern_is_a_clear_error(self):
        url = "https://host.test/book/77"
        net = FakeNetwork({url: FakeResponse(url, toc_page())})
        with self.assertRaises(CliError):
            discover(fetcher_for(net), url, adapter="generic", link_pattern="(")


class NewestFirstTests(unittest.TestCase):
    """A TOC printed 最新章节 first must not import backwards."""

    def found(self, html: str):
        url = "https://host.test/book/77"
        return discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic")

    def test_descending_numbers_are_reversed_into_reading_order(self):
        titles = [f"第{number}章 倒着排" for number in (8, 7, 6, 5, 4, 3, 2, 1)]
        found = self.found(toc_page(links=8, titles=titles))
        self.assertEqual([t.title for t in found.targets], titles[::-1])
        self.assertEqual([t.number for t in found.targets], list(range(1, 9)))
        self.assertTrue(
            any("newest-first" in w for w in found.warnings),
            "reversing the list is a guess, so it has to be said out loud",
        )

    def test_ascending_numbers_are_left_alone(self):
        titles = [f"第{i}章 起风了" for i in range(1, 6)]
        found = self.found(toc_page(links=5, titles=titles))
        self.assertEqual([t.title for t in found.targets], titles)
        self.assertFalse(any("newest-first" in w for w in found.warnings))

    def test_an_unnumbered_list_is_left_alone(self):
        titles = ["起风了", "落雨了", "点 头", "回头"]
        found = self.found(toc_page(links=4, titles=titles))
        self.assertEqual([t.title for t in found.targets], titles)
        self.assertFalse(any("newest-first" in w for w in found.warnings))

    def test_a_mixed_list_is_left_alone(self):
        # Three of four steps count down, which is not the clean run a newest-first
        # TOC makes, so the page keeps the order it published.
        titles = ["第9章 高", "第3章 低", "第7章 又高", "第2章 又低"]
        found = self.found(toc_page(links=4, titles=titles))
        self.assertEqual([t.title for t in found.targets], titles)
        self.assertFalse(any("newest-first" in w for w in found.warnings))

    def test_numbers_written_latin_or_prefixed_still_count(self):
        titles = ["Chapter 4", "Chapter 3", "Chapter 2", "Chapter 1"]
        found = self.found(toc_page(links=4, titles=titles))
        self.assertEqual([t.title for t in found.targets], titles[::-1])

        dotted = ["4、第四节", "3、第三节", "2、第二节", "1、第一节"]
        self.assertEqual([t.title for t in self.found(toc_page(links=4, titles=dotted)).targets], dotted[::-1])

    def test_a_two_row_countdown_is_not_enough_to_reverse(self):
        # Two rows counting down is a volume break as often as a newest-first list.
        url = "https://host.test/book/77"
        html = '<html><body><a href="/book/77/1">第二章</a><a href="/book/77/2">第一章</a></body></html>'
        found = discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic")
        self.assertEqual([t.title for t in found.targets], ["第二章", "第一章"])
        self.assertFalse(any("newest-first" in w for w in found.warnings))


class AnnouncedTotalTests(unittest.TestCase):
    """A generic page that prints its own chapter count gives the crawl a target."""

    def found(self, extra: str):
        url = "https://host.test/book/77"
        links = "".join(f'<a href="/book/77/{i}">第{i}章</a>' for i in range(1, 11))
        html = f"<html><head><title>某本书</title></head><body>{extra}{links}</body></html>"
        return discover(fetcher_for(FakeNetwork({url: FakeResponse(url, html)})), url, adapter="generic")

    def test_total_of_chapters_in_chinese(self):
        self.assertEqual(self.found("<p>正文 共261章 最近更新</p>").expected_chapters, 261)

    def test_total_of_chapters_in_english(self):
        self.assertEqual(self.found("<p>137 chapters, ongoing</p>").expected_chapters, 137)

    def test_total_inferred_from_the_latest_chapter_banner(self):
        self.assertEqual(self.found("<p>最新章节：第98章</p>").expected_chapters, 98)

    def test_a_page_that_announces_nothing_leaves_the_target_unset(self):
        found = self.found("<p>最近更新</p>")
        self.assertIsNone(found.expected_chapters)
        self.assertEqual(len(found.targets), 10)


# ---- body extraction ---------------------------------------------------------
class ChapterBodyTests(unittest.TestCase):
    def test_div_per_paragraph_becomes_blocks(self):
        text, dropped = chapter_body(prose_page(number=2, paragraphs=5))
        blocks = [p for p in text.split("\n\n") if p.strip()]
        for index in range(5):
            self.assertIn(f"第2段的第{index}句", text)
        self.assertGreaterEqual(len(blocks), 5, "each <div> paragraph stays its own block")
        self.assertIn("第2段的第3句", text)

    def test_leaked_title_tag_is_not_kept_as_prose(self):
        text, _ = chapter_body(prose_page())
        self.assertFalse(text.startswith("第1话"), "the <title> string must not lead the body")
        self.assertNotIn("爱丽丝书屋", text.split("\n\n")[0])

    def test_nav_line_is_dropped_and_counted(self):
        text, dropped = chapter_body(prose_page())
        self.assertNotIn("上一章 目录 下一章", text)
        self.assertGreaterEqual(dropped, 1)

    def test_plain_text_passes_through(self):
        text, _ = chapter_body("第一章\n\n正文没有标签。")
        self.assertIn("正文没有标签", text)


# ---- the crawl itself --------------------------------------------------------
class CrawlTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.stage = Path(self.tmp.name) / "stage"
        self.book = "https://host.test/book/77"
        self.routes = {
            self.book: FakeResponse(self.book, toc_page(links=3, announced=3)),
        }
        for i in range(1, 4):
            url = f"https://host.test/book/77/{i}"
            self.routes[url] = FakeResponse(url, prose_page(number=i, paragraphs=6))

    def tearDown(self):
        self.tmp.cleanup()

    def run_crawl(self, **kw):
        net = FakeNetwork(self.routes)
        options = CrawlOptions(stage_dir=self.stage, progress=False, **kw.pop("options", {}))
        result = crawl(fetcher_for(net, **kw), self.book, options)
        return result, net

    def test_stages_the_canonical_tree(self):
        result, _ = self.run_crawl()
        work_dir = self.stage / result.slug
        self.assertTrue((work_dir / "work.yaml").exists())
        files = sorted(p.name for p in work_dir.glob("*.md"))
        self.assertEqual(len(files), 3)
        self.assertEqual(result.written, 3)
        self.assertTrue(result.complete)

    def test_ingest_can_read_the_staged_tree(self):
        result, _ = self.run_crawl()
        source = scan_work_dir(self.stage / result.slug)
        self.assertEqual(source.title, result.title)
        self.assertEqual([c.number for c in source.sorted_chapters()], [1, 2, 3])
        self.assertEqual([c.title for c in source.sorted_chapters()], ["第1章 起风了", "第2章 起风了", "第3章 起风了"])
        first = source.sorted_chapters()[0]
        self.assertIn("她说了第1段的第0句", first.path.read_text(encoding="utf-8"))

    def test_sidecar_records_urls_for_resume_and_provenance(self):
        result, _ = self.run_crawl()
        sidecar = json.loads((self.stage / result.slug / ".source.json").read_text(encoding="utf-8"))
        self.assertEqual(sidecar["origin_url"], self.book)
        self.assertEqual(sidecar["adapter"], "generic")
        self.assertEqual(sidecar["expected_chapters"], 3)
        # Keyed by the staged file name, not the chapter number: two volumes of one
        # work can both number a chapter 1 and then overwrite each other's URL.
        self.assertEqual(
            sorted(sidecar["chapters"]),
            sorted(p.name for p in (self.stage / result.slug).glob("*.md")),
        )
        first = sidecar["chapters"]["001-第1章_起风了.md"]
        self.assertEqual(first["url"], "https://host.test/book/77/1")
        self.assertEqual(first["number"], 1)
        self.assertEqual(first["file"], "001-第1章_起风了.md")
        self.assertEqual(len(first["sha256"]), 64)
        staged = self.stage / result.slug / "001-第1章_起风了.md"
        self.assertEqual(first["sha256"], sha256_file(staged), "the recorded hash is of the staged file")
        self.assertEqual(first["bytes"], staged.stat().st_size)
        self.assertNotIn("word_count_declared", first)
        self.assertGreater(first["word_count"], 0)

    def test_ingest_understands_the_sidecar_this_crawler_writes(self):
        """`ingest` parses exactly this shape, so writer/reader drift fails here."""
        from lib.ingest import plan_ingest
        from lib.state import IngestState

        result, _ = self.run_crawl()
        sidecar = json.loads((self.stage / result.slug / ".source.json").read_text(encoding="utf-8"))
        state = IngestState(Path(self.tmp.name) / "provenance-state.sqlite3")
        try:
            plan = plan_ingest(self.stage, state, progress=False)
        finally:
            state.close()

        work = next(w for w in plan.work_changes if w.slug == result.slug)
        self.assertEqual(work.source_url, sidecar["work_url"] or sidecar["origin_url"])
        self.assertEqual(work.source_adapter, "generic")
        self.assertEqual(
            [(c.chapter_number, c.source_url) for c in sorted(work.chapters, key=lambda c: c.chapter_number)],
            [
                (int(entry["number"]), entry["url"])
                for entry in sorted(sidecar["chapters"].values(), key=lambda e: int(e["number"]))
            ],
        )

    def test_crawl_found_stages_what_crawl_stages(self):
        """`crawl_found` is `crawl`'s body, not a second implementation."""
        found = discover(fetcher_for(FakeNetwork(self.routes)), self.book)
        via_crawl, _ = self.run_crawl()
        via_found = crawl_found(
            fetcher_for(FakeNetwork(self.routes)),
            self.book,
            found,
            CrawlOptions(stage_dir=self.stage, progress=False, overwrite=True),
        )
        self.assertEqual(via_found, via_crawl)
        sidecar = json.loads((self.stage / via_crawl.slug / ".source.json").read_text(encoding="utf-8"))
        self.assertEqual(
            sorted(sidecar["chapters"]),
            sorted(p.name for p in (self.stage / via_crawl.slug).glob("*.md")),
        )

    def test_second_crawl_reuses_staged_files_without_fetching(self):
        _, net = self.run_crawl()
        before = net.count("/book/77/")
        again, net2 = self.run_crawl()
        self.assertEqual(before, 3)
        self.assertEqual(net2.count("/book/77/"), 0, "resume must not re-download unchanged chapters")
        self.assertEqual(again.reused, 3)
        self.assertEqual(again.written, 0)

    def test_overwrite_refetches_everything(self):
        self.run_crawl()
        result, net = self.run_crawl(options={"overwrite": True})
        self.assertEqual(net.count("/book/77/"), 3)
        self.assertEqual(result.written, 3)

    def test_no_resume_refetches_everything(self):
        self.run_crawl()
        result, net = self.run_crawl(options={"resume": False})
        self.assertEqual(net.count("/book/77/"), 3)
        self.assertEqual(result.reused, 0)

    def test_missing_chapter_is_reported_as_incomplete_not_silently_ok(self):
        # The site announces 3 chapters; one body page is unreachable.
        del self.routes["https://host.test/book/77/2"]
        result, _ = self.run_crawl()
        self.assertEqual(result.expected_chapters, 3)
        self.assertEqual(len(result.failed), 1)
        self.assertFalse(result.complete)

    def test_marks_a_partial_crawl_ongoing(self):
        del self.routes["https://host.test/book/77/2"]
        result, _ = self.run_crawl()
        meta = (self.stage / result.slug / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("status: ongoing", meta)

    def test_max_chapters_stops_before_fetching(self):
        with self.assertRaises(CliError) as ctx:
            self.run_crawl(options={"max_chapters": 2})
        self.assertIn("--max-chapters", str(ctx.exception))

    def test_aborts_a_host_whose_text_is_not_in_the_html(self):
        url = "https://forum.test/thread/1"
        links = "".join(f'<a href="/post/{i}">第{i}章</a>' for i in range(1, 5))
        routes = {url: FakeResponse(url, f"<html><body><title>帖子</title>{links}</body></html>")}
        for i in range(1, 5):
            post = f"https://forum.test/post/{i}"
            routes[post] = FakeResponse(post, script_only_page())
        net = FakeNetwork(routes)
        with self.assertRaises(CliError) as ctx:
            crawl(fetcher_for(net), url, CrawlOptions(stage_dir=self.stage, progress=False), adapter="generic")
        self.assertIn("browser", str(ctx.exception) + (ctx.exception.hint or ""))

    def test_work_title_is_not_repeated_as_a_body_heading(self):
        result, _ = self.run_crawl()
        first = next((self.stage / result.slug).glob("001-*.md")).read_text(encoding="utf-8")
        self.assertNotIn("某本书", first, "the title lives in work.yaml and the file name, not the prose")
        self.assertFalse(first.startswith("#"))
        self.assertIn("她说了第1段的第0句", first)

    def test_slug_can_be_forced(self):
        result, _ = self.run_crawl(options={"slug": "my-book"})
        self.assertEqual(result.slug, "my-book")
        self.assertTrue((self.stage / "my-book" / "work.yaml").exists())


class StagingTests(unittest.TestCase):
    """Shared scaffolding for the guards that run while bodies are staged."""

    book = "https://host.test/book/9"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.stage = Path(self.tmp.name) / "stage"

    def tearDown(self):
        self.tmp.cleanup()

    def stage_targets(self, targets, pages, **options):
        net = FakeNetwork(pages)
        found = Discovery(source="generic", work_url=self.book, title="书名", targets=list(targets))
        result = crawl_found(
            fetcher_for(net), self.book, found, CrawlOptions(stage_dir=self.stage, progress=False, **options)
        )
        return result, net

    def sidecar(self, slug: str) -> dict:
        return json.loads((self.stage / slug / ".source.json").read_text(encoding="utf-8"))


class WordCountGuardTests(StagingTests):
    """The source says how long each chapter is; a stub that arrives short fails."""

    def target(self, url, *, words=None):
        return ChapterTarget(url=url, title="第1章 开头", number=1, word_count=words)

    def test_a_paywall_stub_fails_and_writes_no_file(self):
        url = "https://host.test/read/101"
        result, _ = self.stage_targets([self.target(url, words=3000)], {url: FakeResponse(url, stub_page())})
        self.assertEqual(result.written, 0)
        self.assertEqual([failure["number"] for failure in result.failed], [1])
        self.assertEqual(result.failed[0]["url"], url)
        error = result.failed[0]["error"]
        body, _ = chapter_body(stub_page())
        self.assertIn(
            f"body has {count_words(body)} words but the source declares 3000", error,
            "the failure names both counts so the owner can judge the gap",
        )
        self.assertIn("paywall stub", error)
        self.assertEqual(list((self.stage / result.slug).glob("*.md")), [], "a stub must not be staged as text")
        self.assertFalse(result.complete)

    def test_a_full_body_is_staged_with_both_counts(self):
        url = "https://host.test/read/101"
        result, _ = self.stage_targets([self.target(url, words=3000)], {url: FakeResponse(url, prose_page(paragraphs=6))})
        self.assertEqual(result.written, 1)
        entry = self.sidecar(result.slug)["chapters"]["001-第1章_开头.md"]
        self.assertEqual(entry["word_count_declared"], 3000)
        self.assertGreaterEqual(entry["word_count"] * 2, 3000, "the recorded count cleared its own guard")
        self.assertTrue(result.complete)

    def test_only_a_gross_shortfall_fails(self):
        # Sites count 字数 slightly differently from `count_words`, so the same body
        # is a short chapter against a modest claim and a stub against a bigger one.
        url = "https://host.test/read/101"
        kept, _ = self.stage_targets([self.target(url, words=100)], {url: FakeResponse(url, stub_page())})
        self.assertEqual(kept.written, 1)
        rejected, _ = self.stage_targets(
            [self.target(url, words=200)],
            {url: FakeResponse(url, stub_page())},
            slug="second",
        )
        self.assertEqual(rejected.written, 0)
        self.assertEqual(len(rejected.failed), 1)

    def test_a_source_that_declares_nothing_disables_the_guard(self):
        url = "https://host.test/read/101"
        result, _ = self.stage_targets([self.target(url)], {url: FakeResponse(url, stub_page())})
        self.assertEqual(result.written, 1)
        entry = self.sidecar(result.slug)["chapters"]["001-第1章_开头.md"]
        self.assertNotIn("word_count_declared", entry)
        body, _ = chapter_body(stub_page())
        self.assertEqual(entry["word_count"], count_words(body))

    def test_short_bodies_do_not_trip_the_empty_host_abort(self):
        # Three blanks in a row means a host that will never yield text. Three
        # stubs is a paywall, and every one of them has to be reported.
        pages = {}
        targets = []
        for i in range(1, 4):
            url = f"https://host.test/read/{100 + i}"
            pages[url] = FakeResponse(url, stub_page(number=i))
            targets.append(ChapterTarget(url=url, title=f"第{i}章 开头", number=i, word_count=3000))
        result, _ = self.stage_targets(targets, pages)
        self.assertEqual(len(result.failed), 3)
        self.assertTrue(all("paywall stub" in failure["error"] for failure in result.failed))


class DuplicateChapterNumberTests(StagingTests):
    """Multi-volume sources restart at 1, which must not cost provenance."""

    def two_volumes(self):
        return {
            "https://host.test/read/101": FakeResponse("https://host.test/read/101", prose_page(number=1, paragraphs=6)),
            "https://host.test/read/201": FakeResponse("https://host.test/read/201", prose_page(number=2, paragraphs=6)),
        }

    def targets(self):
        return [
            ChapterTarget(url="https://host.test/read/101", title="第一卷 第一章", number=1),
            ChapterTarget(url="https://host.test/read/201", title="第二卷 第一章", number=1),
        ]

    def test_both_files_and_both_urls_survive_the_crawl(self):
        result, _ = self.stage_targets(self.targets(), self.two_volumes())
        self.assertEqual(result.written, 2)
        chapters = self.sidecar(result.slug)["chapters"]
        self.assertEqual(sorted(chapters), ["001-第一卷_第一章.md", "001-第二卷_第一章.md"])
        self.assertEqual(
            {entry["url"] for entry in chapters.values()},
            {"https://host.test/read/101", "https://host.test/read/201"},
        )
        self.assertEqual([entry["number"] for entry in chapters.values()], [1, 1])

    def test_resume_matches_by_url_so_nothing_is_refetched(self):
        self.stage_targets(self.targets(), self.two_volumes())
        result, net = self.stage_targets(self.targets(), self.two_volumes())
        self.assertEqual(net.count("/book/77/"), 0, "resume finds each chapter by its own URL")
        self.assertEqual(result.reused, 2)

    def test_ingest_gives_each_duplicate_its_own_source_url(self):
        from lib.ingest import plan_ingest
        from lib.state import IngestState

        result, _ = self.stage_targets(self.targets(), self.two_volumes())
        state = IngestState(Path(self.tmp.name) / "dup-state.sqlite3")
        try:
            plan = plan_ingest(self.stage, state, progress=False)
        finally:
            state.close()
        work = next(w for w in plan.work_changes if w.slug == result.slug)
        self.assertEqual(
            {c.chapter_slug: c.source_url for c in work.chapters},
            {
                "001-第一卷-第一章": "https://host.test/read/101",
                "001-第二卷-第一章": "https://host.test/read/201",
            },
        )


class ResumeStagingTests(StagingTests):
    def test_resume_rehashes_a_file_the_owner_edited(self):
        edited = "https://host.test/read/101"
        untouched = "https://host.test/read/102"
        pages = {
            edited: FakeResponse(edited, prose_page(number=1, paragraphs=6)),
            untouched: FakeResponse(untouched, prose_page(number=2, paragraphs=6)),
        }
        targets = [
            ChapterTarget(url=edited, title="第1章 开头", number=1, word_count=1800),
            ChapterTarget(url=untouched, title="第2章 开头", number=2, word_count=1800),
        ]
        result, _ = self.stage_targets(targets, pages)
        staged = self.stage / result.slug / "001-第1章_开头.md"
        first = self.sidecar(result.slug)["chapters"]

        write_text_atomic(staged, staged.read_text(encoding="utf-8") + "\n主编补了一段结语，用于校对。\n")
        again, net = self.stage_targets(targets, pages)

        self.assertEqual(net.count("/book/77/"), 0, "resume trusts the URL, not the hash")
        self.assertEqual(again.reused, 2)
        chapters = self.sidecar(again.slug)["chapters"]
        entry = chapters["001-第1章_开头.md"]
        self.assertEqual(entry["sha256"], sha256_file(staged), "the sidecar must not keep hashing the old text")
        self.assertEqual(entry["bytes"], staged.stat().st_size)
        self.assertNotEqual(entry["sha256"], first["001-第1章_开头.md"]["sha256"])
        self.assertNotIn("word_count", entry, "a count of text that no longer exists is a lie")
        self.assertEqual(entry["word_count_declared"], 1800)
        kept = chapters["002-第2章_开头.md"]
        self.assertEqual(kept["sha256"], first["002-第2章_开头.md"]["sha256"], "an untouched file keeps its hash")
        self.assertEqual(kept["word_count"], first["002-第2章_开头.md"]["word_count"])


class SinglePageTests(StagingTests):
    """`crawl_single`: a URL that is one article, not a table of contents."""

    page = "https://host.test/news/411"

    def article(self) -> str:
        body = "".join(
            f"<p>第{i}段写着这篇独立长文的内容，用来验证单页导入这条路走得通。</p>" for i in range(1, 8)
        )
        return (
            "<html><head><title>一篇独立的长文 - 站名</title></head><body>"
            f'<a href="/about">关于本站</a>{body}</body></html>'
        )

    def routes(self):
        return {self.page: FakeResponse(self.page, self.article())}

    def test_generic_discovery_refuses_the_page(self):
        with self.assertRaises(CliError) as ctx:
            discover(fetcher_for(FakeNetwork(self.routes())), self.page, adapter="generic")
        self.assertIn("chapter link(s) found", str(ctx.exception))

    def test_one_article_becomes_a_one_chapter_work(self):
        result = crawl_single(fetcher_for(FakeNetwork(self.routes())), self.page, CrawlOptions(stage_dir=self.stage, progress=False))
        self.assertEqual(result.planned, 1)
        self.assertEqual(result.expected_chapters, 1)
        self.assertEqual(result.written, 1)
        self.assertTrue(result.complete)

        work_dir = self.stage / result.slug
        files = sorted(p.name for p in work_dir.glob("*.md"))
        self.assertEqual(len(files), 1)
        self.assertTrue(files[0].startswith("001-"))
        meta = (work_dir / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("title: 一篇独立的长文", meta)
        self.assertIn("kind: article", meta)
        self.assertIn("status: completed", meta)

        entry = self.sidecar(result.slug)["chapters"][files[0]]
        self.assertEqual(entry["url"], self.page)
        self.assertEqual(entry["number"], 1)
        source = scan_work_dir(work_dir)
        self.assertEqual(source.kind, "article")
        self.assertEqual([c.title for c in source.sorted_chapters()], ["一篇独立的长文"])

    def test_a_script_rendered_article_fails_the_same_way(self):
        routes = {self.page: FakeResponse(self.page, script_only_page())}
        result = crawl_single(fetcher_for(FakeNetwork(routes)), self.page, CrawlOptions(stage_dir=self.stage, progress=False))
        self.assertEqual(result.written, 0)
        self.assertEqual(len(result.failed), 1)
        self.assertIn("JavaScript", result.failed[0]["error"])
        self.assertEqual(list((self.stage / result.slug).glob("*.md")), [])


class PreviewTests(unittest.TestCase):
    def test_preview_fetches_no_bodies(self):
        book = "https://host.test/book/77"
        net = FakeNetwork({book: FakeResponse(book, toc_page(links=4, announced=4))})
        plan = preview(fetcher_for(net), book)
        self.assertEqual(len(plan.targets), 4)
        self.assertEqual(plan.expected_chapters, 4)
        self.assertEqual(plan.estimated_words, 0)
        self.assertEqual(net.count("/book/77/"), 0, "--dry-run must not download chapters")
        self.assertEqual(list(Path(".").glob("stage")), [])


class CliPlumbingTests(unittest.TestCase):
    """The `crawl` subcommand's argument handling, without touching the network."""

    def run_crawl(self, *args: str):
        return run_cli(["crawl", *args])

    def test_help_lists_the_safety_flags(self):
        proc = self.run_crawl("--help")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for flag in ("--dry-run", "--include-locked", "--max-chapters", "--link-pattern", "--cookie"):
            self.assertIn(flag, proc.stdout)

    def test_stage_dir_required_unless_dry_run(self):
        proc = self.run_crawl("--url", "https://127.0.0.1:1/book/1")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("--stage-dir is required", proc.stderr)

    def test_non_http_scheme_is_refused_before_any_request(self):
        proc = self.run_crawl("--url", "file:///etc/passwd", "--dry-run")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("scheme", proc.stderr.lower())

    def test_unknown_adapter_fails_with_the_available_list(self):
        proc = self.run_crawl("--url", "https://127.0.0.1:1/book/1", "--dry-run", "--adapter", "nope")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("Adapters: generic", proc.stderr)


if __name__ == "__main__":
    unittest.main()
