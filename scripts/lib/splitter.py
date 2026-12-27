"""Chapter splitting heuristics for monolithic books (English + CJK).

Detects chapter headings in single-file novels and proposes a split. A heading
does not have to be alone on its line: exports often dress it up as
``** 【Title】（01）**`` or put a small prefix in front of it. The splitter finds
the heading inside such a line and keeps any real text around it.

Also handles "too big for one D1 row" splitting when no heading is found.
"""

from __future__ import annotations

import re
import sys
import unicodedata
from dataclasses import dataclass, field

from .util import CHAPTER_INLINE_LIMIT_BYTES, utf8_len

# Bracket pairs used around chapter numbers across scripts: ASCII, full-width
# CJK, Japanese corner/angle brackets, curly braces and full-width parenthesis.
_OPEN = "([［【〔〈《「『{｛（"
_CLOSE = ")]］】〕〉》」』}｝）"
# Brackets that may *start* a chapter title (`【Title】（01）`).
_BRACKET_OPEN = "【[［"
# Circled / enclosed numerals (①…⑳, ⑴…⒇) that may appear without brackets.
_ENCLOSED = re.compile(r"[\u2460-\u24ff]")

# A heading at the very start of a line, after optional list/quote/emphasis
# decoration. `#` is deliberately absent: it starts a Markdown heading.
_PREFIX_DECOR = re.compile(
    r"^(?:[ \t\u3000>]+|[*_~`•·●○◦▪▫■□◆◇]+|[-+](?=[ \t\u3000])"
    r"|(?:\d{1,3}|[一二三四五六七八九十]{1,3})[.、．)）])+"
)

# `【房东的寝取游戏】（01）` — a bracketed title, optionally followed by the
# chapter number in its own parenthesis or as an enclosed numeral.
_BRACKET_CORE = re.compile(
    rf"[{re.escape(_BRACKET_OPEN)}]\s*\S.{{0,80}}?[{re.escape(_CLOSE)}]"
    rf"(?:\s*(?:[{re.escape(_OPEN)}]\s*[^\s{re.escape(_CLOSE)}]{{1,12}}\s*"
    rf"[{re.escape(_CLOSE)}]|[\u2460-\u24ff]))?"
)

# `=====妻子的縫紉課 (1)=====` — wiki-style or site-generated section banners.
# A bare `=====` is not a match: it is a Markdown setext underline.
_EQUALS_CORE = re.compile(
    r"[=＝]{2,}\s*[^=＝\s](?:[^=＝\n]{0,158}?[^=＝\s])?\s*(?:[=＝]{2,}|$)"
)

# Families that are only believable at the start of a (decorated) line. A
# `第3章` or `Chapter 3` buried in a sentence must not open a chapter.
_ANCHORED: list[tuple[str, re.Pattern[str]]] = [
    ("en_chapter_heading", re.compile(r"#{1,6}\s+\S.*$")),
    ("cjk_chapter", re.compile(
        r"第\s*[一二三四五六七八九十百千万零〇两0-9０-９]+\s*[章节節回卷篇部話话幕巻].*$")),
    ("en_chapter", re.compile(
        r"(?:chapter|chap\.?|book|part|section)\s+"
        r"(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|"
        r"eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)"
        r"\b.*$", re.IGNORECASE)),
    ("cjk_special", re.compile(
        r"(?:序章|終章|序幕|終幕|プロローグ|エピローグ|まえがき|あとがき)"
        r"(?:\s*[-—:：·・]?\s*.*)?$")),
    ("cjk_chapter_bare", re.compile(r"[0-9０-９]{1,4}\s*[、.．]\s*\S.*$")),
    ("en_upper_heading", re.compile(r"[A-Z][A-Z0-9 '\-—:,.!?]{6,60}$")),
]

