"""Shared helpers for the serialstead CLI: slugs, hashes, sizes, progress."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Iterator

from .tag_t2s import has_kana, to_simplified

# ---- Cloudflare D1 guardrails -------------------------------------------------
# Hard platform limits are 100 KB/statement and 2 MB/row. We stay well below.
MAX_STATEMENT_BYTES = 80_000
MAX_BATCH_BYTES = 70_000
MAX_BATCH_STATEMENTS = 90
MAX_ROW_BYTES = 1_800_000
CHAPTER_INLINE_LIMIT_BYTES = 80_000
# When we split by size we leave headroom for SQL quoting/statement overhead.
CHAPTER_SPLIT_TARGET_BYTES = 72_000

SCHEMA_VERSION = 3
STATE_FILENAME = "ingest_state.sqlite3"


class CliError(RuntimeError):
    """A user-facing failure with a clear, actionable message."""

    def __init__(self, message: str, *, hint: str | None = None, exit_code: int = 1):
        super().__init__(message)
        self.hint = hint
        self.exit_code = exit_code


# ---- Time / ids ---------------------------------------------------------------
def utcnow() -> str:
    """ISO-8601 UTC timestamp with a Z suffix (lexicographically sortable)."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def new_run_id(prefix: str = "run") -> str:
    return f"{prefix}-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{os.urandom(3).hex()}"


# ---- Hashing ------------------------------------------------------------------
def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path, chunk_size: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(chunk_size), b""):
            h.update(chunk)
    return h.hexdigest()


# ---- Slugs --------------------------------------------------------------------
_SLUG_STRIP = re.compile(r"[^\w\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+", re.UNICODE)


