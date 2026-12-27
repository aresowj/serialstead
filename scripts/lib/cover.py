"""Procedural cover art: a seeded, dependency-free SVG (Python twin of ``src/worker/cover.ts``).

``bootstrap`` and ``ingest`` use this when a work has no cover file, so CLI-imported
works get covers in the same visual language as browser-imported ones. Both ports are
pinned by ``tests/fixtures/cover-cases.json``: the Python suite and ``tests/worker/parity.test.js``
each compare the rendered SVG byte-for-byte. Change the art and regenerate the fixtures.

Parity rules honoured here: every value that reaches the output is an integer derived
from SHA-256 bytes, opacities come from a shared string table, and there is no
floating-point formatting, trigonometry or locale-dependent conversion. Integer division
truncates toward zero (matching JS ``| 0``), which ``//`` alone does not.
"""

from __future__ import annotations

import hashlib
import re
import secrets
from dataclasses import dataclass
from pathlib import Path

from .util import ensure_dir, sha256_text, write_text_atomic

COVER_WIDTH = 600
COVER_HEIGHT = 900
#: R2 prefix for generated art. User-supplied covers live under ``media/``.
COVER_KEY_PREFIX = "covers/"

TITLE_CHARS = 14
TITLE_LINES = 4

#: Fixed-point opacity strings, identical in both language ports.
OPACITY = [
    "0.16", "0.22", "0.28", "0.34", "0.4", "0.48",
    "0.56", "0.64", "0.72", "0.8", "0.86", "0.92",
]

KIND_LABELS = {"novel": "NOVEL", "article": "ARTICLE", "note": "NOTE"}

#: Mirrors ``--font-serif`` in app.css. A cover is loaded through ``<img>``, which
#: is an isolated document: it cannot see the webfonts the reader injects, so CJK
#: titles only render where a system CJK face exists (iOS, macOS, Android, Windows
#: all ship one). Latin always renders.
SERIF = (
    "'Iowan Old Style','Palatino Linotype','Songti SC','Noto Serif CJK SC',"
    "'Hiragino Mincho ProN',Georgia,serif"
)

#: Eight integer unit vectors (x100) instead of cos/sin.
COMPASS = [
    (100, 0), (71, 71), (0, 100), (-71, 71),
    (-100, 0), (-71, -71), (0, -100), (71, -71),
]


def cover_key(slug: str) -> str:
    """``covers/{slug}.svg`` — the R2 key layout for generated art."""
    return f"{COVER_KEY_PREFIX}{slug}.svg"


def is_generated_cover(key: str | None) -> bool:
    return bool(key) and str(key).startswith(COVER_KEY_PREFIX) and str(key).endswith(".svg")


def cover_bytes(seed: str) -> bytes:
    """Two SHA-256 blocks of the seed give 64 pseudorandom bytes."""
    return (
        hashlib.sha256(f"{seed}:0".encode("utf-8")).digest()
        + hashlib.sha256(f"{seed}:1".encode("utf-8")).digest()
    )


def random_cover_seed() -> str:
    """32 hex chars of OS entropy — the browser button's "roll a new one"."""
    return secrets.token_hex(16)


def _hsl(h: int, s: int, l: int) -> str:
    return f"hsl({((h % 360) + 360) % 360},{min(100, max(0, s))}%,{min(100, max(0, l))}%)"


def _span(byte: int, lo: int, hi: int) -> int:
    """Map a byte onto an integer in [lo, hi] with integer division only."""
    return lo + ((byte * (hi - lo)) >> 8)


def _op(data: bytes, index: int, step: int) -> str:
    return OPACITY[data[index % 64 + step] % len(OPACITY)]


def _trunc(a: int, b: int) -> int:
    """Integer division that truncates toward zero, like JS ``| 0``."""
    quotient = abs(a) // abs(b)
    return quotient if (a >= 0) == (b > 0) else -quotient