# Kept for callers that introspect the family list; `detect_pattern` uses the
# finder below, which also understands decorated lines.
PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("en_chapter", re.compile(
        r"^\s*(?:chapter|chap\.?|book|part|section)\s+"
        r"(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|"
        r"eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)"
        r"\b.*$", re.IGNORECASE)),
    ("en_chapter_heading", re.compile(r"^\s*#\s+\S.*$")),
    ("cjk_chapter", re.compile(
        r"^\s*第\s*[一二三四五六七八九十百千万零〇两0-9０-９]+\s*[章节節回卷篇部話话幕巻].*$")),
    ("cjk_chapter_bare", re.compile(r"^\s*[0-9０-９]{1,4}\s*[、.．]\s*\S.*$")),
    ("bracket_heading", re.compile(
        r"^\s*[【\[［]\s*\S.{0,60}[】\]］]\s*"
        r"(?:[（(\[［【〔〈《「『{｛]\s*[^\s)）\]］】〕〉》」』}｝]{1,12}\s*"
        r"[)）\]］】〕〉》」』}｝])?\s*$")),
    ("decorated_heading", re.compile(r"^\s*[=＝]{2,}\s*[^=＝\s].{0,120}$")),
    ("en_upper_heading", re.compile(r"^\s*[A-Z][A-Z0-9 '\-—:,.!?]{6,60}$")),
]

DEFAULT_SPLIT_PATTERN = (
    r"(?i)^(?:"
    r"第\s*[一二三四五六七八九十百千万零〇两0-9０-９]+\s*[章节節回卷篇部話话幕巻]"
    r"|(?:chapter|chap\.?|book|part|section)\s+(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b"
    r"|#{1,3}\s+\S"
    r"|(?:序章|終章|序幕|終幕|プロローグ|エピローグ|まえがき|あとがき)"
    r"|[0-9０-９]{1,4}\s*[、.．]\s*\S"
    r"|[【\[［]\s*\S.{0,40}[】\]］]"
    r"|[=＝]{2,}\s*[^=＝\s]"
    r")"
)


@dataclass
class SplitChapter:
    title: str
    text: str
    start_line: int
    # Chapter number stated by the heading itself, e.g. "… (3)" or "（3）".
    number: int | None = None
    # True when the heading cleaned to nothing and `Chapter N` stood in for it.
    generated: bool = False

    @property
    def byte_size(self) -> int:
        return utf8_len(self.text)


@dataclass
class SplitPlan:
    strategy: str  # 'headings' | 'size' | 'none'
    chapters: list[SplitChapter] = field(default_factory=list)
    preamble: str = ""
    pattern: str | None = None
    warnings: list[str] = field(default_factory=list)

    @property
    def count(self) -> int:
        return len(self.chapters)


@dataclass
class _HeadingHit:
    """A heading found inside a line, with the text before and after it."""

    kind: str
    text: str
    start: int
    end: int


def _decoration_start(line: str) -> int:
    """Index of the first character that is not list/quote/emphasis decoration."""
    match = _PREFIX_DECOR.match(line)
    return match.end() if match else 0


def _find_heading(line: str) -> _HeadingHit | None:
    """Find a chapter heading anywhere in ``line``.

    The heading may be alone, dressed in Markdown decoration, or preceded by a
    short prefix. Callers receive the matched span so they can preserve any real
    text around it.
    """
    start = _decoration_start(line)

    match = _BRACKET_CORE.match(line, start)
    if match:
        return _HeadingHit("bracket_heading", match.group(0), match.start(), match.end())

    match = _EQUALS_CORE.match(line, start)
    if match:
        return _HeadingHit("decorated_heading", match.group(0), match.start(), match.end())

    rest = line[start:]
    for kind, rx in _ANCHORED:
        match = rx.match(rest)
        if match:
            return _HeadingHit(kind, rest, start, len(line))

    # Last resort: a heading sharing its line with a prefix such as
    # "正文 …… 【Title】（01）". Distinctive decorations only; a bare `第3章` in
    # prose stays prose.
    match = _EQUALS_CORE.search(line, start)
    if match:
        return _HeadingHit("decorated_heading", match.group(0), match.start(), match.end())
    match = _BRACKET_CORE.search(line, start)
    if match:
        return _HeadingHit("bracket_heading", match.group(0), match.start(), match.end())
    return None