def slugify(value: str, *, max_length: int = 72, fallback: str = "work") -> str:
    """URL/DB-safe slug that keeps CJK characters readable.

    Non-word characters collapse to a single hyphen; leading/trailing hyphens
    are trimmed; the result is NFC-normalised and length-capped on a hyphen
    boundary. Deterministic across runs and platforms.
    """
    normalized = unicodedata.normalize("NFC", str(value or "")).strip().lower()
    slug = _SLUG_STRIP.sub("-", normalized)
    slug = re.sub(r"-{2,}", "-", slug).strip("-._")
    if len(slug) > max_length:
        cut = slug[:max_length]
        if "-" in cut[max_length // 2 :]:
            cut = cut.rsplit("-", 1)[0]
        slug = cut.strip("-")
    if not slug:
        slug = f"{fallback}-{sha256_text(value)[:8]}"
    return slug


def unique_slug(base: str, taken: set[str]) -> str:
    """Append -2, -3, … until the slug is unused. Mutates nothing."""
    if base not in taken:
        return base
    n = 2
    while f"{base}-{n}" in taken:
        n += 1
    return f"{base}-{n}"


MAX_TAG_CHARS = 64
# Whitespace plus the separators a tag field realistically gets typed with.
_TAG_SPLIT_RE = re.compile(r"[\s,，、;；]+")


def _canonical_tag_piece(piece: str) -> str:
    """One tag with no separators left: simplified Han, lowercase, letters/digits only.

    A tag holding kana is Japanese, so its Han forms are kept — folding 日本の歴史
    to simplified would yield a mixed-script word rather than a Chinese one.
    """
    text = piece if has_kana(piece) else to_simplified(piece)
    text = text.lower()
    kept = "".join(ch for ch in text if ch in "-_" or unicodedata.category(ch)[0] in "LN")
    return unicodedata.normalize("NFC", kept).strip("-_")


def tag_tokens(value) -> list[str]:
    """Split free-form tag input into canonical tag names.

    One entry can carry several tags: whitespace and the usual list separators
    (`,` `，` `、` `;` `；`) split, so `sci fi` and `玄幻、言情` become two tags
    each. A leading `#` goes, every character that is not a letter, digit, `-`
    or `_` is removed (combining marks too, so a variation selector cannot hide
    in a name), and an entry longer than MAX_TAG_CHARS afterwards is dropped
    instead of truncated. Order is kept and duplicates collapse, which is also
    how `Foo`/`foo` and 歷史/历史 each become one tag.
    """
    text = unicodedata.normalize("NFC", str(value or "")).strip().lstrip("#")
    out: list[str] = []
    for piece in _TAG_SPLIT_RE.split(text):
        tag = _canonical_tag_piece(piece.lstrip("#"))
        if tag and len(tag) <= MAX_TAG_CHARS and tag not in out:
            out.append(tag)
    return out


def normalize_tag(value) -> str | None:
    """The canonical shape of exactly one tag, or None when the input is not one.

    `None` covers empty input, input that splits into several tags and input
    that leaves no usable characters, so callers can reject all three.
    """
    tokens = tag_tokens(value)
    return tokens[0] if len(tokens) == 1 else None


# ---- Text metrics -------------------------------------------------------------
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z0-9_'\u2019-]+")


def count_words(text: str) -> int:
    """Count CJK characters individually plus Latin/number tokens."""
    if not text:
        return 0
    cjk = len(_CJK_RE.findall(text))
    latin = len(_LATIN_WORD_RE.findall(_CJK_RE.sub(" ", text)))
    return cjk + latin


def split_paragraphs(text: str) -> list[str]:
    """Split on blank lines, matching the reader's markdown block parser."""
    parts = re.split(r"\n\s*\n+", str(text or "").strip())
    return [p.strip() for p in parts if p.strip()]


def utf8_len(text: str) -> int:
    return len(text.encode("utf-8"))


def fts_excerpt(text: str, max_chars: int = 20_000) -> str:
    """Leading excerpt used to index spilled-to-R2 chapters in D1's FTS table."""
    if len(text) <= max_chars:
        return text
    return text[:max_chars]


def truncate_bytes(text: str, limit: int = CHAPTER_INLINE_LIMIT_BYTES) -> tuple[str, bool]:
    """Truncate to `limit` UTF-8 bytes without splitting a codepoint."""
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text, False
    cut = data[:limit]
    while cut and (cut[-1] & 0xC0) == 0x80:
        cut = cut[:-1]
    return cut.decode("utf-8", errors="ignore"), True


# ---- Files --------------------------------------------------------------------
def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    os.replace(tmp, path)


def ensure_outside(source: Path, target: Path, *labels: str) -> None:
    """Refuse to write into the directory that is being read.

    The import path is strictly read-only with respect to the source folder:
    every write goes to a stage tree, an output directory, or the state file.
    A typo like ``--raw-dir C:/books --stage-dir C:/books/_stage`` would put
    generated files inside the user's library (and ``--overwrite`` could clobber
    chapter files), so treat that as an error rather than guessing.

    ``labels`` names the two directories for the message, e.g.
    ("--raw-dir", "--stage-dir").
    """
    source = source.resolve()
    target = target.resolve()
    source_label = labels[0] if labels else "source"
    target_label = labels[1] if len(labels) > 1 else "output"

    if target == source:
        raise CliError(
            f"{target_label} and {source_label} are the same directory; {source_label} is read-only and never written",
            hint=f"Pick a different {target_label} outside {source}.",
        )
    if target.is_relative_to(source):
        raise CliError(
            f"{target_label} is inside {source_label}",
            hint=(
                f"{source_label} ({source}) is treated as read-only; refusing to write there. "
                f"Move {target_label} outside it."
            ),
        )


def ensure_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def relative_posix(path: Path, base: Path) -> str:
    return path.relative_to(base).as_posix()


def file_is_media(path: Path) -> bool:
    return path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg", ".mp3", ".m4a", ".mp4", ".webm"}


# ---- Progress -----------------------------------------------------------------
def _supports_color() -> bool:
    return sys.stdout.isatty() and os.environ.get("NO_COLOR") is None


@dataclass
class Progress:
    """Minimal progress bar that degrades to one line per 10% in non-TTYs."""

    total: int
    label: str = ""
    stream = sys.stderr
    _started: float = 0.0
    _last_pct: int = -1

    def __enter__(self) -> "Progress":
        self._started = time.monotonic()
        self._render(0, force=True)
        return self

    def __exit__(self, *exc) -> None:
        self.finish()

    def update(self, done: int, extra: str = "") -> None:
        pct = int(done * 100 / self.total) if self.total else 100
        if pct == self._last_pct:
            return
        self._render(done, extra=extra)

    def finish(self) -> None:
        self._render(self.total, force=True)
        if self.total:
            elapsed = time.monotonic() - self._started
            plain = f"{self.label}: {self.total}/{self.total} done in {elapsed:.1f}s\n"
            if _supports_color() and self.stream.isatty():
                self.stream.write("\r" + " " * 72 + "\r")
            self.stream.write(plain)
            self.stream.flush()

    def _render(self, done: int, *, extra: str = "", force: bool = False) -> None:
        pct = int(done * 100 / self.total) if self.total else 100
        self._last_pct = pct
        if not (self.stream.isatty() and _supports_color()):
            if force or pct >= self._last_pct:
                if pct % 10 == 0:
                    self.stream.write(f"{self.label}: {done}/{self.total} ({pct}%)\n")
                    self.stream.flush()
            return
        width = 28
        filled = int(width * pct / 100)
        bar = "█" * filled + "░" * (width - filled)
        self.stream.write(f"\r{self.label} [{bar}] {pct:3d}%  {done}/{self.total} {extra[:30]:<30}")
        self.stream.flush()


def human_bytes(n: int) -> str:
    value = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{value:.1f} GB"


def print_json(data) -> None:
    json.dump(data, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")


def chunked(items: Iterable, size: int) -> Iterator[list]:
    batch = []
    for item in items:
        batch.append(item)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch
