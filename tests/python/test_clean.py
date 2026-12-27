"""Tests for the cleaner module."""

from __future__ import annotations

import unittest

from tests.python.helpers import ROOT  # noqa: F401  (puts `scripts/` on sys.path)

from lib.clean import (
    CONSENT_MAX_JUNK_LINE_CHARS,
    MAX_JUNK_LINE_CHARS,
    REPEATED_LINE_MAX_CHARS,
    REPEATED_LINE_MIN_COUNT,
    clean_text,
    drop_junk_lines,
    strip_invisibles,
)


class TestStripInvisibles(unittest.TestCase):
    def test_zwsp_removed(self):
        text = "第\u200b一\u200c章\u200d \u2060text\ufeff here"
        self.assertEqual(strip_invisibles(text), "第一章 text here")

    def test_soft_hyphen_removed(self):
        self.assertEqual(strip_invisibles("ab\u00adcd"), "abcd")

    def test_bidi_controls_removed(self):
        text = "\u202atest\u202e"
        self.assertEqual(strip_invisibles(text), "test")

    def test_newline_preserved(self):
        self.assertEqual(strip_invisibles("a\nb"), "a\nb")

    def test_tab_preserved(self):
        self.assertEqual(strip_invisibles("a\tb"), "a\tb")


class TestDropJunkLines(unittest.TestCase):
    def test_cn_nav_dropped(self):
        text = "正文内容\n上一章 | 下一章\n更多内容"
        result = drop_junk_lines(text)
        self.assertEqual(result.text, "正文内容\n更多内容")
        self.assertEqual(len(result.dropped), 1)

    def test_en_nav_dropped(self):
        text = "Some text here.\nPrevious Chapter\nMore text."
        result = drop_junk_lines(text)
        self.assertEqual(result.text, "Some text here.\nMore text.")
        self.assertIn("Previous Chapter", result.dropped)

    def test_end_marker_dropped(self):
        text = "Chapter content here.\n（本章完）\n"
        result = drop_junk_lines(text)
        self.assertEqual(result.text, "Chapter content here.\n")

    def test_watermark_dropped(self):
        text = "Great story here.\n请访问 example.com 记住收藏\nMore."
        result = drop_junk_lines(text)
        self.assertEqual(result.text, "Great story here.\nMore.")

    def test_repeated_line_dropped(self):
        text = "Line one\nSite Header\nLine two\nSite Header\nLine three\nSite Header\nLine four"
        result = drop_junk_lines(text)
        self.assertEqual(result.text, "Line one\nLine two\nLine three\nLine four")

    def test_heading_never_dropped(self):
        text = "第1章 开始\n正文内容"
        result = drop_junk_lines(text)
        self.assertEqual(result.text, text)

    def test_long_line_kept(self):
        text = "Short line\n" + "x" * 121 + "\nAnother"
        result = drop_junk_lines(text)
        self.assertEqual(len(result.dropped), 0)

    def test_blank_line_kept(self):
        text = "Line one\n\n   \nLine two"
        result = drop_junk_lines(text)
        self.assertEqual(result.text, text)


class TestCookieConsentLines(unittest.TestCase):
    """One-off cookie-consent banners must not survive into a stored chapter."""

    BANNER_EN = "We use cookies to ensure you get the best experience on our website."
    BANNER_CN = "本网站使用Cookies，继续浏览即表示您同意我们使用Cookies。"
    PROSE_EN = "She baked cookies for the children after school."
    PROSE_CN = "她烤了cookies当点心，孩子们都很开心。"

    def assert_drops(self, line):
        result = drop_junk_lines("Body line.\n" + line + "\nBody line two.")
        self.assertEqual(result.dropped, [line], line)
        self.assertEqual(result.warnings, [f"removed junk line: {line}"])

    def assert_keeps(self, line):
        result = drop_junk_lines("Body line.\n" + line + "\nBody line two.")
        self.assertEqual(result.dropped, [], line)

    def test_en_banner_dropped(self):
        self.assert_drops(self.BANNER_EN)

    def test_cn_banner_dropped(self):
        self.assert_drops(self.BANNER_CN)

    def test_consent_vocabulary_dropped(self):
        for line in [
            "This site uses cookies to improve your browsing experience.",
            "By continuing to browse this site you agree to our use of cookies.",
            "By using this website, you consent to our cookies.",
            "我们使用Cookie来分析流量。",
        ]:
            self.assert_drops(line)

    def test_short_imperative_dropped(self):
        for line in [
            "Accept all cookies",
            "Cookie settings",
            "Cookie preferences",
            "接受所有Cookies",
            "Cookie 偏好",
            "· Accept all cookies ·",
        ]:
            self.assert_drops(line)

    def test_prose_mentioning_cookies_survives(self):
        for line in [
            self.PROSE_EN,
            self.PROSE_CN,
            "He accepted cookies from the stranger at the door.",
            "Cookies are delicious with milk.",
            "By using the oven, she made cookies for everyone.",
        ]:
            self.assert_keeps(line)

    def test_consent_banner_is_exempt_from_the_length_cap(self):
        # The banner is one long paragraph, so MAX_JUNK_LINE_CHARS cannot guard
        # it; the anchored pattern plus the cookie token has to.
        banner = ("We use cookies to ensure you get the best experience on our website. "
                  "By continuing to browse this site you agree to our use of cookies.")
        prose = ("She baked cookies for the children on a rainy afternoon, then read them a story "
                 "about a lonely lighthouse keeper who had never once thought about cookies.")
        self.assertGreater(len(banner), MAX_JUNK_LINE_CHARS)
        self.assertGreater(len(prose), MAX_JUNK_LINE_CHARS)
        self.assert_drops(banner)
        self.assert_keeps(prose)

    def test_cap_exemption_is_bounded(self):
        line = "We use cookies " + "x" * (CONSENT_MAX_JUNK_LINE_CHARS - 14 + 1)
        self.assertGreater(len(line), CONSENT_MAX_JUNK_LINE_CHARS)
        self.assert_keeps(line)

    def test_heading_still_never_dropped(self):
        heading = "Chapter 5: We Use Cookies to Spy on You"
        self.assertEqual(drop_junk_lines(heading).dropped, [])

    def test_repeated_consent_line_dropped_once(self):
        text = "Body\n" + self.BANNER_CN + "\nBody two\n" + self.BANNER_CN + "\nBody three"
        result = drop_junk_lines(text)
        self.assertEqual(result.dropped, [self.BANNER_CN])


class TestCleanText(unittest.TestCase):
    def test_strip_invisibles_always_runs(self):
        text = "a\u200bb"
        result = clean_text(text, drop_junk=False)
        self.assertEqual(result.text, "ab")

    def test_drop_junk_false_disables_junk(self):
        text = "正文\n上一章\n"
        result = clean_text(text, drop_junk=False)
        self.assertEqual(result.text, text)

    def test_warnings_contain_dropped_lines(self):
        text = "正文\n上一章\n"
        result = clean_text(text, drop_junk=True)
        self.assertEqual(len(result.warnings), 1)

    def test_constants_exported(self):
        self.assertEqual(MAX_JUNK_LINE_CHARS, 120)
        self.assertEqual(REPEATED_LINE_MAX_CHARS, 80)
        self.assertEqual(REPEATED_LINE_MIN_COUNT, 3)
        self.assertGreater(CONSENT_MAX_JUNK_LINE_CHARS, MAX_JUNK_LINE_CHARS)


if __name__ == "__main__":
    unittest.main()