def detect_pattern(text: str) -> str | None:
    """Return the name of the heading family with a plausible hit count."""
    lines = text.split("\n")
    # Cap the scan: 400k lines is plenty and keeps this fast on huge books.
    if len(lines) > 400_000:
        lines = lines[:400_000]
    total = max(len(lines), 1)
    counts: dict[str, int] = {}
    for line in lines:
        stripped = line.strip()
        if not stripped or len(stripped) > 400:
            continue
        hit = _find_heading(stripped)
        if hit:
            counts[hit.kind] = counts.get(hit.kind, 0) + 1

    best: tuple[int, str] | None = None
    for kind, hits in counts.items():
        if hits < 2:
            continue
        # A heading family should not match a huge share of all lines.
        if hits / total > 0.4:
            continue
        score = hits
        if kind.startswith("cjk"):
            score += 2
        if kind in ("en_chapter", "en_chapter_heading"):
            score += 1
        if best is None or score > best[0]:
            best = (score, kind)
    return best[1] if best else None


def literal_pattern(text: str) -> str:
    """Validate a literal separator: one trimmed line, matched exactly.

    Empty and multi-line values raise ``ValueError`` so callers (CLI, bootstrap)
    can turn them into a clean message instead of a traceback.
    """
    value = str(text or "").strip()
    if not value:
        raise ValueError("The literal separator must not be empty.")
    if "\n" in value or "\r" in value:
        raise ValueError("The literal separator must be a single line.")
    return value


def _collect_matches(text: str, max_line: int, matcher) -> tuple[list[str], list[tuple[int, str, _HeadingHit | None]]]:
    """Return `(lines, matches)` for every line the matcher accepts."""
    lines = text.split("\n")
    matches: list[tuple[int, str, _HeadingHit | None]] = []
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or len(stripped) > max_line:
            continue
        hit = matcher(stripped)
        if hit is None or hit is False:
            continue
        matches.append((i, stripped, None if hit is True else hit))
    return lines, matches


def _headings_plan(
    lines: list[str],
    matches: list[tuple[int, str, _HeadingHit | None]],
    *,
    pattern: str | None,
    min_chapters: int,
) -> SplitPlan:
    if len(matches) < min_chapters:
        return SplitPlan(strategy="none", pattern=pattern, warnings=[
            f"split pattern matched {len(matches)} heading(s); need at least {min_chapters}",
        ])

    preamble_parts = ["\n".join(lines[: matches[0][0]]).strip()]
    chapters: list[SplitChapter] = []

    for idx, (line_no, line_text, hit) in enumerate(matches):
        end = matches[idx + 1][0] if idx + 1 < len(matches) else len(lines)
        body = "\n".join(lines[line_no + 1 : end]).strip()

        if hit:
            heading = hit.text
            prefix = line_text[: hit.start]
            suffix = line_text[hit.end :]
            # Anything real in front of the heading belongs to the previous
            # chapter (or the front matter). Decoration such as `**` is dropped.
            if _substantive(prefix):
                if chapters:
                    chapters[-1].text = _join(chapters[-1].text, prefix.strip())
                else:
                    preamble_parts.append(prefix.strip())
            # Text after the heading on the same line starts the new chapter.
            if _substantive(suffix):
                body = _join(suffix.strip(), body)
        else:
            heading = line_text

        title = _clean_heading(heading)
        number = None
        # For generated headings — `=====Title (3)=====` banners and
        # `【Title】（01）` brackets — a trailing parenthetical is the chapter
        # number, not part of the name. `# Heading` and `Chapter 3 (2)` keep
        # their text, so "(1984)" in a real title survives.
        if _NUMBERED_STYLE.match(heading):
            title, number = _split_trailing_number(title)
        generated = not title
        chapters.append(
            SplitChapter(
                title=title or f"Chapter {idx + 1}",
                text=body,
                start_line=line_no + 1,
                number=number,
                generated=generated,
            )
        )

    warnings: list[str] = []
    empties = sum(1 for c in chapters if not c.text)
    if empties:
        warnings.append(f"{empties} chapter(s) have no body text")

    preamble = "\n\n".join(p for p in preamble_parts if p).strip()
    return SplitPlan(strategy="headings", chapters=chapters, preamble=preamble, pattern=pattern, warnings=warnings)


