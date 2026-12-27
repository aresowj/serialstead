"""Encoding detection + text normalization for imported content.

Supports UTF-8, UTF-8 BOM, UTF-16 (LE/BE, with or without BOM), GBK/GB18030,
Big5, Shift-JIS and a Windows-1252 fallback. Detection is heuristic but stable:
BOMs win, then strict UTF-8, then charset-normalizer-style scoring over
candidate legacy encodings, then a replacement-character penalty.
"""

from __future__ import annotations

import codecs
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path

BOMS = [
    (codecs.BOM_UTF32_LE, "utf-32-le"),
    (codecs.BOM_UTF32_BE, "utf-32-be"),
    (codecs.BOM_UTF8, "utf-8-sig"),
    (codecs.BOM_UTF16_LE, "utf-16-le"),
    (codecs.BOM_UTF16_BE, "utf-16-be"),
]

LEGACY_CANDIDATES = ("gb18030", "gbk", "big5", "shift_jis", "euc-kr", "cp1252", "latin-1")

# Characters that should essentially never appear in real prose. High counts mean
# we decoded with the wrong codec ("mojibake").
_SUSPICIOUS = re.compile(r"[\ufffd\u0000-\u0008\u000b\u000c\u000e-\u001f]")
# Common CJK punctuation/syllable ranges used to score a decode.
_CJK = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]")
_LATIN = re.compile(r"[A-Za-z]")


@dataclass
class DecodedText:
    text: str
    encoding: str
    had_bom: bool
    replaced: int
    confidence: float
    warnings: list[str]


def detect_bom(data: bytes) -> tuple[str, int] | None:
    for bom, enc in BOMS:
        if data.startswith(bom):
            return enc, len(bom)
    return None


def decode_bytes(data: bytes, *, filename: str = "") -> DecodedText:
    """Decode raw file bytes to text with a best-effort encoding guess."""
    warnings: list[str] = []
    if not data:
        return DecodedText("", "utf-8", False, 0, 1.0, ["empty file"])

    bom = detect_bom(data)
    if bom:
        enc, bom_len = bom
        payload = data[bom_len:]
        try:
            text = payload.decode(enc)
            return DecodedText(normalize_newlines(text), enc, True, 0, 1.0, warnings)
        except UnicodeDecodeError as exc:
            warnings.append(f"BOM said {enc} but decoding failed: {exc}")
            data = payload

    # UTF-16 heuristic: lots of NUL bytes. This must run BEFORE the strict-UTF-8
    # check, because UTF-16LE ASCII is often valid UTF-8 (every other byte NUL).
    if len(data) >= 8 and data.count(b"\x00") > len(data) * 0.2:
        scored: list[tuple[float, str, str]] = []
        for enc in ("utf-16-le", "utf-16-be"):
            try:
                text = data.decode(enc)
            except UnicodeDecodeError:
                continue
            scored.append((_score_utf16(text), enc, text))
        if scored:
            scored.sort(key=lambda item: item[0], reverse=True)
            score, enc, text = scored[0]
            if score > 0.5 and (len(scored) == 1 or scored[0][0] > scored[1][0] * 1.15):
                return DecodedText(normalize_newlines(text), enc, False, 0, min(1.0, score), warnings + ["UTF-16 without BOM"])

    # Strict UTF-8 first: if it decodes cleanly, it almost certainly is UTF-8.
    try:
        text = data.decode("utf-8")
        if "\x00" in text:
            warnings.append("NUL bytes present; file may be UTF-16 without a BOM")
        return DecodedText(normalize_newlines(text), "utf-8", False, 0, 1.0, warnings)
    except UnicodeDecodeError:
        pass

    best: tuple[float, str, str] | None = None
    for enc in LEGACY_CANDIDATES:
        try:
            text = data.decode(enc)
        except UnicodeDecodeError:
            continue
        score = _score(text)
        if best is None or score > best[0]:
            best = (score, enc, text)

    if best is None:
        text = data.decode("utf-8", errors="replace")
        replaced = text.count("\ufffd")
        warnings.append("No clean decode found; unreadable bytes replaced with U+FFFD")
        return DecodedText(normalize_newlines(text), "utf-8", False, replaced, 0.1, warnings)

    score, enc, text = best
    replaced = text.count("\ufffd")
    if score < 0.4:
        warnings.append(f"Low-confidence decode as {enc} ({score:.2f}); check the preview")
    if replaced:
        warnings.append(f"{replaced} unreadable byte sequence(s) replaced")
    return DecodedText(normalize_newlines(text), enc, False, replaced, score, warnings)


