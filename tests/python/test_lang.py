"""Language detection: the fixture file is the contract shared with the UI/Worker."""

from __future__ import annotations

import json
import unittest

from tests.python.helpers import ROOT  # noqa: F401  (puts scripts/ on sys.path)

from lib.lang import detect_lang, normalize_lang

CASES = json.loads((ROOT / "tests" / "fixtures" / "lang-cases.json").read_text(encoding="utf-8"))["cases"]


class LangTests(unittest.TestCase):
    def test_fixtures(self):
        for case in CASES:
            with self.subTest(case=case["note"]):
                self.assertEqual(detect_lang(case["text"]), case["lang"])

    def test_empty_and_none(self):
        self.assertIsNone(detect_lang(""))
        self.assertIsNone(detect_lang(None))

    def test_kana_wins_even_in_latin_text(self):
        self.assertEqual(detect_lang("chapter one の prologue"), "ja")

    def test_stray_kana_in_chinese_prose_stays_chinese(self):
        novel = "他回过头来，看见门外站着一个穿着青色长衫的人，手里拿着一封书信。の"
        self.assertEqual(detect_lang(novel), "zh-Hans")
        # ・ is kana-block punctuation, not kana prose.
        self.assertEqual(detect_lang("第一卷・序章・终章，故事从这里开始。"), "zh-Hans")
        self.assertEqual(detect_lang("田中・美咲の日记里写着：这个人从小在长野长大。"), "zh-Hans")

    def test_kana_heavy_japanese_still_wins(self):
        self.assertEqual(detect_lang("政府は新しい政策を発表した。"), "ja")
        self.assertEqual(detect_lang("第三章　彼女は窓の外を見ていた"), "ja")

    def test_latin_dominant_text_is_not_cjk(self):
        text = "A long English sentence with one 中 in it, which is only one letter out of eighty or so."
        self.assertIsNone(detect_lang(text))

    def test_marker_majority(self):
        self.assertEqual(detect_lang("這場比賽我們赢了"), "zh-Hant")
        self.assertEqual(detect_lang("这场比赛我们赢了"), "zh-Hans")

    def test_normalize_lang(self):
        self.assertEqual(normalize_lang("zh_Hant"), "zh-Hant")
        self.assertEqual(normalize_lang("ZH-TW"), "zh-Hant")
        self.assertEqual(normalize_lang("ja-JP"), "ja")
        self.assertEqual(normalize_lang("zh-CN"), "zh-Hans")
        self.assertIsNone(normalize_lang(""))
        self.assertIsNone(normalize_lang("ko"))
        self.assertIsNone(normalize_lang(None))


if __name__ == "__main__":
    unittest.main()