def split_on_pattern(
    text: str,
    pattern: str = DEFAULT_SPLIT_PATTERN,
    *,
    min_chapters: int = 2,
) -> SplitPlan:
    """Split a monolithic text into chapters on a heading regex."""
    if not str(pattern or "").strip():
        raise ValueError("Invalid --split-pattern regex: the pattern is empty")
    try:
        rx = re.compile(pattern, re.MULTILINE)
    except re.error as exc:
        raise ValueError(f"Invalid --split-pattern regex: {exc}") from exc

    # The built-in pattern is a compatibility summary; the real default uses
    # `_find_heading`, which tolerates decoration and prefixes. A user-supplied
    # pattern keeps the classic "whole line is the heading" behaviour.
    default_mode = pattern == DEFAULT_SPLIT_PATTERN
    max_line = 400 if default_mode else 160

    def matcher(stripped: str):
        if default_mode:
            return _find_heading(stripped)
        return True if rx.search(stripped) else None

    lines, matches = _collect_matches(text, max_line, matcher)
    return _headings_plan(lines, matches, pattern=pattern, min_chapters=min_chapters)


def split_on_literal(text: str, literal: str, *, min_chapters: int = 1) -> SplitPlan:
    """Split on an exact line: the trimmed line must equal ``literal``.

    Matching is case-sensitive and the whole line is consumed as the heading.
    """
    value = literal_pattern(literal)
    lines, matches = _collect_matches(text, sys.maxsize, lambda stripped: True if stripped == value else None)
    return _headings_plan(lines, matches, pattern=value, min_chapters=min_chapters)


def _join(left: str, right: str) -> str:
    return "\n\n".join(part for part in (left, right) if part).strip()


# Characters that carry no meaning on their own; a line made only of these is
# decoration rather than text we must preserve.
_DECORATION_CHARS = set(
    " \t\r\n\u3000\u00a0#>*_~`=|\\/:-—–―·•●○◦▪▫■□◆◇"
    ",，.。;；:：!！?？'\"“”‘’()（）[]［］【】「」『』《》〈〉{}｛｝"
)


def _substantive(text: str) -> bool:
    text = text.strip()
    return bool(text) and not all(char in _DECORATION_CHARS for char in text)


_NUMBERED_STYLE = re.compile(r"^\s*(?:#{1,6}\s*)?(?:[=＝]{2,}|[【\[［])")
_TRAILING_NUMBER = re.compile(
    rf"^(?P<title>.+?)\s*[{re.escape(_OPEN)}]\s*(?P<n>[^\s{re.escape(_CLOSE)}]{{1,12}})\s*"
    rf"[{re.escape(_CLOSE)}]\s*$"
)

_CN_DIGITS = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "兩": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_ROMAN = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}


