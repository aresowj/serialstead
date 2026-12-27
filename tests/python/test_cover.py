"""Tests for the procedural cover generator shared with the Worker.

The digests come from tests/fixtures/cover-cases.json, the same file
tests/worker/parity.test.js pins the TypeScript port against.
"""

from __future__ import annotations

import hashlib
import json
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from tests.python.helpers import ROOT  # noqa: F401  (puts `scripts/` on sys.path)

from lib.cover import (
    COVER_HEIGHT,
    COVER_WIDTH,
    cover_bytes,
    cover_key,
    generate_cover_svg,
    is_generated_cover,
    random_cover_seed,
    render_cover_svg,
    wrap_lines,
)

CASES = json.loads(
    (ROOT / "tests" / "fixtures" / "cover-cases.json").read_text(encoding="utf-8")
)["cases"]


def render(case: dict) -> str:
    return render_cover_svg(
        cover_bytes(case["seed"]),
        title=case["title"],
        author=case["author"],
        kind=case["kind"],
    )


class TestGoldenCovers(unittest.TestCase):
    def test_fixture_digests(self):
        for case in CASES:
            with self.subTest(case["name"]):
                svg = render(case)
                self.assertEqual(hashlib.sha256(svg.encode("utf-8")).hexdigest(), case["digest"])
                self.assertEqual(len(svg.encode("utf-8")), case["bytes"])

    def test_all_schemes_are_pinned(self):
        self.assertEqual(sorted({case["scheme"] for case in CASES}), [0, 1, 2, 3, 4])

    def test_generate_matches_render(self):
        case = CASES[0]
        self.assertEqual(
            generate_cover_svg(case["seed"], title=case["title"], author=case["author"], kind=case["kind"]),
            render(case),
        )

    def test_same_seed_is_stable(self):
        first = generate_cover_svg("stable", title="Stable", author="A", kind="novel")
        self.assertEqual(first, generate_cover_svg("stable", title="Stable", author="A", kind="novel"))

    def test_short_byte_pool_is_refused(self):
        with self.assertRaises(ValueError):
            render_cover_svg(b"\x00" * 63, title="x")


class TestArtwork(unittest.TestCase):
    def test_svg_parses_and_stays_local(self):
        for case in CASES:
            with self.subTest(case["name"]):
                root = ET.fromstring(render(case))
                self.assertEqual(root.tag, "{http://www.w3.org/2000/svg}svg")
                self.assertEqual(root.get("viewBox"), f"0 0 {COVER_WIDTH} {COVER_HEIGHT}")
                text = "".join(node.text or "" for node in root.iter())
                self.assertNotIn("http://", text)

    def test_ids_are_unique_within_one_cover(self):
        svg = render(CASES[0])
        ids = [chunk.split('"')[1] for chunk in svg.split('id="')[1:]]
        self.assertEqual(len(ids), len(set(ids)))

    def test_opacity_values_are_plain_fixed_point(self):
        # No locale decimal commas, no exponent notation: the strings must be
        # identical in both ports, so they are literals, never formatted floats.
        svg = render(CASES[0])
        values = [chunk.split('"')[0] for chunk in svg.split('opacity="')[1:]]
        self.assertGreater(len(values), 3)
        for value in values:
            self.assertRegex(value, r"^(0|1|0?\.\d{1,2})$")
            self.assertTrue(0.0 <= float(value) <= 1.0)

    def test_kind_label_matches_work_kind(self):
        self.assertIn(">ARTICLE<", generate_cover_svg("s", title="A", kind="article"))
        self.assertIn(">NOTE<", generate_cover_svg("s", title="A", kind="note"))
        self.assertIn(">LIBRARY<", generate_cover_svg("s", title="A", kind=None))
        self.assertIn(">LIBRARY<", generate_cover_svg("s", title="A", kind="wat"))


class TestText(unittest.TestCase):
    def test_latin_words_wrap_at_spaces(self):
        self.assertEqual(
            wrap_lines("The Hitchhiker's Guide to the Galaxy", 14, 4),
            ["The", "Hitchhiker's", "Guide to the", "Galaxy"],
        )

    def test_cjk_is_hard_chunked(self):
        self.assertEqual(
            wrap_lines("大世界之树丛中的漫长旅途与不归的旅人", 14, 4),
            ["大世界之树丛中的漫长旅途与不", "归的旅人"],
        )

    def test_overflow_is_ellipsised(self):
        self.assertEqual(wrap_lines("a b c d e f g h i j k l m n o p q r s t", 3, 2), ["a b", "c …"])

    def test_short_and_empty(self):
        self.assertEqual(wrap_lines("short", 14, 4), ["short"])
        self.assertEqual(wrap_lines("", 14, 4), [])
        self.assertEqual(wrap_lines("   \n\t ", 14, 4), [])

    def test_control_characters_become_breaks(self):
        self.assertEqual(wrap_lines("line\nbreak\tand tabs", 14, 4), ["line break and", "tabs"])

    def test_emoji_count_as_one_character(self):
        self.assertEqual(wrap_lines("🐙🐙🐙🐙🐙🐙", 4, 4), ["🐙🐙🐙🐙", "🐙🐙"])

    def test_markup_is_escaped(self):
        evil = '</title><script>alert(1)</script><text x="1"'
        svg = generate_cover_svg("xss", title=evil, author=evil, kind="novel")
        self.assertNotIn("<script>", svg)
        self.assertEqual(svg.count("</title>"), 1)
        self.assertEqual(svg.count("<svg"), 1)
        self.assertIn("&lt;script&gt;", svg)
        ET.fromstring(svg)  # must still be well-formed XML

    def test_blank_title_falls_back(self):
        self.assertIn(">Untitled<", generate_cover_svg("s", title="   ", kind="novel"))


class TestKeys(unittest.TestCase):
    def test_generated_covers_live_under_covers(self):
        self.assertEqual(cover_key("the-gatekeeper"), "covers/the-gatekeeper.svg")

    def test_user_covers_are_not_generated(self):
        self.assertTrue(is_generated_cover("covers/a.svg"))
        self.assertFalse(is_generated_cover("media/a/cover.png"))
        self.assertFalse(is_generated_cover("covers/a.png"))
        self.assertFalse(is_generated_cover(None))

    def test_random_seed_shape(self):
        seed = random_cover_seed()
        self.assertEqual(len(seed), 32)
        self.assertEqual(seed, seed.lower())
        int(seed, 16)
        self.assertNotEqual(seed, random_cover_seed())


if __name__ == "__main__":
    unittest.main()
