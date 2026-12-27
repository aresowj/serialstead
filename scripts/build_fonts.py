#!/usr/bin/env python3
"""Build the self-hosted CJK webfonts that live in ./public/fonts.

The source faces are 8-35 MB each, so they are not committed. Fetch the two
OFL-licensed faces listed in public/fonts/ATTRIBUTION.md, drop them in
./fonts-src (gitignored) under the names below, then:

    pip install fonttools brotli
    python3 scripts/build_fonts.py

Output is deterministic (fixed head.modified, sorted charset), so a rerun on
the same sources produces byte-identical files and a no-op diff.

Coverage: GB 2312 (7445 chars, simplified) and Big5 (12,874 chars, level 1 and
2, traditional) plus ASCII, Latin-1 and CJK punctuation. Anything outside that
falls through to the next family in the CSS stack, so a rare glyph degrades to
a system face instead of tofu.

Usage:
    python3 scripts/build_fonts.py [--sources DIR] [--out DIR]
"""

from __future__ import annotations

import argparse
import codecs
import sys
from pathlib import Path

try:
    from fontTools.subset import Options, Subsetter
    from fontTools.ttLib import TTFont
except ImportError:  # pragma: no cover - developer setup
    sys.exit("fontTools is missing: pip install fonttools brotli")

ROOT = Path(__file__).resolve().parent.parent

# output name, source file, family name, PostScript name, charset
SPECS = [
    ("song-sc.woff2", "NotoSerifSC-Regular.otf", "Library Song SC", "LibrarySongSC-Regular", "sc"),
    ("song-tc.woff2", "NotoSerifTC-Regular.otf", "Library Song TC", "LibrarySongTC-Regular", "tc"),
    ("old-song.woff2", "TW-Sung-98_1.ttf", "Library Old Song", "LibraryOldSong-Regular", "both"),
]

# OFL requires the copyright, licence and URL records to survive a subset.
KEEP_NAME_IDS = {0, 7, 13, 14}
RENAME_NAME_IDS = {1, 2, 3, 4, 6, 16, 17}
FIXED_MODIFIED = 3786912000  # 2024-01-01T00:00:00Z as a 1904-epoch long datetime

PUNCTUATION = (
    "、。〈〉《》「」『』【】〔〕〖〗・…—–―“”‘’（）？！：；，．·～￥＄％＃＠＆＊＋－＝／＼｜＿＾＜＞　"
)


def gb2312_chars() -> set[str]:
    chars: set[str] = set()
    for lead in range(0xA1, 0xF8):
        for trail in range(0xA1, 0xFF):
            try:
                chars.add(bytes([lead, trail]).decode("gb2312"))
            except UnicodeDecodeError:
                continue
    return chars


def big5_chars(start: int, stop: int) -> set[str]:
    chars: set[str] = set()
    for lead in range(start, stop):
        for trail in range(0x40, 0xFF):
            if 0x7F <= trail <= 0xA0:
                continue
            try:
                chars.add(bytes([lead, trail]).decode("big5"))
            except UnicodeDecodeError:
                continue
    return chars


def charset(kind: str) -> str:
    common = {chr(c) for c in range(0x20, 0x7F)}
    common |= {chr(c) for c in range(0xA0, 0x250)}
    common |= set(PUNCTUATION)
    if kind == "sc":
        return "".join(sorted(common | gb2312_chars()))
    if kind == "tc":
        return "".join(sorted(common | big5_chars(0xA4, 0xC6) | big5_chars(0xC9, 0xF9)))
    return "".join(
        sorted(common | gb2312_chars() | big5_chars(0xA4, 0xC6) | big5_chars(0xC9, 0xF9))
    )


def rename(font: TTFont, family: str, ps_name: str) -> None:
    name = font["name"]
    name.names = [record for record in name.names if record.nameID not in RENAME_NAME_IDS]
    values = {
        1: family,
        2: "Regular",
        3: f"{family} Regular 1.000",
        4: f"{family} Regular",
        6: ps_name,
        16: family,
        17: "Regular",
    }
    for name_id, value in values.items():
        name.setName(value, name_id, 3, 1, 0x409)  # Windows Unicode BMP, en-US
        name.setName(value, name_id, 1, 0, 0)  # Macintosh Roman


def build_one(out_dir: Path, sources: Path, spec: tuple[str, str, str, str, str]) -> tuple[str, int]:
    out_name, src_name, family, ps_name, kind = spec
    source = sources / src_name
    if not source.exists():
        sys.exit(f"missing source font: {source} (see public/fonts/ATTRIBUTION.md)")

    font = TTFont(source)
    options = Options()
    options.hinting = False
    options.name_IDs = ["*"]
    options.name_legacy = True
    options.name_languages = ["*"]
    options.recalc_bounds = True
    subsetter = Subsetter(options=options)
    subsetter.populate(text=charset(kind))
    subsetter.subset(font)

    rename(font, family, ps_name)
    font["head"].modified = FIXED_MODIFIED
    # fontTools otherwise stamps head.modified with the build time on save.
    font.recalcTimestamp = False
    font.flavor = "woff2"
    target = out_dir / out_name
    font.save(target)
    font.close()
    return out_name, target.stat().st_size


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--sources", type=Path, default=ROOT / "fonts-src")
    ap.add_argument("--out", type=Path, default=ROOT / "public" / "fonts")
    args = ap.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    total = 0
    for spec in SPECS:
        name, size = build_one(args.out, args.sources, spec)
        total += size
        print(f"{name:16} {size / 1_048_576:5.2f} MiB")
    print(f"{'total':16} {total / 1_048_576:5.2f} MiB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())