def _score_utf16(text: str) -> float:
    """Plausibility of a UTF-16 decode: real letters/punctuation, not CJK-random."""
    sample = text[:20000]
    if not sample:
        return 0.0
    if "\ufffd" in sample:
        return 0.0
    good = sum(
        1
        for ch in sample
        if ch.isprintable() or ch in "\n\t"
        if ch.isascii() or "\u4e00" <= ch <= "\u9fff" or "\u3040" <= ch <= "\u30ff"
        or ch in "\u3000\u3001\u3002\u2018\u2019\u201c\u201d\u2014\u2026"
    )
    bad = sum(
        1
        for ch in sample
        if not ch.isprintable() and ch not in "\n\t"
    )
    # Random CJK from wrong endianness produces lots of rare ideographs; a
    # simple proxy is the share of characters in the common CJK block vs any
    # printable character. Both are printable, so reward ASCII-heavy text.
    ascii_letters = sum(1 for ch in sample if ch.isascii() and (ch.isalnum() or ch in " .,;:!?'\"-()"))
    cjk = sum(1 for ch in sample if "\u4e00" <= ch <= "\u9fff")
    signal = (ascii_letters + cjk) / len(sample)
    return max(0.0, min(1.0, good / len(sample) - bad / len(sample) * 4)) * (0.5 + signal)


def _score(text: str) -> float:
    """0..1 plausibility score for a decoded string."""
    if not text:
        return 0.0
    sample = text[:20000]
    suspicious = len(_SUSPICIOUS.findall(sample))
    replacement = sample.count("\ufffd")
    if replacement:
        return max(0.0, 0.2 - replacement / max(1, len(sample)))
    # Mojibake often produces long runs of accented Latin characters.
    latin1_high = len(re.findall(r"[\u00c0-\u00ff]", sample))
    cjk = len(_CJK.findall(sample))
    latin = len(_LATIN.findall(sample))
    printable = sum(1 for ch in sample if ch.isprintable() or ch in "\n\t")
    base = printable / max(1, len(sample))
    penalty = min(0.5, (latin1_high / max(1, len(sample))) * 3)
    # Reward plausible script mixes; penalise "control-ish" noise.
    balance = 1.0
    if cjk and latin:
        balance = 1.0  # mixed CJK + English is normal
    elif cjk:
        balance = 1.0
    return max(0.0, min(1.0, base - penalty - suspicious / max(1, len(sample)) * 20)) * balance