def _parse_numeral(token: str) -> int | None:
    """Read a chapter number in any script we are likely to meet.

    Handles ASCII and full-width digits (１), circled numbers (①, ⑫, ⑴),
    other Unicode numerals (Arabic-Indic ٣, Devanagari ३), Roman (IV) and
    Chinese numerals (十二, 二十三).
    """
    token = unicodedata.normalize("NFKC", token).strip()
    # NFKC turns ⑴ into "(1)" and ① into "1"; drop any brackets it introduced.
    token = token.strip(_OPEN + _CLOSE).strip()
    if not token:
        return None
    if token.isdigit():
        value = int(token)
        return value if value > 0 else None
    if len(token) == 1:
        try:
            value = unicodedata.numeric(token)
        except (TypeError, ValueError):
            value = None
        if value is not None and float(value).is_integer() and value > 0:
            return int(value)
    upper = token.upper()
    if re.fullmatch(r"[IVXLCDM]+", upper):
        total, previous = 0, 0
        for char in reversed(upper):
            value = _ROMAN[char]
            total += -value if value < previous else value
            previous = max(previous, value)
        return total or None
    total = current = 0
    for char in token:
        if char in _CN_DIGITS:
            current = _CN_DIGITS[char]
        elif char == "十":
            total += (current or 1) * 10
            current = 0
        elif char == "百":
            total += (current or 1) * 100
            current = 0
        else:
            return None
    return total + current or None


def _split_trailing_number(title: str) -> tuple[str, int | None]:
    """`妻子的縫紉課 (1)` -> (`妻子的縫紉課`, 1).

    The parenthesis may be ASCII or full-width, and the number may be written in
    any of the scripts `_parse_numeral` understands.
    """
    match = _TRAILING_NUMBER.match(title)
    if match and match.group("title").strip():
        number = _parse_numeral(match.group("n"))
        if number is not None:
            return match.group("title").strip(), number

    # `=====妻子的縫紉課①=====` — an enclosed numeral with no brackets.
    if len(title) >= 2 and _ENCLOSED.fullmatch(title[-1]):
        number = _parse_numeral(title[-1])
        if number is not None and title[:-1].strip():
            return title[:-1].strip(), number
    return title, None


def _clean_heading(heading: str) -> str:
    title = re.sub(r"^#{1,6}\s*", "", heading).strip()
    # `=====妻子的縫紉課 (1)=====` -> `妻子的縫紉課 (1)`
    title = re.sub(r"^[=＝]{2,}\s*", "", title)
    title = re.sub(r"\s*[=＝]{2,}$", "", title).strip()
    title = re.sub(r"[【\[［]\s*|\s*[】\]］]", "", title).strip()
    title = re.sub(r"^第\s*([一二三四五六七八九十百千万零〇两0-9０-９]+)\s*([章节節回卷篇部話话幕巻])\s*", r"第\1\2 ", title)
    # Markdown emphasis around a heading (`**Title**`).
    title = re.sub(r"^[*_~`]+|[*_~`]+$", "", title).strip()
    return re.sub(r"\s{2,}", " ", title).strip(" -—:·.")


def auto_split(text: str, *, pattern: str | None = None, max_bytes: int = CHAPTER_INLINE_LIMIT_BYTES) -> SplitPlan:
    """Best-effort split: headings first, then size-based, then none."""
    text = text.strip()
    if not text:
        return SplitPlan(strategy="none", warnings=["empty text"])

    pat = pattern or DEFAULT_SPLIT_PATTERN
    plan = split_on_pattern(text, pat, min_chapters=1 if pattern else 2)
    if plan.strategy == "headings":
        # Only accept if it actually helps (i.e. reduces max chapter size).
        if max((c.byte_size for c in plan.chapters), default=0) <= max_bytes * 4:
            return plan

    if utf8_len(text) <= max_bytes:
        return SplitPlan(strategy="none", warnings=["single chapter fits inline; no split needed"])

    return split_by_size(text, max_bytes=max_bytes)


