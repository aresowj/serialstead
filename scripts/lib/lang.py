"""Script / language detection for CJK text.

Three outcomes matter to the reader: Simplified Chinese, Traditional Chinese and
Japanese. The same algorithm lives in `src/ui/lib/lang.js` (used by the Worker
API and the reader) and both are asserted against
`tests/fixtures/lang-cases.json`, so a change on one side fails the other
side's suite by construction.

Deliberately heuristic: no external dictionary, no per-character frequency
table. Order of rules:

1. Kana must make up at least a tenth of the Han + kana characters ⇒ Japanese.
   A stray kana, a ・ separator or one Japanese quote inside Chinese prose is
   not enough; Japanese interleaves kana throughout.
2. Han characters below 2% of all letters ⇒ None (treat the text as Latin).
3. Traditional-only markers vs Simplified-only markers: the majority wins.
4. Tie or no markers ⇒ Simplified Chinese.
"""

from __future__ import annotations

import unicodedata

LANGS = ("zh-Hans", "zh-Hant", "ja")

_HAN_RANGES = (
    # Unicode Script=Han: ideographs plus CJK radicals and description characters.
    (0x2E80, 0x2EFF),
    (0x3005, 0x3005),
    (0x3007, 0x3007),
    (0x3021, 0x3029),
    (0x3038, 0x303B),
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),
    (0x20000, 0x2FA1F),
    (0x30000, 0x3134F),
)

# Pairs that differ between Simplified and Traditional (excluding forms that are
# identical in both). Only the first N are common enough to matter; the rest
# make the signal robust on shorter snippets.
_MARKER_PAIRS = (
    ("這", "这"), ("們", "们"), ("說", "说"), ("國", "国"), ("學", "学"), ("體", "体"),
    ("為", "为"), ("來", "来"), ("個", "个"), ("時", "时"), ("對", "对"), ("開", "开"),
    ("關", "关"), ("後", "后"), ("東", "东"), ("車", "车"), ("書", "书"), ("長", "长"),
    ("門", "门"), ("問", "问"), ("語", "语"), ("話", "话"), ("讀", "读"), ("寫", "写"),
    ("聽", "听"), ("買", "买"), ("賣", "卖"), ("愛", "爱"), ("麼", "么"), ("樣", "样"),
    ("誰", "谁"), ("雖", "虽"), ("從", "从"), ("眾", "众"), ("義", "义"), ("樂", "乐"),
    ("習", "习"), ("變", "变"), ("讓", "让"), ("認", "认"), ("識", "识"), ("達", "达"),
    ("運", "运"), ("過", "过"), ("還", "还"), ("邊", "边"), ("進", "进"), ("遠", "远"),
    ("選", "选"), ("鐘", "钟"), ("錢", "钱"), ("錯", "错"), ("難", "难"), ("響", "响"),
    ("頁", "页"), ("風", "风"), ("飛", "飞"), ("飯", "饭"), ("養", "养"), ("點", "点"),
    ("電", "电"), ("腦", "脑"), ("設", "设"), ("計", "计"), ("數", "数"), ("據", "据"),
    ("萬", "万"), ("與", "与"), ("將", "将"), ("無", "无"), ("歲", "岁"), ("舊", "旧"),
    ("歡", "欢"), ("發", "发"), ("現", "现"), ("實", "实"), ("經", "经"), ("給", "给"),
    ("結", "结"), ("總", "总"), ("間", "间"), ("場", "场"), ("帶", "带"), ("戰", "战"),
    ("軍", "军"), ("親", "亲"), ("兒", "儿"), ("幾", "几"),
)
_TRAD_ONLY = frozenset(pair[0] for pair in _MARKER_PAIRS if len(pair[0]) == 1)
_SIMP_ONLY = frozenset(pair[1] for pair in _MARKER_PAIRS if len(pair[1]) == 1)

# Shared with src/ui/lib/lang.js. Japanese prose is roughly a third kana;
# Chinese prose only picks up the odd kana from a title, a name or a stray
# glyph, so a small share is not evidence of Japanese. Kanji-heavy Japanese
# still runs well above a tenth.
_KANA_SHARE = 0.1


def is_han(char: str) -> bool:
    code = ord(char)
    return any(low <= code <= high for low, high in _HAN_RANGES)


def _is_kana(char: str) -> bool:
    return "\u3040" <= char <= "\u309f" or "\u30a0" <= char <= "\u30ff"


def detect_lang(text: str | None) -> str | None:
    """Return ``"zh-Hans" | "zh-Hant" | "ja" | None`` for a block of text."""
    if not text:
        return None

    han = 0
    kana = 0
    letters = 0
    for char in text:
        # Kana punctuation such as ・ (U+30FB) is not a letter and must not count.
        if not unicodedata.category(char).startswith("L"):
            continue
        letters += 1
        if is_han(char):
            han += 1
        elif _is_kana(char):
            kana += 1

    if kana and kana / (han + kana) >= _KANA_SHARE:
        return "ja"
    if not han or not letters or han / letters < 0.02:
        return None

    traditional = sum(1 for char in text if char in _TRAD_ONLY)
    simplified = sum(1 for char in text if char in _SIMP_ONLY)
    if traditional > simplified:
        return "zh-Hant"
    return "zh-Hans"


def normalize_lang(value) -> str | None:
    """Accept only the three supported tags (case/underscore tolerant)."""
    if value is None:
        return None
    text = str(value).strip().replace("_", "-").lower()
    if not text:
        return None
    aliases = {
        "zh": "zh-Hans",
        "zh-cn": "zh-Hans",
        "zh-sg": "zh-Hans",
        "zh-hans": "zh-Hans",
        "zh-tw": "zh-Hant",
        "zh-hk": "zh-Hant",
        "zh-mo": "zh-Hant",
        "zh-hant": "zh-Hant",
        "ja": "ja",
        "jp": "ja",
        "ja-jp": "ja",
    }
    return aliases.get(text)