def normalize_newlines(text: str) -> str:
    """Convert CRLF/CR to LF and strip a leading BOM character."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.lstrip("\ufeff")


_MULTI_BLANK = re.compile(r"\n{3,}")


def normalize_text(text: str, *, collapse_blank_lines: bool = True) -> str:
    """Canonical storage form: NFC, LF endings, no trailing whitespace, no tabs.

    Paragraph structure (single blank lines) is preserved because the reader and
    the bookmark paragraph indices depend on it.
    """
    text = normalize_newlines(text)
    text = unicodedata.normalize("NFC", text)
    text = text.replace("\u00a0", " ").replace("\u3000", " ")
    text = text.replace("\t", "    ")
    lines = [line.rstrip() for line in text.split("\n")]
    text = "\n".join(lines)
    if collapse_blank_lines:
        text = _MULTI_BLANK.sub("\n\n", text)
    return text.strip() + "\n" if text.strip() else ""


def read_text_file(path: Path) -> tuple[DecodedText, str]:
    """Read + decode + normalize a file. Returns (decoded, normalized_text)."""
    data = path.read_bytes()
    decoded = decode_bytes(data, filename=path.name)
    return decoded, normalize_text(decoded.text)


# ---- HTML / EPUB → clean Markdown -------------------------------------------
_MD_IMAGE_RE = re.compile(r"(!\[[^\]]*\]\()([^)\s]+)((?:\s+\"[^\"]*\")?\))")


def rewrite_media_links(text: str, work_slug: str, media_names: dict[str, str]) -> tuple[str, int]:
    """Point local image links at the authenticated Worker media proxy.

    `media_names` maps a basename (e.g. `map.png`) to an R2 key
    (e.g. `works/my-novel/media/map.png`). Links that are absolute URLs or
    unknown local paths are left alone. Returns (new_text, replacements).
    """
    if not media_names:
        return text, 0
    import os
    import urllib.parse

    count = 0

    def repl(match: re.Match) -> str:
        nonlocal count
        prefix, src, suffix = match.group(1), match.group(2), match.group(3)
        if re.match(r"^(?:[a-z][a-z0-9+.-]*:|//|/api/)", src, re.IGNORECASE):
            return match.group(0)
        name = os.path.basename(urllib.parse.unquote(src))
        key = media_names.get(name)
        if not key:
            return match.group(0)
        count += 1
        encoded = "/".join(urllib.parse.quote(part, safe="") for part in key.split("/"))
        return f"{prefix}/api/media/{encoded}{suffix}"

    return _MD_IMAGE_RE.sub(repl, text), count


_TAG_RE = re.compile(r"<[^>]+>")
_SCRIPT_RE = re.compile(r"<(script|style|noscript)\b[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
_BLOCK_TAGS = (
    "p", "div", "section", "article", "header", "footer", "blockquote", "pre",
    "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "figure", "figcaption",
    "table", "ul", "ol", "dl", "dt", "dd", "br", "hr", "main", "aside",
)
_BLOCK_RE = re.compile(r"</?(?:%s)\b[^>]*>" % "|".join(_BLOCK_TAGS), re.IGNORECASE)
_ENTITY_MAP = {
    "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"',
    "&#39;": "'", "&apos;": "'", "&mdash;": "—", "&ndash;": "–",
    "&hellip;": "…", "&ldquo;": "“", "&rdquo;": "”", "&lsquo;": "‘",
    "&rsquo;": "’", "&middot;": "·", "&bull;": "•",
}

# Page chrome dropped as whole subtrees (same list as the browser port in
# `src/ui/views/import.js`). The match runs to the *first* closing tag of the
# same name — nested containers of the same tag are not tracked, an accepted
# limitation of this small converter.
_DROP_TAGS = "nav|aside|footer|header|form|button|select|textarea|iframe|svg|noscript|template"
_DROP_RE = re.compile(rf"<(?:{_DROP_TAGS})\b[^>]*>.*?</(?:{_DROP_TAGS})\s*>", re.IGNORECASE | re.DOTALL)
_MAIN_PATTERNS = (
    re.compile(r"<article\b[^>]*>(.*?)</article\s*>", re.IGNORECASE | re.DOTALL),
    re.compile(r"<main\b[^>]*>(.*?)</main\s*>", re.IGNORECASE | re.DOTALL),
    re.compile(r"<(\w[\w-]*)\b[^>]*\brole=[\"']?main[\"']?[^>]*>(.*?)</\1\s*>", re.IGNORECASE | re.DOTALL),
)
_OG_TITLE_RE = re.compile(r"<meta\b[^>]*property=[\"']og:title[\"'][^>]*>", re.IGNORECASE)
_CONTENT_ATTR_RE = re.compile(r"content=[\"']([^\"']*)[\"']", re.IGNORECASE)
_TITLE_TAG_RE = re.compile(r"<title\b[^>]*>(.*?)</title\s*>", re.IGNORECASE | re.DOTALL)
_H1_RE = re.compile(r"<h1\b[^>]*>(.*?)</h1\s*>", re.IGNORECASE | re.DOTALL)
_TITLE_SUFFIX_RE = re.compile(r"\s+[-–—|]\s+")


def _tag_text_length(html: str) -> int:
    """Length of the visible text of a fragment, ignoring whitespace."""
    return len(re.sub(r"\s+", "", _unescape(_TAG_RE.sub("", html))))


def _main_content(html: str) -> str:
    """Prefer the main reading container when it holds ≥50% of the body text.

    Mirrors the browser port: a full-page copy with menus and footers converts
    only its first `article`/`main`/`[role=main]` subtree in that case.
    """
    for rx in _MAIN_PATTERNS:
        match = rx.search(html)
        if not match:
            continue
        inner = match.group(1) if rx.groups == 1 else match.group(2)
        total = _tag_text_length(html)
        if total > 0 and _tag_text_length(inner) >= total * 0.5:
            return inner
    return html


def html_title_suggestion(html: str) -> str | None:
    """Suggest a title: og:title, then `<title>` minus its site-name suffix,
    then the first `<h1>`. None when nothing usable is found."""
    text = str(html or "")
    tag = _OG_TITLE_RE.search(text)
    if tag:
        content = _CONTENT_ATTR_RE.search(tag.group(0))
        if content:
            value = _unescape(content.group(1)).strip()
            if value:
                return value
    m = _TITLE_TAG_RE.search(text)
    if m:
        value = _unescape(_TAG_RE.sub("", m.group(1))).strip()
        value = _TITLE_SUFFIX_RE.split(value, maxsplit=1)[0].strip()
        if value:
            return value
    m = _H1_RE.search(text)
    if m:
        value = re.sub(r"\s+", " ", _unescape(_TAG_RE.sub("", m.group(1)))).strip()
        value = re.sub(r"^#+\s*", "", value)
        if value:
            return value
    return None


def html_to_markdown(html: str) -> str:
    """Very small, dependency-free HTML → Markdown converter for prose.

    Handles headings, paragraphs, blockquotes, lists, emphasis, links, images,
    code, and <br>. Page chrome (`nav`, `aside`, `footer`, `header`, `form`,
    …) is dropped as a whole subtree, and a dominant `article`/`main`/
    `[role=main]` container is preferred over the full body. Anything unknown
    is unwrapped. Not a general-purpose converter — just enough for
    article/EPUB sources.
    """
    html = _main_content(html)
    text = _SCRIPT_RE.sub("", html)
    text = _COMMENT_RE.sub("", text)
    text = _DROP_RE.sub("", text)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<hr\s*/?>", "\n\n---\n\n", text, flags=re.IGNORECASE)

    for level in range(1, 7):
        hashes = "#" * level
        text = re.sub(
            rf"<h{level}\b[^>]*>(.*?)</h{level}>",
            lambda m: f"\n\n{hashes} {_strip_inline(m.group(1))}\n\n",
            text,
            flags=re.IGNORECASE | re.DOTALL,
        )

    text = re.sub(
        r"<blockquote\b[^>]*>(.*?)</blockquote>",
        lambda m: "\n\n" + "\n".join("> " + ln.strip() for ln in _strip_inline(m.group(1)).split("\n") if ln.strip()) + "\n\n",
        text,
        flags=re.IGNORECASE | re.DOTALL,
    )
    text = re.sub(
        r"<pre\b[^>]*>(.*?)</pre>",
        lambda m: "\n\n```\n" + _unescape(_TAG_RE.sub("", m.group(1))).strip("\n") + "\n```\n\n",
        text,
        flags=re.IGNORECASE | re.DOTALL,
    )
    text = re.sub(r"<li\b[^>]*>(.*?)</li>", lambda m: "\n- " + _strip_inline(m.group(1)).strip() + "\n",
                  text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<img\b([^>]*)/?>", _img_to_markdown, text, flags=re.IGNORECASE)
    text = re.sub(r"<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>",
                  lambda m: f"[{_strip_inline(m.group(2)).strip()}]({m.group(1)})",
                  text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<(?:strong|b)\b[^>]*>(.*?)</(?:strong|b)>", r"**\1**", text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<(?:em|i)\b[^>]*>(.*?)</(?:em|i)>", r"*\1*", text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<code\b[^>]*>(.*?)</code>", r"`\1`", text, flags=re.IGNORECASE | re.DOTALL)

    text = _BLOCK_RE.sub("\n\n", text)
    text = _TAG_RE.sub("", text)
    text = _unescape(text)
    text = normalize_text(text)
    return text


def _img_to_markdown(match: re.Match) -> str:
    attrs = dict(re.findall(r"([\w:-]+)\s*=\s*[\"']([^\"']*)[\"']", match.group(1)))
    src = attrs.get("src", "")
    alt = attrs.get("alt", "")
    if not src:
        return ""
    return f"\n\n![{alt}]({src})\n\n"


def _strip_inline(html: str) -> str:
    return _unescape(_TAG_RE.sub("", html))


def _unescape(text: str) -> str:
    for entity, char in _ENTITY_MAP.items():
        text = text.replace(entity, char)
    text = re.sub(r"&#x([0-9a-fA-F]+);", lambda m: chr(int(m.group(1), 16)), text)
    text = re.sub(r"&#(\d+);", lambda m: chr(int(m.group(1))), text)
    return text
