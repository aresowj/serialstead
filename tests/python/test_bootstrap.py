"""Bootstrap: discovery, encoding, splitting, plan generation, staging."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from tests.python.helpers import TempWorkspace, execute_sql_file, run_cli, split_sql_statements

from lib.bootstrap import build_plan, load_plan
from lib.discovery import discover
from lib.splitter import (
    DEFAULT_SPLIT_PATTERN,
    auto_split,
    detect_pattern,
    literal_pattern,
    split_by_size,
    split_on_literal,
    split_on_pattern,
)
from lib.text import decode_bytes, html_title_suggestion, html_to_markdown, normalize_text
from lib.util import CHAPTER_INLINE_LIMIT_BYTES, MAX_STATEMENT_BYTES, CliError, sha256_text, utf8_len


def write(path: Path, text: str, encoding: str = "utf-8") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode(encoding))
    return path


class DiscoveryTests(TempWorkspace):
    def test_classifies_folders_and_single_files(self):
        write(self.raw / "novels" / "The Gatekeeper" / "01-first.md", "# Chapter 1\n\nBody one.\n")
        write(self.raw / "novels" / "The Gatekeeper" / "02-second.md", "# Chapter 2\n\nBody two.\n")
        write(self.raw / "articles" / "essay.md", "# Essay\n\n" + ("word " * 300) + "\n")
        write(self.raw / "notes" / "todo.md", "# Todo\n\n- one\n- two\n")

        report = discover(self.raw)
        by_slug = {w.slug: w for w in report.works}
        self.assertEqual(set(by_slug), {"the-gatekeeper", "essay", "todo"})
        self.assertEqual(by_slug["the-gatekeeper"].kind, "novel")
        self.assertEqual(len(by_slug["the-gatekeeper"].files), 2)
        self.assertEqual(by_slug["essay"].kind, "article")
        self.assertEqual(by_slug["todo"].kind, "note")
        self.assertEqual(report.summary()["works"], 3)

    def test_frontmatter_sets_title_kind_and_tags(self):
        write(
            self.raw / "notes" / "fm.md",
            "---\ntitle: From FM\nkind: article\ntags:\n  - one\n  - two\n---\n\nBody without frontmatter.\n",
        )
        report = discover(self.raw)
        work = report.works[0]
        self.assertEqual(work.title, "From FM")
        self.assertEqual(work.kind, "article")
        self.assertEqual(work.tags, ["one", "two"])
        self.assertNotIn("title:", work.files[0].text)

    def test_detects_language_for_bootstrap_candidates(self):
        write(self.raw / "novels" / "cn" / "001-a.md", "第一章\n\n这是一个关于国家的故事。\n")
        write(self.raw / "novels" / "cn" / "002-b.md", "第二章\n\n他们都喜欢学校的书。\n")
        write(self.raw / "novels" / "jp" / "001-a.md", "第一章\n\nこれは日本語の物語です。\n")
        write(
            self.raw / "notes" / "declared.md",
            "---\ntitle: Declared\nlang: zh-Hant\n---\n\n这是简体内容，但作者声明了繁体。\n",
        )
        report = discover(self.raw)
        by_slug = {work.slug: work for work in report.works}
        self.assertEqual(by_slug["cn"].lang, "zh-Hans")
        self.assertEqual(by_slug["jp"].lang, "ja")
        self.assertEqual(by_slug["declared"].lang, "zh-Hant", "frontmatter wins over detection")

        plan = build_plan(report, self.stage)
        plan_by_slug = {work.slug: work for work in plan.works}
        self.assertEqual(plan_by_slug["cn"].lang, "zh-Hans")
        self.assertEqual(plan_by_slug["jp"].lang, "ja")

    def test_duplicate_detection_by_sha256(self):
        body = "# Same\n\nIdentical content here.\n"
        write(self.raw / "articles" / "a.md", body)
        write(self.raw / "articles" / "a-copy.md", body)
        report = discover(self.raw)
        self.assertEqual(len(report.duplicates), 1)
        self.assertEqual(len(report.duplicates[0]["paths"]), 2)
        plan = build_plan(report, self.stage)
        enabled = {w.slug: w.enabled for w in plan.works}
        self.assertEqual(sum(1 for v in enabled.values() if v), 1, "only one duplicate stays enabled")

    def test_unreadable_and_unsupported_files_are_reported_not_fatal(self):
        (self.raw / "articles").mkdir(parents=True)
        (self.raw / "articles" / "empty.md").write_bytes(b"")
        (self.raw / "articles" / "binary.bin").write_bytes(b"\x00\x01\x02")
        write(self.raw / "articles" / "ok.md", "# Ok\n\nFine.\n")
        report = discover(self.raw)
        self.assertEqual(len(report.unreadable), 1)
        self.assertEqual(report.unreadable[0]["path"], "articles/empty.md")
        self.assertTrue(any("unsupported" in s["reason"] for s in report.skipped))
        self.assertEqual(len(report.works), 1)

    def test_epub_is_extracted_in_spine_order(self):
        import zipfile

        epub = self.raw / "novels" / "shelf" / "book.epub"
        epub.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(epub, "w") as zf:
            zf.writestr("mimetype", "application/epub+zip")
            zf.writestr(
                "OEBPS/content.opf",
                """<?xml version="1.0"?>
                <package xmlns="http://www.idpf.org/2007/opf">
                  <manifest>
                    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
                    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
                  </manifest>
                  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
                </package>""",
            )
            zf.writestr(
                "OEBPS/ch1.xhtml",
                "<html><head><title>Opening</title></head><body><h1>Opening</h1><p>First EPUB chapter.</p></body></html>",
            )
            zf.writestr(
                "OEBPS/ch2.xhtml",
                "<html><head><title>The Road</title></head><body><p>Second EPUB chapter.</p></body></html>",
            )

        report = discover(self.raw)
        work = next(w for w in report.works if w.slug in ("book", "shelf"))
        self.assertIsNotNone(work.split_plan)
        self.assertGreaterEqual(work.split_plan.count, 2)
        self.assertIn("First EPUB chapter.", work.files[0].text)
        self.assertIn("Second EPUB chapter.", work.files[0].text)

    def test_media_and_cover_matching(self):
        write(self.raw / "novels" / "gate-of-shadows" / "001-a.md", "# A\n\nBody.\n")
        (self.raw / "covers").mkdir(parents=True, exist_ok=True)
        (self.raw / "covers" / "cover-gate-of-shadows.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        report = discover(self.raw)
        work = next(w for w in report.works if w.slug == "gate-of-shadows")
        self.assertIsNotNone(work.cover)
        self.assertIn("cover-gate-of-shadows", work.cover.rel_path)


class JunkCleaningDiscoveryTests(TempWorkspace):
    """Phase 1: discovery cleans junk lines unless `clean=False` (`--no-clean`)."""

    CLIPPING = (
        "天才一秒记住本站：https://www.biquge.com\n"
        "第一章 初入江湖\n"
        "少年负剑下山。\n"
        "上一章 | 下一章\n"
        "（本章完）\n"
    )

    def _discover_one(self, **kwargs):
        write(self.raw / "novels" / "clipping" / "001.md", self.CLIPPING)
        report = discover(self.raw, **kwargs)
        return report.works[0]

    def test_clean_drops_junk_and_warns(self):
        work = self._discover_one()
        self.assertNotIn("上一章 | 下一章", work.files[0].text)
        self.assertNotIn("（本章完）", work.files[0].text)
        self.assertIn("少年负剑下山。", work.files[0].text)
        self.assertTrue(any(w.startswith("clean: ") for w in work.warnings), work.warnings)

    def test_no_clean_keeps_junk_lines(self):
        work = self._discover_one(clean=False)
        self.assertIn("上一章 | 下一章", work.files[0].text)
        self.assertIn("（本章完）", work.files[0].text)
        self.assertIn("天才一秒记住", work.files[0].text)
        self.assertFalse(any(w.startswith("clean: ") for w in work.warnings))

    def test_cli_no_clean_flag_round_trip(self):
        write(self.raw / "novels" / "clipping" / "001.md", self.CLIPPING)
        plan_path = self.tmp / "bootstrap-plan.yaml"
        scan = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--scan",
        ])
        self.assertEqual(scan.returncode, 0, scan.stdout + scan.stderr)
        stage = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--stage", "--no-clean",
        ])
        self.assertEqual(stage.returncode, 0, stage.stdout + stage.stderr)
        staged = next((self.stage / "clipping").glob("0*1*.md"), None)
        self.assertIsNotNone(staged, "staged chapter file exists")
        self.assertIn("上一章 | 下一章", staged.read_text(encoding="utf-8"))


class EncodingTests(TempWorkspace):
    def test_utf8_bom_and_plain_utf8(self):
        bom = "\ufeff# Title\n\nBody.\n".encode("utf-8")
        decoded = decode_bytes(bom)
        self.assertEqual(decoded.encoding, "utf-8-sig")
        self.assertTrue(decoded.had_bom)
        self.assertNotIn("\ufeff", decoded.text)

        plain = decode_bytes("# Title\n\nBody.\n".encode("utf-8"))
        self.assertEqual(plain.encoding, "utf-8")
        self.assertEqual(plain.replaced, 0)

    def test_gb18030_chinese(self):
        text = "第一章 开始\n\n这是中文内容，测试编码检测。\n"
        decoded = decode_bytes(text.encode("gb18030"))
        self.assertEqual(decoded.encoding, "gb18030")
        self.assertIn("中文内容", decoded.text)
        self.assertEqual(decoded.replaced, 0)

    def test_utf16_le_and_be_without_bom(self):
        text = "# Title\n\nUTF sixteen body text.\n"
        for enc in ("utf-16-le", "utf-16-be"):
            decoded = decode_bytes(text.encode(enc))
            self.assertEqual(decoded.encoding, enc)
            self.assertIn("UTF sixteen", decoded.text)

    def test_utf16_with_bom(self):
        decoded = decode_bytes("# BOM\n\nBody.\n".encode("utf-16"))
        self.assertIn(decoded.encoding, ("utf-16-le", "utf-16-be"))
        self.assertTrue(decoded.had_bom)
        self.assertIn("BOM", decoded.text)

    def test_normalize_text_line_endings_and_blank_lines(self):
        raw = "a\r\n\r\n\r\n\r\nb\r\n"
        self.assertEqual(normalize_text(raw), "a\n\nb\n")
        self.assertEqual(normalize_text("  \n \n"), "")

    def test_html_to_markdown(self):
        html = """
        <html><body>
          <h1>Title</h1>
          <p>First <strong>bold</strong> and <em>italic</em>.</p>
          <blockquote>Quoted &amp; escaped.</blockquote>
          <ul><li>one</li><li>two</li></ul>
          <p><a href="https://example.com">link</a></p>
          <img src="/img/x.png" alt="pic">
          <script>alert('nope')</script>
        </body></html>
        """
        md = html_to_markdown(html)
        self.assertIn("# Title", md)
        self.assertIn("**bold**", md)
        self.assertIn("*italic*", md)
        self.assertIn("> Quoted & escaped.", md)
        self.assertIn("- one", md)
        self.assertIn("[link](https://example.com)", md)
        self.assertIn("![pic](/img/x.png)", md)
        self.assertNotIn("alert", md)

    def test_html_drops_page_chrome(self):
        html = """
        <html><body>
          <header><h1>Daily Novel</h1><a href="/">Home</a></header>
          <nav>上一章 | 目录 | 下一章</nav>
          <aside>Popular: Another Book</aside>
          <p>Real story text before the chrome.</p>
          <form><button type="submit">Login</button><select><option>EN</option></select>
            <textarea>comments</textarea></form>
          <footer>Copyright 2024 Example Site</footer>
          <template>hidden</template>
          <script>var x = 1;</script>
        </body></html>
        """
        md = html_to_markdown(html)
        self.assertIn("Real story text before the chrome.", md)
        for gone in ("Daily Novel", "上一章", "Popular", "Login", "comments", "Copyright 2024", "hidden"):
            self.assertNotIn(gone, md, gone)

    def test_html_prefers_main_article_when_dominant(self):
        prose = "<p>" + ("Story paragraph with plenty of words. " * 12) + "</p>"
        html = (
            "<html><body><nav>" + "menu " * 10 + "</nav>"
            "<article>" + prose + "</article><footer>" + "foot " * 10 + "</footer></body></html>"
        )
        md = html_to_markdown(html)
        self.assertIn("Story paragraph", md)
        self.assertNotIn("menu", md)
        self.assertNotIn("foot", md)

    def test_html_keeps_body_when_article_is_minor(self):
        html = (
            "<html><body><div>" + "context " * 30 + "</div>"
            "<article><p>tiny</p></article></body></html>"
        )
        md = html_to_markdown(html)
        self.assertIn("context", md)
        self.assertIn("tiny", md)

    def test_html_title_suggestion_priority_and_suffix(self):
        with_og = (
            '<html><head><title>Title A - Site</title>'
            '<meta property="og:title" content="OG Title"/></head><body><h1>H1</h1></body></html>'
        )
        self.assertEqual(html_title_suggestion(with_og), "OG Title")
        only_title = "<html><head><title>The Gatekeeper — Fan Site</title></head><body></body></html>"
        self.assertEqual(html_title_suggestion(only_title), "The Gatekeeper")
        for sep in (" - ", " – ", " | "):
            tagged = "<html><head><title>Book Name{}Site Name</title></head></html>".format(sep)
            self.assertEqual(html_title_suggestion(tagged), "Book Name", sep)
        only_h1 = "<html><head><title></title></head><body><h1>  Heading &amp; More </h1></body></html>"
        self.assertEqual(html_title_suggestion(only_h1), "Heading & More")
        self.assertIsNone(html_title_suggestion("<html><body><p>nothing</p></body></html>"))

    def test_discovery_uses_html_title_for_degenerate_filename(self):
        html = """
        <html><head><meta property="og:title" content="The Gatekeeper"/></head>
        <body><nav>上一章 | 下一章</nav>
        <article><p>Chapter 1</p><p>Body text here with several words of prose.</p></article></body></html>
        """
        write(self.raw / "novels" / "clippings" / "2024-01-02 12.00.00.html", html)
        report = discover(self.raw, per_file=True)
        work = report.works[0]
        self.assertEqual(work.title, "The Gatekeeper")
        self.assertNotIn("上一章", work.files[0].text)


class SplitterTests(TempWorkspace):
    def test_english_chapter_detection_and_split(self):
        text = "\n\n".join(
            f"Chapter {n}\n\nThis is the body of chapter {n} with enough words to matter." for n in range(1, 6)
        )
        self.assertEqual(detect_pattern(text), "en_chapter")
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.strategy, "headings")
        self.assertEqual(plan.count, 5)
        self.assertEqual(plan.chapters[0].title, "Chapter 1")
        self.assertIn("body of chapter 1", plan.chapters[0].text)

    def test_cjk_chapter_detection_and_split(self):
        text = "\n\n".join(f"第{i}章 标题{i}\n\n这是第{i}章的正文内容。" for i in range(1, 8))
        self.assertEqual(detect_pattern(text), "cjk_chapter")
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.count, 7)
        self.assertEqual(plan.chapters[0].title, "第1章 标题1")
        self.assertIn("正文内容", plan.chapters[0].text)

    def test_markdown_heading_split(self):
        text = "\n\n".join(f"# Part {i}\n\nBody {i}." for i in range(1, 5))
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.strategy, "headings")
        self.assertEqual([c.title for c in plan.chapters], ["Part 1", "Part 2", "Part 3", "Part 4"])

    def test_equals_banner_headings_split(self):
        # Wiki/site style: `=====妻子的縫紉課 (1)=====`
        text = (
            "前言\n\n=====妻子的縫紉課 (1)=====\n\n縫紉機的聲音停了。\n\n"
            "=====妻子的縫紉課 (2)=====\n\n她抬起頭看著窗外。\n\n"
            "=====丈夫的領帶=====\n\n領帶掛在門後。\n"
        )
        self.assertEqual(detect_pattern(text), "decorated_heading")
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.strategy, "headings")
        self.assertEqual(plan.count, 3)
        # `(N)` is the chapter count, not part of the name.
        self.assertEqual(
            [c.title for c in plan.chapters],
            ["妻子的縫紉課", "妻子的縫紉課", "丈夫的領帶"],
        )
        self.assertEqual([c.number for c in plan.chapters], [1, 2, None])
        self.assertIn("縫紉機", plan.chapters[0].text)
        self.assertEqual(plan.preamble, "前言")

    def test_bracketed_title_with_number_splits_and_names_chapters(self):
        # 【房东的寝取游戏】（01）
        text = "".join(
            f"【房东的寝取游戏】（{n:02d}）\n\n第{n}段正文。\n\n" for n in (1, 2, 3)
        )
        self.assertEqual(detect_pattern(text), "bracket_heading")
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.strategy, "headings")
        self.assertEqual([c.title for c in plan.chapters], ["房东的寝取游戏"] * 3)
        self.assertEqual([c.number for c in plan.chapters], [1, 2, 3])
        self.assertIn("第2段", plan.chapters[1].text)

    def test_bracket_title_without_a_number_is_kept(self):
        text = "【第一章 初见】\n\n正文。\n\n【第二章 再会】\n\n正文二。\n"
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(
            [c.title for c in plan.chapters], ["第一章 初见", "第二章 再会"]
        )
        self.assertEqual([c.number for c in plan.chapters], [None, None])

    def test_other_heading_styles_keep_parenthetical_text(self):
        # A year in a real title must not be mistaken for a chapter number.
        text = "# The Gate (1984)\n\nA.\n\n# The Sequel (2)\n\nB.\n"
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(
            [c.title for c in plan.chapters], ["The Gate (1984)", "The Sequel (2)"]
        )
        self.assertEqual([c.number for c in plan.chapters], [None, None])

    def test_chapter_number_accepts_many_brackets_and_scripts(self):
        from lib.splitter import _split_trailing_number

        cases = {
            "妻子的縫紉課 (1)": ("妻子的縫紉課", 1),
            "妻子的縫紉課（2）": ("妻子的縫紉課", 2),
            "妻子的縫紉課（１２）": ("妻子的縫紉課", 12),
            "妻子的縫紉課[3]": ("妻子的縫紉課", 3),
            "妻子的縫紉課【4】": ("妻子的縫紉課", 4),
            "妻子的縫紉課〔5〕": ("妻子的縫紉課", 5),
            "妻子的縫紉課〈6〉": ("妻子的縫紉課", 6),
            "妻子的縫紉課「7」": ("妻子的縫紉課", 7),
            "妻子的縫紉課《8》": ("妻子的縫紉課", 8),
            "妻子的縫紉課｛9｝": ("妻子的縫紉課", 9),
            "妻子的縫紉課①": ("妻子的縫紉課", 1),
            "妻子的縫紉課⑫": ("妻子的縫紉課", 12),
            "妻子的縫紉課⑴": ("妻子的縫紉課", 1),
            "妻子的縫紉課（十二）": ("妻子的縫紉課", 12),
            "妻子的縫紉課（二十三）": ("妻子的縫紉課", 23),
            "妻子的縫紉課(IV)": ("妻子的縫紉課", 4),
            "妻子的縫紉課（٣）": ("妻子的縫紉課", 3),
        }
        for text, expected in cases.items():
            self.assertEqual(_split_trailing_number(text), expected, text)

    def test_a_non_numeric_parenthesis_stays_in_the_title(self):
        from lib.splitter import _split_trailing_number

        for text in ("妻子的縫紉課（番外）", "The Gate (Part 1)", "妻子的縫紉課"):
            self.assertEqual(_split_trailing_number(text), (text, None), text)

    def test_headings_may_carry_decoration_around_them(self):
        # Exports often bold/quote/bullet a heading instead of leaving it bare.
        templates = ("**{h}**", "> {h}", "- {h}", "* {h}", "## {h}", "_{h}_")
        for template in templates:
            text = "\n\n".join(
                template.format(h=f"【房东的寝取游戏】（{n:02d}）") + f"\n\n第{n}段正文。"
                for n in (1, 2, 3)
            )
            plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
            self.assertEqual(plan.count, 3, template)
            self.assertEqual([c.title for c in plan.chapters], ["房东的寝取游戏"] * 3, template)
            self.assertEqual([c.number for c in plan.chapters], [1, 2, 3], template)
            self.assertIn("第2段", plan.chapters[1].text, template)

    def test_heading_with_text_in_front_keeps_that_text(self):
        text = (
            "上一章的最后一句。\n\n"
            "他说：【房东的寝取游戏】（01）\n\n第一段。\n\n"
            "另外【房东的寝取游戏】（02）\n\n第二段。\n"
        )
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.count, 2)
        # Prefix before the first heading stays in the front matter…
        self.assertIn("上一章的最后一句。", plan.preamble)
        self.assertIn("他说：", plan.preamble)
        # …and before a later heading it stays with the previous chapter.
        self.assertIn("另外", plan.chapters[0].text)
        self.assertIn("第一段。", plan.chapters[0].text)

    def test_text_after_a_heading_starts_the_chapter(self):
        text = (
            "【房东的寝取游戏】（01） 第一段。\n\n第二段。\n\n"
            "【房东的寝取游戏】（02）\n\n第三段。\n"
        )
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.count, 2)
        self.assertIn("第一段。", plan.chapters[0].text)
        self.assertIn("第二段。", plan.chapters[0].text)
        self.assertNotIn("（01）", plan.chapters[0].text)

    def test_decoration_alone_is_not_kept_as_text(self):
        text = "**{h}**\n\nA.\n\n**{h2}**\n\nB.\n".format(
            h="【房东的寝取游戏】（01）", h2="【房东的寝取游戏】（02）"
        )
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.preamble, "")
        self.assertNotIn("**", plan.chapters[0].text)

    def test_bracketed_title_with_chapter_number_splits(self):
        # `【房东的寝取游戏】（01）` — title in brackets, number in its own parens.
        text = (
            "【房东的寝取游戏】（01）\n\n第一段。\n\n"
            "【房东的寝取游戏】（02）\n\n第二段。\n\n"
            "【房东的寝取游戏】①\n\n第三段。\n"
        )
        self.assertEqual(detect_pattern(text), "bracket_heading")
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.count, 3)
        self.assertEqual([c.title for c in plan.chapters], ["房东的寝取游戏"] * 3)
        # The trailing enclosed numeral ① is also a chapter number.
        self.assertEqual([c.number for c in plan.chapters], [1, 2, 1])
        self.assertIn("第二段", plan.chapters[1].text)

    def test_bracketed_titles_without_a_number_are_unchanged(self):
        text = "【第一章 初见】\n\n正文。\n\n【第二章 再会】\n\n正文二。\n"
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual([c.title for c in plan.chapters], ["第一章 初见", "第二章 再会"])
        self.assertEqual([c.number for c in plan.chapters], [None, None])

    def test_markdown_headings_keep_parenthetical_text(self):
        # Only generated banner/bracket headings treat a trailing number as the
        # chapter count; a real title like "(1984)" must survive.
        text = "# The Gate (1984)\n\nA.\n\n# Next (2)\n\nB.\n"
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual([c.title for c in plan.chapters], ["The Gate (1984)", "Next (2)"])

    def test_fullwidth_equals_banners_split(self):
        text = "＝====第一章====＝\n\n正文一\n\n＝====第二章====＝\n\n正文二\n"
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.count, 2)
        self.assertEqual([c.title for c in plan.chapters], ["第一章", "第二章"])

    def test_a_bare_equals_underline_is_not_a_heading(self):
        # Markdown setext: the `=====` underlines the line above, it is not a title.
        text = "The Gate\n=====\n\nBody text here.\n\n=====\n\nMore body.\n"
        plan = split_on_pattern(text, DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.strategy, "none")
        self.assertEqual(plan.count, 0)

    def test_no_headings_means_no_split(self):
        plan = split_on_pattern("just one paragraph with no headings at all", DEFAULT_SPLIT_PATTERN)
        self.assertEqual(plan.strategy, "none")

    def test_auto_split_by_size_for_oversized_blob(self):
        text = "\n\n".join(f"Paragraph {i} " + ("word " * 400) for i in range(40))
        plan = auto_split(text, max_bytes=70_000)
        self.assertEqual(plan.strategy, "size")
        self.assertGreater(plan.count, 1)
        for chapter in plan.chapters:
            self.assertLessEqual(
                utf8_len(chapter.text), 70_000 + 600, f"chapter “{chapter.title}” exceeded the target"
            )

    def test_huge_single_paragraph_is_sliced(self):
        text = "word " * 40_000
        plan = split_by_size(text, max_bytes=60_000)
        self.assertGreater(plan.count, 1)
        for chapter in plan.chapters:
            self.assertLess(utf8_len(chapter.text), 61_000)

    def test_custom_split_pattern(self):
        text = "Scene A\n\nbody a\n\nScene B\n\nbody b\n"
        plan = split_on_pattern(text, r"^Scene [A-Z]$")
        self.assertEqual(plan.count, 2)

    def test_invalid_pattern_raises(self):
        with self.assertRaises(ValueError):
            split_on_pattern("x", "[unclosed")

    def test_literal_split_matches_whole_trimmed_line(self):
        text = "Preamble.\n\n----\n\nBody one.\n\n  ----  \n\nBody two.\n"
        plan = split_on_literal(text, "----")
        self.assertEqual(plan.strategy, "headings")
        self.assertEqual([c.title for c in plan.chapters], ["Chapter 1", "Chapter 2"])
        self.assertEqual([c.generated for c in plan.chapters], [True, True])
        self.assertEqual(plan.preamble, "Preamble.")
        self.assertEqual(plan.chapters[0].text, "Body one.")

    def test_literal_is_not_a_regex(self):
        # `+` and `.` are ordinary characters in literal mode.
        self.assertEqual(split_on_literal("+++ END +++\n\nBody.", "+++ END +++").count, 1)
        text = "a.b\n\nOne.\n\naXb\n\nTwo."
        self.assertEqual(split_on_literal(text, "a.b").count, 1)
        self.assertEqual(split_on_pattern(text, "a.b", min_chapters=1).count, 2)

    def test_literal_pattern_rejects_empty_and_multiline(self):
        self.assertEqual(literal_pattern("  ----  "), "----")
        for bad in ("", "   "):
            with self.assertRaisesRegex(ValueError, "empty"):
                literal_pattern(bad)
        with self.assertRaisesRegex(ValueError, "single line"):
            literal_pattern("a\nb")

    def test_explicit_patterns_need_one_match_but_auto_keeps_two(self):
        text = "Scene A\n\nOnly one scene.\n"
        self.assertEqual(split_on_pattern(text, "^Scene", min_chapters=1).count, 1)
        self.assertEqual(auto_split(text, pattern="^Scene").strategy, "headings")
        self.assertEqual(auto_split("第一章 唯一\n\n只有一章。").strategy, "none")
        self.assertEqual(split_on_pattern("第一章 唯一\n\n只有一章。").strategy, "none")


class PlanAndStageTests(TempWorkspace):
    def test_volume_subdirectories_are_scanned(self):
        from lib.layout import scan_work_dir

        work = self.tmp / "volwork"
        (work / "vol-1").mkdir(parents=True)
        (work / "vol-2").mkdir(parents=True)
        (work / "work.yaml").write_text("slug: volwork\ntitle: Vol Work\nkind: novel\n", encoding="utf-8")
        (work / "vol-1" / "001-a.md").write_text("# A\n\nOne.\n", encoding="utf-8")
        (work / "vol-2" / "001-b.md").write_text("# B\n\nTwo.\n", encoding="utf-8")
        (work / "media").mkdir()
        (work / "media" / "cover.png").write_bytes(b"x")
        source = scan_work_dir(work)
        self.assertEqual(len(source.chapters), 2)
        volumes = sorted((c.volume_num, c.number) for c in source.chapters)
        self.assertEqual(volumes, [(1, 1), (2, 1)])
        self.assertTrue(all(c.slug for c in source.chapters))

    def test_plan_yaml_round_trip_and_edits(self):
        write(self.raw / "novels" / "book" / "001-a.md", "# A\n\nBody.\n")
        write(self.raw / "articles" / "essay.md", "# Essay\n\n" + ("word " * 300) + "\n")
        report = discover(self.raw)
        plan = build_plan(report, self.stage)
        plan_path = self.tmp / "bootstrap-plan.yaml"
        plan_path.write_text(plan.to_yaml(), encoding="utf-8")

        loaded = load_plan(plan_path)
        self.assertEqual(len(loaded.works), len(plan.works))
        # Edit: disable one, retitle, add tags.
        loaded.works[0].enabled = False
        loaded.works[1].title = "Renamed Work"
        loaded.works[1].tags = ["edited", "later"]
        plan_path.write_text(loaded.to_yaml(), encoding="utf-8")
        again = load_plan(plan_path)
        self.assertFalse(again.works[0].enabled)
        self.assertEqual(again.works[1].title, "Renamed Work")
        self.assertEqual(again.works[1].tags, ["edited", "later"])

    def test_plan_split_literal_round_trip_implies_headings(self):
        plan_path = self.tmp / "bootstrap-plan.yaml"
        plan_path.write_text(
            "plan_version: 1\n"
            f"raw_dir: {self.raw}\n"
            f"stage_dir: {self.stage}\n"
            "works:\n"
            "  - key: work-001\n"
            "    slug: lit\n"
            "    title: Lit\n"
            "    kind: novel\n"
            "    status: completed\n"
            "    enabled: true\n"
            "    sources:\n"
            "      - various/a.md\n"
            '    split_literal: "----"\n',
            encoding="utf-8",
        )
        loaded = load_plan(plan_path)
        work = loaded.works[0]
        self.assertEqual(work.split_literal, "----")
        self.assertEqual(work.split_strategy, "headings")

        plan_path.write_text(loaded.to_yaml(), encoding="utf-8")
        text = plan_path.read_text(encoding="utf-8")
        self.assertIn('split_literal: "----"', text)
        self.assertIn("split_strategy: headings", text)
        self.assertEqual(load_plan(plan_path).works[0].split_literal, "----")

    def test_plan_rejects_both_split_pattern_and_literal(self):
        plan_path = self.tmp / "bootstrap-plan.yaml"
        plan_path.write_text(
            "plan_version: 1\nworks:\n  - slug: lit\n    title: Lit\n"
            '    split_pattern: "^----$"\n    split_literal: "----"\n',
            encoding="utf-8",
        )
        with self.assertRaisesRegex(CliError, "mutually exclusive"):
            load_plan(plan_path)

    def test_scan_split_literal_override_applies_to_single_file_works(self):
        write(self.raw / "various" / "a.md", "----\n\nOne.\n\n----\n\nTwo.\n")
        write(self.raw / "various" / "b.md", "# B\n\nJust one chapter.\n")
        plan = self.scan("--per-file", "--split-literal", "----")
        text = plan.read_text(encoding="utf-8")
        self.assertIn('split_literal: "----"', text)
        self.assertIn("split_strategy: headings", text)
        self.assertIn("title: Chapter 1", text.split("split_preview:", 1)[1])
        self.assertIn("matched no headings", text)

        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--stage", "--overwrite", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(list((self.stage / "a").glob("*.md"))), 2)

    def test_scan_split_pattern_override_recomputes_the_preview(self):
        write(
            self.raw / "various" / "a.md",
            "Intro.\n\n## Scene 1\n\nOne.\n\n## Scene 2\n\nTwo.\n",
        )
        plan = self.scan("--per-file", "--split-pattern", "^## Scene")
        text = plan.read_text(encoding="utf-8")
        self.assertIn('split_pattern: "^## Scene"', text)
        preview = text.split("split_preview:", 1)[1]
        self.assertIn("title: Scene 1", preview)
        self.assertIn("title: Scene 2", preview)

    def test_scan_rejects_split_pattern_and_literal_together(self):
        write(self.raw / "various" / "a.md", "Intro.\n\n----\n\nOne.\n")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(self.tmp / "bootstrap-plan.yaml"), "--state-dir", str(self.state_dir),
            "--split-pattern", "^Scene", "--split-literal", "----", "--quiet",
        ])
        self.assertEqual(proc.returncode, 2)
        self.assertIn("not allowed with", proc.stderr)

    def test_inline_media_links_are_rewritten_to_the_media_proxy(self):
        write(self.raw / "articles" / "pic.md", "# Pic\n\n![map](images/map.png)\n\nText.\n")
        (self.raw / "articles" / "images").mkdir(parents=True, exist_ok=True)
        (self.raw / "articles" / "images" / "map.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        plan = load_plan(plan_path)
        work = plan.works[0]
        self.assertIn("articles/images/map.png", work.media)
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--stage", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        body = next((self.stage / work.slug).glob("*.md")).read_text(encoding="utf-8")
        self.assertIn("/api/media/works/", body)
        self.assertIn("/media/map.png", body)
        self.assertTrue((self.stage / work.slug / "media" / "map.png").exists())

    def test_stage_writes_canonical_layout(self):
        write(self.raw / "novels" / "gate" / "001-a.md", "# A\n\nBody A.\n")
        write(self.raw / "novels" / "gate" / "002-b.md", "# B\n\nBody B.\n")
        write(self.raw / "novels" / "gate" / "cover.png", "fake")
        before = self.snapshot(self.raw)

        plan_path = self.tmp / "bootstrap-plan.yaml"
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)

        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--stage", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)

        work_dir = self.stage / "gate"
        self.assertTrue((work_dir / "work.yaml").exists())
        chapters = sorted(p.name for p in work_dir.glob("*.md"))
        self.assertEqual(chapters, ["001-a.md", "002-b.md"])
        meta = (work_dir / "work.yaml").read_text(encoding="utf-8")
        self.assertIn("slug: gate", meta)
        self.assertIn("kind: novel", meta)
        self.assertEqual(self.snapshot(self.raw), before, "the raw folder must be byte-identical")

    def test_scan_and_apply_leave_the_raw_folder_byte_identical(self):
        """The import path is read-only: no writes, no renames, no deletions."""
        write(self.raw / "novels" / "gate" / "001-a.md", "# A\r\n\r\nCRLF body.\r\n")
        write(self.raw / "novels" / "gate" / "002-b.md", "# B\n\nBody B.\n")
        write(self.raw / "novels" / "gate" / "cover.png", "fake")
        write(self.raw / "loose.md", "# Loose\n\ntext\n")
        before = self.snapshot(self.raw)

        plan_path = self.tmp / "bootstrap-plan.yaml"
        for extra in (["--force-plan", "--quiet"], ["--stage", "--quiet"]):
            proc = run_cli([
                "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
                "--plan", str(plan_path), "--state-dir", str(self.state_dir),
                "--out-dir", str(self.out), *extra,
            ])
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(self.snapshot(self.raw), before)

    def test_refuses_to_stage_inside_the_raw_folder(self):
        write(self.raw / "novels" / "gate" / "001-a.md", "# A\n\nBody A.\n")
        for stage_dir in (self.raw, self.raw / "_stage"):
            proc = run_cli([
                "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(stage_dir),
                "--plan", str(self.tmp / "p.yaml"), "--state-dir", str(self.state_dir),
                "--force-plan", "--quiet",
            ])
            self.assertNotEqual(proc.returncode, 0, stage_dir)
            self.assertIn("read-only", (proc.stderr + proc.stdout).lower())
        self.assertEqual(list(self.raw.rglob("work.yaml")), [])

    def test_refuses_to_write_plan_inside_the_raw_folder(self):
        write(self.raw / "novels" / "gate" / "001-a.md", "# A\n\nBody A.\n")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(self.raw / "plan.yaml"), "--state-dir", str(self.state_dir),
            "--force-plan", "--quiet",
        ])
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse((self.raw / "plan.yaml").exists())

    def scan(self, *extra: str):
        plan_path = self.tmp / "bootstrap-plan.yaml"
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--force-plan", "--quiet", *extra,
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return plan_path

    def test_a_folder_holding_several_novels_is_one_work_by_default(self):
        # The documented default: files sharing a work root are chapters.
        for name in ("a.md", "b.md"):
            write(self.raw / "various" / name, f"# {name}\n\nBody.\n")
        plan = self.scan().read_text(encoding="utf-8")
        self.assertEqual(plan.count("sources:"), 1)

    def test_per_file_mode_makes_every_markdown_file_its_own_novel(self):
        files = {
            "gate.md": "# The Gate\n\n## Chapter 1\n\nOne.\n\n## Chapter 2\n\nTwo.\n",
            "salt.md": "# Salt Road\n\nChapter 1\n\nSalt.\n\nChapter 2\n\nRoad.\n",
            "notes.md": "just a short note\n",
        }
        for name, body in files.items():
            write(self.raw / "various" / name, body)
        plan_text = self.scan("--per-file").read_text(encoding="utf-8")
        self.assertIn("slug: gate", plan_text)
        self.assertIn("slug: salt", plan_text)
        self.assertIn("slug: notes", plan_text)
        self.assertEqual(plan_text.count("sources:"), 3)
        # Each work points at exactly one file.
        for name in files:
            self.assertEqual(plan_text.count(f"- various/{name}"), 1)

    def test_per_file_mode_uses_the_filename_as_the_novel_name(self):
        # The filename is what the owner curated; the first H1 is often a site
        # banner or "Chapter 1", so it must not override the name.
        write(self.raw / "various" / "The-Gate.md", "# A Different Heading\n\nBody.\n")
        write(self.raw / "various" / "07_Salt_Road.md", "# Salt\n\nBody.\n")
        write(
            self.raw / "various" / "market.md",
            "---\ntitle: Ignored Metadata\nauthor: A. Writer\n---\n\n# Whatever\n\nBody.\n",
        )
        plan_text = self.scan("--per-file").read_text(encoding="utf-8")
        self.assertIn("title: The Gate", plan_text)
        self.assertIn("title: Salt Road", plan_text)
        self.assertIn("title: Market", plan_text)
        self.assertNotIn("Ignored Metadata", plan_text)
        self.assertNotIn("A Different Heading", plan_text)
        # Author still comes from frontmatter.
        self.assertIn("A. Writer", plan_text)

    def test_per_file_mode_falls_back_when_the_filename_has_no_words(self):
        write(
            self.raw / "various" / "2024-01-02 12.00.00.md",
            "---\ntitle: Rescued From Metadata\n---\n\nBody.\n",
        )
        write(self.raw / "various" / "20240103.md", "# Rescued From Heading\n\nBody.\n")
        plan_text = self.scan("--per-file").read_text(encoding="utf-8")
        self.assertIn("Rescued From Metadata", plan_text)
        self.assertIn("Rescued From Heading", plan_text)

    def test_per_file_mode_splits_chapters_inside_one_file(self):
        write(
            self.raw / "various" / "gate.md",
            "# The Gate\n\n## Chapter 1\n\nOne.\n\n## Chapter 2\n\nTwo.\n\n## Chapter 3\n\nThree.\n",
        )
        plan_text = self.scan("--per-file").read_text(encoding="utf-8")
        self.assertIn("split_strategy: headings", plan_text)
        self.assertEqual(plan_text.count("title: Chapter"), 3)
        # The heading that just repeats the work title is not a chapter of its own.
        preview = plan_text.split("split_preview:", 1)[1]
        self.assertNotIn("title: The Gate", preview)
        # A file with chapters is a novel even when it is short.
        self.assertIn("kind: novel", plan_text)

    def test_per_file_splits_equals_banner_chapters(self):
        write(
            self.raw / "various" / "wife.md",
            "=====妻子的縫紉課 (1)=====\n\n縫紉機的聲音停了。\n\n"
            "=====妻子的縫紉課 (2)=====\n\n她抬起頭看著窗外。\n",
        )
        plan = self.scan("--per-file")
        self.assertIn("split_strategy: headings", plan.read_text(encoding="utf-8"))
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--stage", "--overwrite", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        chapters = sorted(p.name for p in (self.stage / "wife").glob("*.md"))
        self.assertEqual(len(chapters), 2, chapters)
        bodies = [(self.stage / "wife" / name).read_text(encoding="utf-8") for name in chapters]
        self.assertIn("縫紉機", bodies[0])
        self.assertIn("窗外", bodies[1])
        self.assertFalse(any("=====" in body for body in bodies))
        # `(1)` is the chapter count: stripped from the name, kept as the number.
        text = plan.read_text(encoding="utf-8")
        self.assertIn("title: 妻子的縫紉課", text)
        self.assertNotIn("妻子的縫紉課 (1)", text)

    def test_per_file_splits_headings_dressed_in_decoration(self):
        write(
            self.raw / "various" / "landlord.md",
            "**【房东的寝取游戏】（01）**\n\n第一段。\n\n"
            "**【房东的寝取游戏】（02）**\n\n第二段。\n\n"
            "- 【房东的寝取游戏】（03）\n\n第三段。\n",
        )
        plan = self.scan("--per-file")
        self.assertIn("split_strategy: headings", plan.read_text(encoding="utf-8"))
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--stage", "--overwrite", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        chapters = sorted(p.name for p in (self.stage / "landlord").glob("*.md"))
        self.assertEqual(len(chapters), 3, chapters)
        bodies = [(self.stage / "landlord" / name).read_text(encoding="utf-8") for name in chapters]
        self.assertIn("第一段", bodies[0])
        self.assertIn("第三段", bodies[2])
        self.assertFalse(any("【房东的寝取游戏】" in body for body in bodies))
        self.assertFalse(any("**" in body for body in bodies))

    def test_oversized_front_matter_is_split_instead_of_one_big_chapter(self):
        # A whole chapter can be mistaken for front matter when its heading is
        # unrecognised. It must not become a single over-limit D1 row.
        prefix = "這是前言。" * 6_000  # ~90 KB
        write(
            self.raw / "various" / "big.md",
            prefix + "\n\n【房东的寝取游戏】（01）\n\n正文一。\n\n"
            "【房东的寝取游戏】（02）\n\n正文二。\n",
        )
        plan = self.scan("--per-file")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--stage", "--overwrite", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        staged = list((self.stage / "big").glob("*.md"))
        self.assertGreater(len(staged), 3, [p.name for p in staged])
        for path in staged:
            size = len(path.read_text(encoding="utf-8").encode("utf-8"))
            self.assertLessEqual(size, 80_600, path.name)

    def test_per_file_mode_is_remembered_by_the_plan(self):
        write(self.raw / "various" / "a.md", "# A\n\n## One\n\nBody.\n\n## Two\n\nMore.\n")
        write(self.raw / "various" / "b.md", "# B\n\nBody.\n")
        plan = self.scan("--per-file")
        text = plan.read_text(encoding="utf-8")
        self.assertIn("per_file: true", text)
        # Follow-up --stage without the flag must reproduce the same grouping.
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan), "--state-dir", str(self.state_dir), "--stage", "--overwrite", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue((self.stage / "a" / "work.yaml").exists())
        self.assertTrue((self.stage / "b" / "work.yaml").exists())
        self.assertEqual(len(list((self.stage / "a").glob("*.md"))), 2)

    def test_per_file_mode_does_not_share_media_between_novels(self):
        write(self.raw / "various" / "a.md", "# A\n\nBody.\n")
        write(self.raw / "various" / "b.md", "# B\n\nBody.\n")
        write(self.raw / "various" / "a.png", "png")
        self.scan("--per-file")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(self.tmp / "bootstrap-plan.yaml"), "--state-dir", str(self.state_dir),
            "--stage", "--overwrite", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue((self.stage / "a" / "media" / "a.png").exists())
        self.assertFalse((self.stage / "b" / "media" / "a.png").exists())

    def test_plan_is_not_silently_overwritten(self):
        write(self.raw / "notes" / "n.md", "# N\n\nNote body.\n")
        plan_path = self.tmp / "bootstrap-plan.yaml"
        plan_path.write_text("# my careful edits\nplan_version: 1\nworks: []\n", encoding="utf-8")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--quiet",
        ])
        self.assertEqual(proc.returncode, 0)
        self.assertIn("my careful edits", plan_path.read_text(encoding="utf-8"), "plan must not be overwritten")


class BootstrapSqlTests(TempWorkspace):
    def _prepare(self, chapters: int = 3):
        for i in range(1, chapters + 1):
            write(self.raw / "novels" / "book" / f"{i:03d}-c{i}.md", f"# C{i}\n\nParagraph one of chapter {i}.\n\nParagraph two.\n")
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        return plan_path

    def test_full_apply_creates_verifiable_rows(self):
        plan_path = self._prepare(3)
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 1)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 3)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), 3)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), 3)
        active = self.one(
            "SELECT COUNT(*) FROM chapters WHERE active_version_id IS NOT NULL AND archived_at IS NULL"
        )[0]
        self.assertEqual(active, 3)
        self.assertEqual(len(self.search("Paragraph")), 3)
        # No transaction wrappers and every statement under the cap.
        sql_files = sorted((self.stage / "_sql").glob("batch_*.sql"))
        self.assertGreater(len(sql_files), 0)
        for path in sql_files:
            text = path.read_text(encoding="utf-8")
            self.assertNotRegex(text, r"(?im)^\s*(BEGIN|COMMIT)\b")
            for stmt in split_sql_statements(text):
                self.assertLess(utf8_len(stmt), MAX_STATEMENT_BYTES, f"statement too large in {path.name}")

    def test_batches_are_chunked_for_large_libraries(self):
        # 60 chapters x ~4 KB each forces multiple batches.
        for i in range(1, 61):
            write(
                self.raw / "novels" / "big" / f"{i:03d}-c{i}.md",
                f"# C{i}\n\n" + ("lorem ipsum dolor sit amet. " * 160),
            )
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        batches = sorted((self.stage / "_sql").glob("batch_*.sql"))
        self.assertGreater(len(batches), 1, "expected multiple batch files")
        for path in batches:
            self.assertLessEqual(path.stat().st_size, 80_000, f"{path.name} exceeded the batch budget")
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 60)

    def test_resume_skips_already_applied_batches(self):
        plan_path = self._prepare(3)
        args = [
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ]
        first = run_cli(args, env=self.env())
        self.assertEqual(first.returncode, 0, first.stderr)
        works_before = self.count("SELECT COUNT(*) FROM works")

        # Re-running should not duplicate rows and should report cached batches.
        second = run_cli(args, env=self.env())
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), works_before)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 3)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), 3)

    def test_resume_after_interruption(self):
        plan_path = self._prepare(2)
        # Emit and apply, then simulate a crash by marking batch 1 pending again
        # while the DB still holds the row -- the second run must not duplicate.
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        import sqlite3

        conn = sqlite3.connect(str(self.state_dir / "ingest_state.sqlite3"))
        conn.execute("UPDATE bootstrap_batches SET status = 'pending'")
        conn.commit()
        conn.close()
        log_before = len([l for l in self.logs() if l.get("kind") == "sql"])
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", "--resume", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 2)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), 2)
        self.assertGreater(len([l for l in self.logs() if l.get("kind") == "sql"]), 0)
        void = log_before  # keep linter honest

    def test_resume_after_failed_batch_reuses_checkpoints_without_details(self):
        """A `failed` run is resumable even if an older CLI wiped its details."""
        import sqlite3

        plan_path = self._prepare(3)
        args = [
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ]
        first = run_cli(args, env=self.env())
        self.assertEqual(first.returncode, 0, first.stderr)

        conn = sqlite3.connect(str(self.state_dir / "ingest_state.sqlite3"))
        run_id = conn.execute("SELECT id FROM runs ORDER BY started_at DESC LIMIT 1").fetchone()[0]
        # Simulate the old failure handler: status failed, details replaced with
        # just the error, and the batch that failed left unapplied.
        conn.execute(
            "UPDATE runs SET status = 'failed', details = ? WHERE id = ?",
            ('{"error": "wrangler crashed"}', run_id),
        )
        conn.execute(
            "UPDATE bootstrap_batches SET status = 'pending' WHERE run_id = ? AND batch_index >= 2",
            (run_id,),
        )
        conn.commit()
        conn.close()

        sql_before = len([l for l in self.logs() if l.get("kind") == "sql"])
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", "--resume", *self.wrangler_cmd(), "--json",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["run_id"], run_id)
        self.assertTrue(payload["resumed"], "a failed run must resume from its checkpoints")
        self.assertGreater(len([l for l in self.logs() if l.get("kind") == "sql"]), sql_before,
                           "pending batches should be replayed")
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 1)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 3)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), 3)

    def test_batch_replay_is_idempotent_for_auto_version(self):
        """One batch can be retried or re-applied without duplicating versions.

        A crashed Wrangler process may have committed a batch it never
        acknowledged; `--resume` replays it. The version insert skips when the
        newest version for that chapter already carries the identical hash.
        """
        plan_path = self._prepare(2)
        args = [
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ]
        first = run_cli(args, env=self.env())
        self.assertEqual(first.returncode, 0, first.stderr)
        before = self.count("SELECT COUNT(*) FROM chapter_versions")

        import sqlite3 as sq
        conn = sq.connect(str(self.state_dir / "ingest_state.sqlite3"))
        conn.execute("UPDATE bootstrap_batches SET status = 'pending'")
        conn.commit()
        conn.close()

        # Replaying every batch must not append duplicate versions.
        proc = run_cli(args + ["--resume"], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), before)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 2)

    def test_crashed_batch_retries_once_then_succeeds(self):
        """A native crash (0xC0000409, or 9 after POSIX truncation) is retried."""
        from lib.state import IngestState
        from lib.util import new_run_id
        from lib.wrangler import Wrangler

        run_id = new_run_id("test")
        state = IngestState(self.state_dir / "ingest_state.sqlite3")
        state.begin_run(run_id, "bootstrap")
        path = self.out / "batch_001.sql"
        path.write_text("-- noop\n", encoding="utf-8")
        state.register_batch(run_id, 1, path.name, path.stat().st_size)

        from lib.bootstrap import apply_batches
        import unittest.mock as mock
        for crash_code in (3221226505, 9, -11):
            attempts: list[int] = []
            def crashing(args, cwd, attempts=attempts, code=crash_code):
                attempts.append(1)
                if len(attempts) < 2:
                    return code, "", "wrangler died"
                return 0, "", ""

            state.mark_batch(run_id, 1, "pending")
            with mock.patch("lib.bootstrap.time.sleep"):
                result = apply_batches(
                    Wrangler(bin="fake", db="library", cwd=self.tmp, runner=crashing),
                    [path], state=state, run_id=run_id, progress=False,
                )
            self.assertEqual(len(attempts), 2, f"exit {crash_code} should be retried once")
            self.assertEqual(result.applied, 1)
        state.close()

    def test_sql_error_is_not_retried(self):
        from lib.state import IngestState
        from lib.util import new_run_id
        from lib.wrangler import Wrangler
        from lib.util import CliError

        run_id = new_run_id("test")
        state = IngestState(self.state_dir / "ingest_state.sqlite3")
        state.begin_run(run_id, "bootstrap")
        path = self.out / "batch_001.sql"
        path.write_text("-- noop\n", encoding="utf-8")
        state.register_batch(run_id, 1, path.name, path.stat().st_size)

        attempts = []
        def rejected(args, cwd):
            attempts.append(1)
            return 1, "", "SQLITE_ERROR: no such table"

        from lib.bootstrap import apply_batches
        with self.assertRaises(CliError):
            apply_batches(
                Wrangler(bin="fake", db="library", cwd=self.tmp, runner=rejected),
                [path], state=state, run_id=run_id, progress=False,
            )
        state.close()
        self.assertEqual(len(attempts), 1, "a rejected statement must fail fast")

    def test_apply_batches_honours_checkpoints(self):
        from lib.state import IngestState
        from lib.util import new_run_id
        from lib.wrangler import Wrangler

        run_id = new_run_id("test")
        state = IngestState(self.state_dir / "ingest_state.sqlite3")
        state.begin_run(run_id, "bootstrap")
        paths = []
        for i in range(1, 4):
            p = self.out / f"batch_{i:03d}.sql"
            p.write_text("-- noop\n", encoding="utf-8")
            paths.append(p)
            state.register_batch(run_id, i, p.name, p.stat().st_size)
        state.mark_batch(run_id, 1, "applied")

        calls = []
        def runner(args, cwd):
            calls.append(list(args))
            return 0, "", ""

        wrangler = Wrangler(bin="fake", db="library", cwd=self.tmp, runner=runner)
        from lib.bootstrap import apply_batches
        result = apply_batches(wrangler, paths, state=state, run_id=run_id, progress=False)
        state.close()
        self.assertEqual(result.skipped, 1)
        self.assertEqual(result.applied, 2)
        self.assertEqual(len(calls), 2)
        self.assertTrue(all("batch_002.sql" in " ".join(c) or "batch_003.sql" in " ".join(c) for c in calls))

    def test_resume_reuses_emitted_batches(self):
        # Enough chapters to guarantee >1 batch.
        for i in range(1, 41):
            write(
                self.raw / "novels" / "big" / f"{i:03d}-c{i}.md",
                f"# C{i}\n\n" + ("lorem ipsum dolor sit amet. " * 120),
            )
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        args = [
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ]
        first = run_cli(args, env=self.env())
        self.assertEqual(first.returncode, 0, first.stderr)

        import sqlite3 as sq
        state_path = self.state_dir / "ingest_state.sqlite3"
        conn = sq.connect(str(state_path))
        conn.execute("UPDATE runs SET status = 'interrupted'")
        conn.execute("UPDATE bootstrap_batches SET status = 'pending' WHERE batch_index = 1")
        conn.commit()
        run_id = conn.execute("SELECT id FROM runs ORDER BY started_at DESC LIMIT 1").fetchone()[0]
        conn.close()

        second = run_cli(args + ["--resume", "--json"], env=self.env())
        self.assertEqual(second.returncode, 0, second.stderr)
        import json as js
        payload = js.loads(second.stdout[second.stdout.index("{"):])
        self.assertTrue(payload.get("resumed"), payload)
        self.assertEqual(payload.get("run_id"), run_id)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 40)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapter_versions"), 40)

    def test_plan_records_oversized_decisions_and_honors_r2_action(self):
        write(self.raw / "articles" / "big.md", "# One\n\n" + ("word " * 18_000) + "\n\n# Two\n\nEnd.\n")
        plan_path = self.tmp / "bootstrap-plan.yaml"
        proc = run_cli([
            "bootstrap", "--scan", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        plan = load_plan(plan_path)
        work = plan.works[0]
        self.assertTrue(work.oversized, "plan should list oversized source decisions")
        self.assertTrue(work.split_preview, "plan should preview the proposed split")
        self.assertEqual(work.oversized[0]["action"], "split")

        # The user edits the plan to send the oversized source to R2 whole.
        work.oversized[0]["action"] = "r2"
        plan_path.write_text(plan.to_yaml(), encoding="utf-8")
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", "--r2-bucket", "test-media",
            *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters"), 1)
        row = self.one("SELECT storage_mode FROM chapter_versions")[0]
        self.assertEqual(row, "r2")

    def test_apply_creates_the_schema_on_an_empty_database(self):
        self.db.close()
        self.db_path.unlink()
        self.db_path.touch()
        plan_path = self._prepare(2)
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(self.count("SELECT COUNT(*) FROM works"), 1)
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), 2)
        sql = self.one("SELECT sql FROM sqlite_master WHERE name='chapters_fts'")[0]
        self.assertIn("trigram", sql)

    def test_schema_application_strips_the_sqlite_only_foreign_keys_pragma(self):
        from lib.bootstrap import apply_schema
        from lib.wrangler import Wrangler

        captured = {"commands": []}

        def runner(args, cwd):
            if "--file" in args:
                path = args[args.index("--file") + 1]
                captured["sql"] = Path(path).read_text(encoding="utf-8")
                return 0, "", ""
            # The idempotent column pass probes pragma_table_info first. Report
            # every post-release column as present so no ALTER is emitted.
            sql = args[args.index("--command") + 1]
            captured["commands"].append(sql)
            present = {
                "works": [
                    "id", "slug", "title", "lang", "origin", "favorite",
                    "source_url", "source_adapter", "last_follow_at", "follow_error",
                ],
                "work_tags": ["work_id", "tag_id", "from_cli", "from_web"],
                "chapters": ["id", "work_id", "slug", "title", "source_url"],
            }
            for table, columns in present.items():
                if sql.startswith(f"PRAGMA table_info({table})"):
                    rows = [{"name": column} for column in columns]
                    return 0, json.dumps([{"results": rows, "success": True}]), ""
            return 0, json.dumps([{"results": [], "success": True}]), ""

        wrangler = Wrangler(bin="fake", db="library", cwd=self.tmp, runner=runner)
        apply_schema(wrangler, Path(__file__).resolve().parents[2] / "schema.sql")
        self.assertNotIn("PRAGMA foreign_keys = ON", captured["sql"])
        self.assertIn("D1 enforces foreign keys implicitly", captured["sql"])
        self.assertIn("CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts", captured["sql"])
        self.assertFalse(
            any("ALTER TABLE" in command for command in captured["commands"]),
            "an already-migrated database must not be altered again",
        )

    def test_fts_tokenizer_is_configurable_for_a_fresh_database(self):
        self.db.close()
        self.db_path.unlink()
        self.db_path.touch()
        plan_path = self._prepare(1)
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", "--fts-tokenizer", "porter unicode61",
            *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        sql = self.one("SELECT sql FROM sqlite_master WHERE name='chapters_fts'")[0]
        self.assertIn("porter unicode61", sql)

    def test_rerunning_bootstrap_does_not_roll_back_ingested_edits(self):
        plan_path = self._prepare(2)
        args = [
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ]
        first = run_cli(args, env=self.env())
        self.assertEqual(first.returncode, 0, first.stderr)

        # Edit the staged chapter and ingest it (v2), then re-run bootstrap.
        target = self.stage / "book"
        chapter = target / "001-c1.md"
        chapter.write_text("# Changed\n\nA newer revision with freshword.\n", encoding="utf-8")
        proc = run_cli([
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr)

        rerun = run_cli(args, env=self.env())
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        active = self.one(
            """SELECT cv.version_num FROM chapters c JOIN chapter_versions cv ON cv.id = c.active_version_id
               WHERE c.work_id = (SELECT id FROM works WHERE slug = 'book') AND c.slug LIKE '001-%'"""
        )
        self.assertEqual(active[0], 2, "bootstrap must not reactivate v1")
        self.assertEqual(len(self.search("freshword")), 1)
        self.assertEqual(len(self.search("of chapter 1")), 0)

    def test_oversized_chapter_requires_spillover_or_fails_cleanly(self):
        big = "# Big\n\n" + ("word " * 40_000)  # ~200 KB
        write(self.raw / "articles" / "big.md", big)
        plan_path = self.tmp / "bootstrap-plan.yaml"
        plan = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        self.assertEqual(plan.returncode, 0, plan.stderr)
        # Force a single-chapter plan so the >80 KB row is unavoidable.
        text = plan_path.read_text(encoding="utf-8")
        text = text.replace("split_strategy: size", "split_strategy: none")
        plan_path.write_text(text, encoding="utf-8")

        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("80000", proc.stderr)

    def test_oversized_heading_chapter_is_split_into_parts(self):
        big_body = "lorem ipsum dolor sit amet. " * 5000  # ~135 KB
        write(self.raw / "novels" / "long" / "book.md", "# One\n\n" + big_body + "\n\n# Two\n\nShort ending.\n")
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        rows = self.db.execute("SELECT length(body_text) FROM chapter_versions").fetchall()
        self.assertGreaterEqual(len(rows), 3, "the oversized chapter should be split")
        self.assertTrue(all(int(r[0]) < 80_000 for r in rows))
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), len(rows))

    def test_r2_spillover_stores_body_outside_d1(self):
        big = "# Big\n\nuniquebigtoken " + ("word " * 20_000)  # ~100 KB body, over the inline limit
        write(self.raw / "articles" / "big.md", big)
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        text = plan_path.read_text(encoding="utf-8").replace("split_strategy: size", "split_strategy: none")
        plan_path.write_text(text, encoding="utf-8")

        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", "--r2-spillover", "--r2-bucket", "test-media",
            *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        mode = self.one("SELECT storage_mode, r2_key, body_text FROM chapter_versions")[0:3]
        self.assertEqual(mode[0], "r2")
        self.assertTrue(mode[1].startswith("chapters/"))
        self.assertIsNone(mode[2])
        uploads = [l for l in self.logs() if l.get("kind") == "r2"]
        keys = sorted(str(l["target"]).split("test-media/", 1)[1] for l in uploads)
        # Two objects: the oversized chapter body, and the cover drawn because the
        # work arrived without a cover file.
        self.assertEqual(len(keys), 2)
        self.assertTrue(any(key.startswith("chapters/") for key in keys), keys)
        self.assertTrue(any(key.startswith("covers/") and key.endswith(".svg") for key in keys), keys)
        self.assertTrue(Path(self.r2_dir, "test-media", mode[1]).exists())
        # R2-backed chapters are still searchable through their leading excerpt.
        self.assertEqual(self.count("SELECT COUNT(*) FROM chapters_fts"), 1)
        self.assertEqual(len(self.search("uniquebigtoken")), 1)


class SplitFixtureTests(unittest.TestCase):
    """The same fixture file drives tests/worker/split.test.js."""

    @classmethod
    def setUpClass(cls):
        path = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "split-cases.json"
        cls.cases = json.loads(path.read_text(encoding="utf-8"))["cases"]

    def test_fixtures(self):
        for case in self.cases:
            with self.subTest(case=case["name"]):
                max_bytes = case["options"].get("maxBytes", CHAPTER_INLINE_LIMIT_BYTES)
                plan = auto_split(case["text"], max_bytes=max_bytes)
                self.assertEqual(plan.strategy, case["expected"]["strategy"])
                self.assertEqual([c.title for c in plan.chapters], case["expected"]["titles"])
                self.assertEqual([c.number for c in plan.chapters], case["expected"]["numbers"])
                self.assertEqual(plan.preamble, case["expected"]["preamble"])

    def test_heading_families_cover_language_variants(self):
        for text, titles in [
            ("第一話 始まり\n\n本文。\n\n第二話 続き\n\n本文。", ["第一話 始まり", "第二話 続き"]),
            ("第一幕 出会い\n\n本文。\n\n第二幕 別れ\n\n本文。", ["第一幕 出会い", "第二幕 別れ"]),
            ("第一巻 旅立ち\n\n本文。\n\n第二巻 帰還\n\n本文。", ["第一巻 旅立ち", "第二巻 帰還"]),
        ]:
            plan = split_on_pattern(text)
            self.assertEqual(plan.strategy, "headings")
            self.assertEqual([c.title for c in plan.chapters], titles)

    def test_bare_front_and_back_matter_headings(self):
        plan = split_on_pattern("序章\n\n前書き。\n\n終章\n\n後書き。")
        self.assertEqual(plan.strategy, "headings")
        self.assertEqual([c.title for c in plan.chapters], ["序章", "終章"])


class SplitCustomFixtureTests(unittest.TestCase):
    """The same fixture file drives tests/worker/split.test.js."""

    @classmethod
    def setUpClass(cls):
        path = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "split-custom-cases.json"
        cls.cases = json.loads(path.read_text(encoding="utf-8"))["cases"]

    def test_fixtures(self):
        for case in self.cases:
            with self.subTest(case=case["name"]):
                expected = case["expected"]
                if expected.get("error"):
                    with self.assertRaises(ValueError):
                        split_on_pattern(case["text"], case["value"], min_chapters=1)
                    continue
                plan = (
                    split_on_literal(case["text"], case["value"], min_chapters=1)
                    if case["mode"] == "literal"
                    else split_on_pattern(case["text"], case["value"], min_chapters=1)
                )
                self.assertEqual(plan.strategy, expected["strategy"])
                self.assertEqual([c.title for c in plan.chapters], expected["titles"])
                self.assertEqual([c.generated for c in plan.chapters], expected["generated"])
                self.assertEqual(plan.preamble, expected["preamble"])
                if expected.get("warning"):
                    self.assertIn(expected["warning"], plan.warnings)


class SchemaTests(TempWorkspace):
    def test_schema_has_no_transaction_wrappers_and_expected_tables(self):
        sql = (Path(__file__).resolve().parents[2] / "schema.sql").read_text(encoding="utf-8")
        self.assertNotRegex(sql, r"(?im)^\s*(BEGIN|COMMIT)\b")
        for table in (
            "works", "collections", "collection_works", "tags", "work_tags", "chapters",
            "chapter_versions", "reading_progress", "bookmarks", "chapters_fts", "work_covers",
            "paragraph_illustrations",
        ):
            self.assertIn(
                f"CREATE TABLE IF NOT EXISTS {table}",
                sql.replace("CREATE VIRTUAL TABLE IF NOT EXISTS", "CREATE TABLE IF NOT EXISTS"),
            )
        for index in (
            "idx_work_tags_tag", "idx_chapters_work_order", "idx_versions_chapter_hash",
            "idx_bookmarks_recent", "idx_works_favorite_id", "idx_work_covers_work",
        ):
            self.assertIn(index, sql)

    def test_migrations_and_schema_describe_the_same_database(self):
        import re
        import sqlite3

        root = Path(__file__).resolve().parents[2]
        schema = (root / "schema.sql").read_text(encoding="utf-8")
        # Root schema keeps the pragma for local SQLite; D1 rejects it under
        # `d1 migrations apply`, so the migrations omit it.
        self.assertRegex(schema, r"(?im)^\s*PRAGMA\s+foreign_keys\s*=\s*ON\s*;")

        migrated = sqlite3.connect(":memory:")
        paths = sorted((root / "migrations").glob("*.sql"))
        self.assertTrue(paths, "no migrations found")
        for path in paths:
            text = path.read_text(encoding="utf-8")
            self.assertNotRegex(text, r"(?im)^\s*PRAGMA\s+foreign_keys", path.name)
            self.assertNotRegex(text, r"(?im)^\s*(BEGIN|COMMIT)\b", path.name)
            migrated.executescript(text)

        fresh = sqlite3.connect(":memory:")
        fresh.executescript(schema)

        def shape(conn):
            tables = [
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
                )
            ]
            # Full pragma_table_info detail per column, keyed by name: migration
            # ALTERs append columns at the end, so physical order legitimately
            # differs from a fresh CREATE. (type, notnull, dflt_value, pk) is
            # the part that must match.
            columns = {
                table: {
                    str(row[1]): (row[2], int(row[3]), row[4], int(row[5]))
                    for row in conn.execute(f"PRAGMA table_info({table})")
                }
                for table in tables
            }
            indexes = {}
            for table in tables:
                for row in conn.execute(f"PRAGMA index_list({table})"):
                    # (unique, partial) per index; names must match too.
                    indexes[(table, str(row[1]))] = (int(row[2]), int(row[4]))
            for name, sql in conn.execute("SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL"):
                indexes[(None, name)] = re.sub(r"\s+", " ", sql or "").strip().lower()
            return columns, indexes

        self.assertEqual(
            shape(migrated),
            shape(fresh),
            "schema.sql has drifted from the applied migrations (build both and compare)",
        )

        # Guard against both halves drifting together in the same edit.
        works_columns = {row[1] for row in fresh.execute("PRAGMA table_info(works)")}
        work_tags_columns = {row[1] for row in fresh.execute("PRAGMA table_info(work_tags)")}
        chapters_columns = {row[1] for row in fresh.execute("PRAGMA table_info(chapters)")}
        self.assertIn("lang", works_columns)
        self.assertIn("origin", works_columns)
        self.assertIn("favorite", works_columns)
        self.assertIn("from_cli", work_tags_columns)
        self.assertIn("from_web", work_tags_columns)
        # The provenance columns from migration 0004 are what URL-follow will read.
        for column in ("source_url", "source_adapter", "last_follow_at", "follow_error"):
            self.assertIn(column, works_columns)
        self.assertIn("source_url", chapters_columns)