def _escape_xml(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _id_suffix(data: bytes) -> str:
    """Shape ids are namespaced with the seed bytes.

    Covers are normally loaded through ``<img>``, where each SVG is its own document,
    but an inlined SVG would otherwise resolve ``url(#bg)`` against the first cover
    in the page.
    """
    return "".join(f"{value:02x}" for value in data[:4])


def _normalize_text(text: str) -> str:
    chars = []
    for ch in text:
        code = ord(ch)
        chars.append(" " if code <= 0x20 or code == 0x7F else ch)
    return re.sub(" +", " ", "".join(chars)).strip()


def wrap_lines(text: str, max_chars: int, max_lines: int) -> list[str]:
    """Greedy wrap by code point; over-long words (CJK has none) are hard-chunked."""
    normalized = _normalize_text(text)
    if not normalized:
        return []
    if len(normalized) <= max_chars:
        return [normalized]

    pieces: list[str] = []
    line = ""
    for token in normalized.split(" "):
        if not token:
            continue
        word = token
        while len(word) > max_chars:
            if line:
                pieces.append(line)
                line = ""
            pieces.append(word[:max_chars])
            word = word[max_chars:]
        if not line:
            line = word
        elif len(line) + 1 + len(word) <= max_chars:
            line = f"{line} {word}"
        else:
            pieces.append(line)
            line = word
    if line:
        pieces.append(line)
    if not pieces:
        return []
    if len(pieces) <= max_lines:
        return pieces

    kept = pieces[:max_lines]
    kept[max_lines - 1] = kept[max_lines - 1][: max(1, max_chars - 1)] + "…"
    return kept


def _text_size(lines: int, longest: int) -> int:
    if lines <= 1:
        return 66 if longest <= 10 else 54 if longest <= 16 else 44
    if lines == 2:
        return 56 if longest <= 12 else 48
    if lines == 3:
        return 42
    return 36


@dataclass(frozen=True)
class _Palette:
    bg_top: str
    bg_bottom: str
    accent: str
    accent2: str
    ink: str
    faint: str
    #: Dark neutral behind the title, so text stays legible over any artwork.
    panel: str


def _palette(data: bytes) -> _Palette:
    hue = _span(data[1], 0, 359)
    sat = 42 + (data[4] % 28)
    base = 10 + (data[5] % 10)
    return _Palette(
        bg_top=_hsl(hue, sat, base),
        bg_bottom=_hsl(hue, sat - 8, base + 9),
        accent=_hsl(hue + 150 + (data[3] % 70), sat + 18, base + 44),
        accent2=_hsl(hue + 25 + (data[2] % 40), sat + 10, base + 26),
        ink=_hsl(hue, 18, 96),
        faint=_hsl(hue, 20, 88),
        panel=_hsl(hue, sat - 25, max(4, base - 7)),
    )


def _background(data: bytes, p: _Palette) -> list[str]:
    direction = data[7] % 4
    x2 = 0 if direction == 0 else COVER_WIDTH
    y2 = 0 if direction == 1 else COVER_HEIGHT
    y1 = COVER_HEIGHT if direction == 3 else 0
    uid = _id_suffix(data)
    return [
        f'<defs><linearGradient id="bg-{uid}" x1="0" y1="{y1}" x2="{x2}" y2="{y2}" gradientUnits="userSpaceOnUse">',
        f'<stop offset="0" stop-color="{p.bg_top}"/>',
        f'<stop offset="1" stop-color="{p.bg_bottom}"/>',
        "</linearGradient></defs>",
        f'<rect width="{COVER_WIDTH}" height="{COVER_HEIGHT}" fill="url(#bg-{uid})"/>',
    ]


def _artwork(data: bytes, p: _Palette, scheme: int, art_bottom: int) -> list[str]:
    uid = _id_suffix(data)
    out = [
        f'<defs><clipPath id="art-{uid}"><rect width="{COVER_WIDTH}" height="{art_bottom}"/></clipPath></defs>',
        f'<g clip-path="url(#art-{uid})">',
    ]

    if scheme == 0:
        cx = _span(data[8], 100, COVER_WIDTH - 100)
        cy = _span(data[9], 140, art_bottom - 120)
        rings = 4 + (data[10] % 4)
        radius = _span(data[11], 40, 110)
        gap = _span(data[12], 40, 105)
        width = 2 + (data[13] % 7)
        out.append(f'<circle cx="{cx}" cy="{cy}" r="{radius >> 1}" fill="{p.accent2}" opacity="{_op(data, 14, 1)}"/>')
        for i in range(rings):
            color = p.accent if i % 2 == 0 else p.faint
            out.append(
                f'<circle cx="{cx}" cy="{cy}" r="{radius + i * gap}" fill="none" stroke="{color}" '
                f'stroke-width="{width}" opacity="{_op(data, 15, i)}"/>'
            )
    elif scheme == 1:
        bands = 5 + (data[8] % 4)
        x = 0
        for i in range(bands):
            if x >= COVER_WIDTH:
                break
            w = _span(data[(9 + i) % 64], 40, 150)
            color = p.accent if i % 2 == 0 else p.accent2
            out.append(
                f'<rect x="{x}" y="0" width="{min(w, COVER_WIDTH - x)}" height="{art_bottom}" '
                f'fill="{color}" opacity="{_op(data, 9, i)}"/>'
            )
            x += w
        rule = _span(data[20], 6, 20) * 3
        out.append(
            f'<rect x="0" y="{max(0, art_bottom - rule)}" width="{COVER_WIDTH}" height="{rule}" '
            f'fill="{p.ink}" opacity="{_op(data, 21, 0)}"/>'
        )
    elif scheme == 2:
        cols = 4 + (data[8] % 3)
        rows = 6 + (data[9] % 3)
        cell = COVER_WIDTH // cols
        r = max(3, cell >> 3)
        for row in range(rows):
            for col in range(cols):
                byte = data[(row * cols + col) % 64]
                if byte % 7 == 0:
                    continue
                size = r + (byte % 4) * (r >> 1)
                color = p.accent if byte % 3 == 0 else p.accent2
                out.append(
                    f'<circle cx="{col * cell + (cell >> 1)}" cy="{row * cell + (cell >> 1)}" r="{size}" '
                    f'fill="{color}" opacity="{OPACITY[byte % len(OPACITY)]}"/>'
                )
    elif scheme == 3:
        shapes = 3 + (data[8] % 3)
        for i in range(shapes):
            o = 9 + i * 6
            points = " ".join(
                f"{_span(data[(o + k) % 64], 0, COVER_WIDTH)},{_span(data[(o + k + 1) % 64], 0, art_bottom)}"
                for k in (0, 2, 4)
            )
            color = p.accent if i % 2 == 0 else p.accent2
            out.append(f'<polygon points="{points}" fill="{color}" opacity="{_op(data, o, i)}"/>')
    else:
        cx = _span(data[8], 150, COVER_WIDTH - 150)
        cy = _span(data[9], 150, art_bottom - 150)
        radius = _span(data[10], 120, 260)
        out.append(
            f'<circle cx="{cx}" cy="{cy}" r="{radius}" fill="none" stroke="{p.accent}" '
            f'stroke-width="{3 + (data[11] % 5)}" opacity="{_op(data, 12, 0)}"/>'
        )
        out.append(
            f'<circle cx="{cx}" cy="{cy}" r="{radius >> 1}" fill="none" stroke="{p.faint}" '
            f'stroke-width="2" opacity="{_op(data, 13, 0)}"/>'
        )
        sats = 3 + (data[12] % 4)
        for i in range(sats):
            dx, dy = COMPASS[data[(13 + i) % 64 + i] % 8]
            out.append(
                f'<circle cx="{cx + _trunc(dx * radius, 100)}" cy="{cy + _trunc(dy * radius, 100)}" '
                f'r="{6 + (data[(17 + i) % 64] % 12)}" fill="{p.accent2}" opacity="{_op(data, 17, i)}"/>'
            )

    out.append("</g>")
    return out


def render_cover_svg(
    data: bytes,
    *,
    title: str,
    author: str | None = None,
    kind: str | None = None,
) -> str:
    """Deterministic cover SVG from precomputed bytes (pure: no clock, no entropy)."""
    if len(data) < 64:
        raise ValueError("cover bytes must hold 64 values")

    p = _palette(data)
    scheme = data[0] % 5
    title_text = _normalize_text(title or "") or "Untitled"
    author_text = _normalize_text(author or "")
    kind_label = KIND_LABELS.get(str(kind or ""), "LIBRARY")

    lines = wrap_lines(title_text, TITLE_CHARS, TITLE_LINES)
    longest = max((len(line) for line in lines), default=0)
    size = _text_size(len(lines), longest)
    leading = (size * 118) // 100
    author_size = 24
    pad = 34
    body_height = len(lines) * leading - (leading - size) + (author_size + 18 if author_text else 0)
    panel_h = body_height + pad * 2
    panel_top = COVER_HEIGHT - 56 - panel_h
    panel_x = 48
    panel_w = COVER_WIDTH - panel_x * 2

    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {COVER_WIDTH} {COVER_HEIGHT}" '
        f'width="{COVER_WIDTH}" height="{COVER_HEIGHT}" role="img" aria-label="{_escape_xml(title_text)}">',
        f"<title>{_escape_xml(title_text)}</title>",
        *_background(data, p),
        *_artwork(data, p, scheme, panel_top - 24),
        f'<text x="{panel_x}" y="76" fill="{p.ink}" font-family="{SERIF}" '
        f'font-size="22" letter-spacing="6" opacity="0.88">{kind_label}</text>',
        f'<rect x="{panel_x}" y="92" width="{len(kind_label) * 17}" height="3" fill="{p.accent}" opacity="0.7"/>',
        f'<rect x="{panel_x}" y="{panel_top}" width="{panel_w}" height="{panel_h}" rx="18" '
        f'fill="{p.panel}" opacity="0.78"/>',
        f'<rect x="{panel_x}" y="{panel_top}" width="{panel_w}" height="{panel_h}" rx="18" '
        f'fill="none" stroke="{p.faint}" stroke-width="2" opacity="0.38"/>',
    ]

    baseline = panel_top + pad + size
    for line in lines:
        out.append(
            f'<text x="{panel_x + pad}" y="{baseline}" fill="{p.ink}" '
            f'font-family="{SERIF}" '
            f'font-size="{size}" font-weight="600">{_escape_xml(line)}</text>',
        )
        baseline += leading
    if author_text:
        author_lines = wrap_lines(author_text, 24, 1)
        author_line = author_lines[0] if author_lines else ""
        out.append(
            f'<text x="{panel_x + pad}" y="{baseline + 6}" fill="{p.faint}" '
            f'font-family="{SERIF}" font-size="{author_size}" '
            f'opacity="0.82">{_escape_xml(author_line)}</text>',
        )

    out.append("</svg>")
    return "\n".join(out)


def generate_cover_svg(
    seed: str,
    *,
    title: str,
    author: str | None = None,
    kind: str | None = None,
) -> str:
    return render_cover_svg(cover_bytes(seed), title=title, author=author, kind=kind)


def stage_generated_cover(
    out_dir: Path,
    slug: str,
    *,
    title: str,
    author: str | None = None,
    kind: str | None = None,
) -> tuple[Path, str, str]:
    """Write the cover SVG next to the batch SQL and return ``(path, r2_key, sha256)``.

    The seed is the slug, so re-running a bootstrap redraws the same cover instead
    of shuffling every spine on the next apply.
    """
    svg = generate_cover_svg(slug, title=title, author=author, kind=kind)
    path = ensure_dir(out_dir) / f"{slug}__cover.svg"
    write_text_atomic(path, svg)
    return path, cover_key(slug), sha256_text(svg)