def split_by_size(text: str, *, max_bytes: int = CHAPTER_INLINE_LIMIT_BYTES, min_bytes: int = 4_000) -> SplitPlan:
    """Split on paragraph boundaries so no chunk exceeds max_bytes."""
    paragraphs = [p for p in re.split(r"\n\s*\n+", text.strip()) if p.strip()]
    units: list[str] = []
    for para in paragraphs:
        if utf8_len(para) <= max_bytes:
            units.append(para)
        else:
            units.extend(_break_oversized(para, max_bytes))

    chunks: list[list[str]] = [[]]
    current = 0
    for unit in units:
        size = utf8_len(unit) + 2
        if current + size > max_bytes and chunks[-1]:
            chunks.append([])
            current = 0
        chunks[-1].append(unit)
        current += size

    # Merge a tiny first/last chunk into its neighbour when it fits.
    if len(chunks) > 1:
        first = "\n\n".join(chunks[0])
        second = "\n\n".join(chunks[1])
        if utf8_len(first) < min_bytes and utf8_len(second) + utf8_len(first) + 2 <= max_bytes + 512:
            chunks[1] = chunks[0] + chunks[1]
            chunks.pop(0)
    if len(chunks) > 1:
        last = "\n\n".join(chunks[-1])
        prev = "\n\n".join(chunks[-2])
        if utf8_len(last) < min_bytes and utf8_len(prev) + utf8_len(last) + 2 <= max_bytes + 512:
            chunks[-2].extend(chunks[-1])
            chunks.pop()

    chapters = []
    for i, parts in enumerate(chunks, start=1):
        body = "\n\n".join(parts).strip()
        if not body:
            continue
        chapters.append(SplitChapter(title=f"Part {i}", text=body, start_line=0))
    warnings = ["No chapter headings found; split at paragraph boundaries by size"] if len(chapters) > 1 else []
    return SplitPlan(strategy="size" if len(chapters) > 1 else "none", chapters=chapters, warnings=warnings)


def _break_oversized(para: str, max_bytes: int) -> list[str]:
    """Break a paragraph that is larger than one chunk into <= max_bytes pieces."""
    # Prefer sentence boundaries, then hard-slice by UTF-8 bytes.
    sentences = [s for s in re.split(r"(?<=[。！？.!?])\s+|\n", para) if s.strip()]
    if len(sentences) <= 1:
        return _hard_slice(para, max_bytes)
    out: list[str] = []
    buf: list[str] = []
    size = 0
    for sentence in sentences:
        s_len = utf8_len(sentence)
        if s_len > max_bytes:
            if buf:
                out.append(" ".join(buf).strip())
                buf, size = [], 0
            out.extend(_hard_slice(sentence, max_bytes))
            continue
        if size + s_len + 1 > max_bytes and buf:
            out.append(" ".join(buf).strip())
            buf, size = [], 0
        buf.append(sentence)
        size += s_len + 1
    if buf:
        out.append(" ".join(buf).strip())
    return out


def _hard_slice(text: str, max_bytes: int) -> list[str]:
    """Slice a string into pieces that fit in max_bytes without breaking codepoints."""
    pieces: list[str] = []
    remaining = text
    while remaining:
        data = remaining.encode("utf-8")
        if len(data) <= max_bytes:
            pieces.append(remaining)
            break
        cut = data[:max_bytes]
        while cut and (cut[-1] & 0xC0) == 0x80:
            cut = cut[:-1]
        piece = cut.decode("utf-8", errors="ignore")
        # Try to cut at whitespace near the end for readability.
        if len(piece) > 80:
            for sep in (" ", "\n", "。", "，"):
                at = piece.rfind(sep, int(len(piece) * 0.75))
                if at > 0:
                    piece = piece[: at + len(sep)]
                    break
        pieces.append(piece.strip())
        remaining = remaining[len(piece):]
    return [p for p in pieces if p]


def preview(plan: SplitPlan, limit: int = 8) -> list[dict]:
    """Compact preview rows for the CLI / plan file."""
    rows = []
    for i, ch in enumerate(plan.chapters[:limit]):
        rows.append({"n": i + 1, "title": ch.title, "bytes": ch.byte_size})
    return rows
