"""Junk-line cleaning for messy web clippings.

Faithful Python counterpart of ``src/ui/lib/clean.py``:

- :func:`strip_invisibles` removes zero-width/format/control characters
  (Unicode categories ``Cf`` and ``Cc``) except newline and tab.
- :func:`drop_junk_lines` removes site navigation, ad/watermark lines,
  cookie-consent banners, end markers and site headers/footers repeated at
  least three times.

Headings (the same families ``splitter`` detects) and blank lines are never
dropped. Cleaning runs *before* splitting so both import paths share one
contract; the browser importer toggles the junk pass, the CLI opts out with
``--no-clean``.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

from .splitter import _find_heading

MAX_JUNK_LINE_CHARS = 120
REPEATED_LINE_MAX_CHARS = 80
REPEATED_LINE_MIN_COUNT = 3
# A consent banner is one long paragraph, so it is exempt from
# ``MAX_JUNK_LINE_CHARS`` up to this bound; the anchored pattern plus the
# cookie token is the guard that keeps prose alive.
CONSENT_MAX_JUNK_LINE_CHARS = 600


def strip_invisibles(text: str) -> str:
    """Remove Cf/Cc characters anywhere except ``\\n`` and ``\\t``."""
    out: list[str] = []
    for char in str(text or ""):
        if char in "\n\t":
            out.append(char)
            continue
        if unicodedata.category(char) in ("Cf", "Cc"):
            continue
        out.append(char)
    return "".join(out)


# Characters used to dress up a nav line (`· 上一章 ·`, `--- Next ---`).
_DECOR = set(" \t\r\n\u3000>*_~`•·●○◦▪▫■□◆◇|｜/\\-—–=+")
# Punctuation trimmed from both ends before comparing against EN phrases.
_PUNCT = set("\"'“”‘’()[]【】.。!！?？:：;；,，»«、")


def _strip_chars(text: str, chars: set[str]) -> str:
    start, end = 0, len(text)
    while start < end and text[start] in chars:
        start += 1
    while end > start and text[end - 1] in chars:
        end -= 1
    return text[start:end]


def _core_of(line: str) -> str:
    return _strip_chars(line, _DECOR).strip()


CN_NAV = [
    "上一章", "下一章", "上一页", "下一页", "目录", "章节目录", "加入书签", "推荐本书",
    "加入书架", "章节错误", "举报", "翻页", "本书网址", "天才一秒记住", "最快更新",
    "无广告", "请收藏", "内容来自", "笔趣阁", "求月票", "求订阅",
]

_CN_NAV_SET = set(CN_NAV)

_END_MARKERS = [
    re.compile(r"^[（(\[【]\s*本章完\s*[)）\]】]$"),
    re.compile(r"^[（(\[【]\s*未完待续[.…]*\s*[)）\]】]$"),
]

_EN_NAV = [
    re.compile(r"^(?:previous|next)(?: chapter)?$"),
    re.compile(r"^(?:table of contents|contents|toc|index)$"),
    re.compile(r"^report(?: an)? error$"),
    re.compile(r"^add to (?:bookmarks|favourites|favorites)$"),
    re.compile(r"^(?:sign up|sign in|log in|login|register)$"),
    re.compile(r"^subscribe(?: now| to .*)?$"),
    re.compile(r"^(?:cookie|privacy) policy$"),
    re.compile(r"^share on \S+$"),
    re.compile(r"^follow us(?: on .*)?$"),
    re.compile(r"^read more (?:at|on) .+$"),
    re.compile(r"^continue reading(?: .*)?$"),
]

# Cookie-consent banners ("We use cookies to ensure…", "本网站使用Cookies…").
# Every phrase is anchored to the line start the way _EN_NAV / CN_NAV are, a
# sentence phrase may run past the match, and a button row ("Accept all
# cookies", "Cookie settings") has to be the whole line. Matching runs on the
# lowercased, punctuation-trimmed core, so "Cookie" and "COOKIE" fold.
_COOKIE_TOKEN = re.compile(r"cookie")

_CONSENT_EN = [
    re.compile(r"^(?:we|this (?:site|website|page|blog)|our (?:site|website|page|blog)) (?:use|uses|collect|collects) cookie"),
    re.compile(r"^by continuing to (?:brows|us|navigat)"),
    re.compile(r"^by using (?:this|our|the) (?:site|website|webpage|page|service|platform|app)\b"),
    re.compile(r"^accept(?: all)? cookies?$"),
    re.compile(r"^cookie (?:settings?|preferences?|consent|notice)$"),
]

_CONSENT_CN = [
    re.compile(r"^本?(?:网站|站点|网页|页面)(?:将|会)?使用\s*cookie"),
    re.compile(r"^我们?(?:将|会)?使用\s*cookie"),
    re.compile(r"^继续浏览即表示"),
    re.compile(r"^(?:接受|同意)(?:所有)?\s*cookies?$"),
    re.compile(r"^cookie\s*(?:设置|偏好)$"),
]

_URL_RE = re.compile(
    r"(?:https?://|www\.)|(?:^|[^a-z0-9-])(?:[a-z0-9-]+\.)+"
    r"(?:com|net|org|cc|me|io|co|info|xyz|top|la|tv|biz|cn|jp|tw|hk|uk|us)(?![a-z0-9-])",
    re.IGNORECASE,
)
_WATERMARK_RE = re.compile(r"[请记住收藏访问]|source|originally|posted", re.IGNORECASE)
# Splits a nav bar into single tokens: separators *and* spaces.
_SEGMENT_WS = re.compile(r"[|｜·•—–>＞、，,;；/／\s]+")
# Splits a nav bar into phrases: separators only, spaces kept inside a phrase.
_SEGMENT_PUNCT = re.compile(r"[|｜·•—–>＞、，,;；/／]+")


def _matches_en_phrase(core: str) -> bool:
    lower = _strip_chars(core.lower(), _PUNCT).strip()
    return any(rx.match(lower) for rx in _EN_NAV)


def _matches_cn_phrase(core: str) -> bool:
    value = _strip_chars(core, _PUNCT)
    if value in _CN_NAV_SET:
        return True
    # "求订阅", "请举报": a polite prefix carries no meaning on its own.
    return value.removeprefix("请") in _CN_NAV_SET


def _matches_consent(core: str) -> bool:
    """True for a cookie-consent banner: a cookie token *and* an anchored
    consent phrase. Requiring both is what lets prose that merely mentions
    cookies ("She baked cookies for the children") survive."""
    lower = _strip_chars(core.lower(), _PUNCT).strip()
    if not _COOKIE_TOKEN.search(lower):
        return False
    return any(rx.match(lower) for rx in _CONSENT_EN + _CONSENT_CN)


def _within_junk_cap(trimmed: str) -> bool:
    """Length gate for the junk pass: the prose cap, waived for the long
    single-paragraph consent banners the cap would otherwise keep."""
    if len(trimmed) <= MAX_JUNK_LINE_CHARS:
        return True
    return len(trimmed) <= CONSENT_MAX_JUNK_LINE_CHARS and _matches_consent(_core_of(trimmed))


def _junk_reason(trimmed: str) -> str | None:
    core = _core_of(trimmed)
    if not core:
        return None
    if _matches_en_phrase(core) or _matches_cn_phrase(core):
        return "nav"
    if any(rx.match(core) for rx in _END_MARKERS):
        return "end-marker"
    # Site footers are token bars: "上一章 目录 下一章", "章节错误，请举报",
    # "笔趣阁 | 最快更新 | 无广告". Every whitespace-split token must be a known
    # nav token, so a prose line mentioning one word survives.
    tokens = [s for s in _SEGMENT_WS.split(core) if s]
    if len(tokens) >= 2 and all(_matches_cn_phrase(t) for t in tokens):
        return "nav"
    # Phrase bars: "Cookie Policy | Privacy Policy" (spaces are part of the
    # phrase, so split on punctuation only and allow English phrases too).
    phrases = [s.strip() for s in _SEGMENT_PUNCT.split(core) if s.strip()]
    if len(phrases) >= 2 and all(_matches_cn_phrase(p) or _matches_en_phrase(p) for p in phrases):
        return "nav"
    if _matches_consent(core):
        return "nav"
    if _URL_RE.search(core) and _WATERMARK_RE.search(core):
        return "watermark"
    return None


@dataclass
class CleanedText:
    text: str
    dropped: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@dataclass
class JunkResult:
    text: str
    dropped: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def drop_junk_lines(text: str) -> JunkResult:
    """Remove obvious junk lines, returning text + distinct dropped lines."""
    lines = str(text or "").split("\n")

    counts: dict[str, int] = {}
    for line in lines:
        trimmed = line.strip()
        if not trimmed or len(trimmed) > REPEATED_LINE_MAX_CHARS:
            continue
        if _find_heading(trimmed):
            continue
        counts[trimmed] = counts.get(trimmed, 0) + 1

    kept: list[str] = []
    dropped: list[str] = []
    seen: set[str] = set()
    for line in lines:
        trimmed = line.strip()
        drop = False
        if trimmed and _within_junk_cap(trimmed) and not _find_heading(trimmed):
            if _junk_reason(trimmed):
                drop = True
            elif trimmed in counts and counts[trimmed] >= REPEATED_LINE_MIN_COUNT:
                drop = True
        if drop:
            if trimmed not in seen:
                seen.add(trimmed)
                dropped.append(trimmed)
        else:
            kept.append(line)

    warnings = [f"removed junk line: {line}" for line in dropped]
    return JunkResult(text="\n".join(kept), dropped=dropped, warnings=warnings)


def clean_text(text: str, *, drop_junk: bool = True) -> CleanedText:
    """Strip invisibles and, unless disabled, junk lines."""
    stripped = strip_invisibles(text)
    if not drop_junk:
        return CleanedText(text=stripped, dropped=[], warnings=[])
    result = drop_junk_lines(stripped)
    return CleanedText(text=result.text, dropped=result.dropped, warnings=result.warnings)