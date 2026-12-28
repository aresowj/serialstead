"""Canonical source layout: <work-slug>/work.yaml + <nn-chapter-title>.md

The canonical form is what `ingest` consumes and what `bootstrap` writes. It is
deliberately boring: one directory per work, numbered markdown files, one YAML
metadata file. No database, no git.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .lang import normalize_lang
from .util import ensure_dir, slugify, tag_tokens, write_text_atomic

CHAPTER_SUFFIXES = (".md", ".markdown", ".txt")
WORK_META_NAMES = ("work.yaml", "work.yml", "work.json", "meta.yaml", "meta.yml")
CHAPTER_NUM_RE = re.compile(r"^(?P<num>\d{1,4})[-_.\s]*(?P<rest>.*)$")


# ---- A tiny YAML subset --------------------------------------------------------
# The project must not need PyYAML installed just to read a plan/metadata file,
# so we implement the small, predictable subset we actually emit: scalars,
# quoted scalars, inline lists, and block lists of scalars or flat mappings.

def dump_yaml(data, indent: int = 0) -> str:
    pad = "  " * indent
    lines: list[str] = []
    if isinstance(data, dict):
        for key, value in data.items():
            if isinstance(value, dict):
                lines.append(f"{pad}{key}:")
                lines.extend(dump_yaml(value, indent + 1).splitlines())
            elif isinstance(value, list):
                if not value:
                    lines.append(f"{pad}{key}: []")
                else:
                    lines.append(f"{pad}{key}:")
                    lines.extend(_dump_list(value, indent + 1))
            else:
                lines.append(f"{pad}{key}: {scalar(value)}")
    elif isinstance(data, list):
        lines.extend(_dump_list(data, indent))
    else:
        lines.append(f"{pad}{scalar(data)}")
    return "\n".join(lines)


def _dump_list(items: list, indent: int) -> list[str]:
    pad = "  " * indent
    lines: list[str] = []
    for item in items:
        if isinstance(item, dict):
            if not item:
                lines.append(f"{pad}- {{}}")
                continue
            first = True
            for key, value in item.items():
                key_pad = f"{pad}- " if first else f"{pad}  "
                first = False
                if isinstance(value, dict):
                    lines.append(f"{key_pad}{key}:")
                    lines.extend(dump_yaml(value, indent + 2).splitlines())
                elif isinstance(value, list):
                    if not value:
                        lines.append(f"{key_pad}{key}: []")
                    else:
                        lines.append(f"{key_pad}{key}:")
                        lines.extend(_dump_list(value, indent + 2))
                else:
                    lines.append(f"{key_pad}{key}: {scalar(value)}")
        elif isinstance(item, list):
            lines.append(f"{pad}-")
            lines.extend(dump_yaml(item, indent + 1).splitlines())
        else:
            lines.append(f"{pad}- {scalar(item)}")
    return lines


def scalar(value) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return str(value)
    text = str(value)
    if text == "" or re.search(r"[:#\-{}\[\],&*?|<>=!%@`\"']", text) or text != text.strip() or text.lower() in {
        "null", "true", "false", "yes", "no", "on", "off", "~",
    } or re.match(r"^[\d.+-]+$", text):
        return json.dumps(text, ensure_ascii=False)
    return text


def parse_yaml(text: str) -> dict:
    """Parse the YAML subset produced by dump_yaml (no block scalars/anchors)."""
    raw_lines = text.replace("\r\n", "\n").split("\n")
    lines: list[tuple[int, str]] = []
    for n, raw in enumerate(raw_lines, start=1):
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if "\t" in raw[: len(raw) - len(raw.lstrip())]:
            raise ValueError(f"tabs are not allowed for indentation (line {n})")
        lines.append((len(raw) - len(raw.lstrip(" ")), raw.strip()))

    if not lines:
        return {}

    value, _ = _parse_block(lines, 0, lines[0][0])
    return value if isinstance(value, dict) else {"value": value}


def _parse_block(lines: list[tuple[int, str]], pos: int, indent: int):
    if pos >= len(lines):
        return {}, pos
    is_list = lines[pos][1].startswith("- ") or lines[pos][1] == "-"
    if is_list:
        return _parse_list(lines, pos, indent)
    return _parse_map(lines, pos, indent)


def _parse_list(lines: list[tuple[int, str]], pos: int, indent: int):
    items: list = []
    while pos < len(lines):
        line_indent, content = lines[pos]
        if line_indent < indent:
            break
        if line_indent > indent:
            raise ValueError(f"unexpected indentation near: {content!r}")
        if not (content.startswith("- ") or content == "-"):
            break
        item_text = content[1:].strip()
        pos += 1
        if not item_text:
            # Nested block under a bare dash.
            if pos < len(lines) and lines[pos][0] > indent:
                value, pos = _parse_block(lines, pos, lines[pos][0])
            else:
                value = None
            items.append(value)
            continue
        if ":" in item_text and not item_text.startswith(("'", '"')) and re.match(r"^[^:\s][^:]*:", item_text):
            key, _, rest = item_text.partition(":")
            mapping: dict = {key.strip(): parse_scalar(rest.strip())}
            # Continuation keys at deeper indentation belong to this mapping.
            while pos < len(lines) and lines[pos][0] > indent:
                sub_indent, sub_content = lines[pos]
                if ":" not in sub_content:
                    pos += 1
                    continue
                sub_key, _, sub_rest = sub_content.partition(":")
                sub_key = sub_key.strip()
                if sub_rest.strip():
                    mapping[sub_key] = parse_scalar(sub_rest.strip())
                    pos += 1
                else:
                    pos += 1
                    if pos < len(lines) and lines[pos][0] > sub_indent:
                        mapping[sub_key], pos = _parse_block(lines, pos, lines[pos][0])
                    elif pos < len(lines) and lines[pos][0] == sub_indent and lines[pos][1].startswith("- "):
                        mapping[sub_key], pos = _parse_list(lines, pos, sub_indent)
                    else:
                        mapping[sub_key] = None
                void = sub_indent
            items.append(mapping)
            continue
        items.append(parse_scalar(item_text))
        # Deeper lines after a scalar list item are ignored (invalid for our format).
    return items, pos


def _parse_map(lines: list[tuple[int, str]], pos: int, indent: int):
    mapping: dict = {}
    while pos < len(lines):
        line_indent, content = lines[pos]
        if line_indent < indent:
            break
        if line_indent > indent:
            break
        if content.startswith("- "):
            break
        if ":" not in content:
            pos += 1
            continue
        key, _, rest = content.partition(":")
        key = key.strip()
        rest = rest.strip()
        pos += 1
        if rest:
            mapping[key] = parse_scalar(rest)
            continue
        if pos < len(lines) and lines[pos][0] > indent:
            mapping[key], pos = _parse_block(lines, pos, lines[pos][0])
        elif pos < len(lines) and lines[pos][0] == indent and lines[pos][1].startswith("- "):
            mapping[key], pos = _parse_list(lines, pos, indent)
        else:
            mapping[key] = None
    return mapping, pos


def parse_scalar(text: str):
    if text in ("null", "~", ""):
        return None
    if text == "true":
        return True
    if text == "false":
        return False
    if text in ("[]", "{}"):
        return [] if text == "[]" else {}
    if text.startswith("[") and text.endswith("]"):
        inner = text[1:-1].strip()
        if not inner:
            return []
        return [parse_scalar(p.strip()) for p in _split_inline(inner)]
    if text.startswith('"') and text.endswith('"') and len(text) >= 2:
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text[1:-1]
    if text.startswith("'") and text.endswith("'") and len(text) >= 2:
        return text[1:-1].replace("''", "'")
    if re.match(r"^-?\d+$", text):
        return int(text)
    if re.match(r"^-?\d*\.\d+$", text):
        return float(text)
    return text


def _split_inline(text: str) -> list[str]:
    parts, buf, quote = [], [], None
    for ch in text:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
            buf.append(ch)
        elif ch == ",":
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return parts


# ---- Layout -------------------------------------------------------------------
@dataclass
class ChapterFile:
    path: Path
    rel_path: str
    slug: str
    number: int
    title: str
    # True when `number` came from the source (e.g. a "… (7)" chapter banner)
    # rather than from the staging order.
    number_explicit: bool = False
    volume_num: int = 1
    volume_label: str | None = None
    text: str = ""
    encoding: str = "utf-8"
    sha256: str = ""


@dataclass
class WorkSource:
    directory: Path
    slug: str
    title: str
    author: str | None = None
    kind: str = "novel"
    status: str = "completed"
    summary: str | None = None
    tags: list[str] = field(default_factory=list)
    collections: list[str] = field(default_factory=list)
    cover: str | None = None
    # zh-Hans | zh-Hant | ja | None (detect at read time). Never invented for
    # user YAML; export round-trips whatever the API holds.
    lang: str | None = None
    # True when work.yaml has a `tags:` key at all (even `tags: []`). Only a
    # declaration may remove tags, otherwise a re-import of a work without tags
    # would wipe every tag added in the browser.
    tags_declared: bool = False
    chapters: list[ChapterFile] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def sorted_chapters(self) -> list[ChapterFile]:
        return sorted(self.chapters, key=lambda c: (c.volume_num, c.number, c.slug))

    def to_meta(self) -> dict:
        meta = {
            "slug": self.slug,
            "title": self.title,
            "kind": self.kind,
            "status": self.status,
        }
        if self.author:
            meta["author"] = self.author
        if self.summary:
            meta["summary"] = self.summary
        if self.tags:
            meta["tags"] = list(self.tags)
        if self.collections:
            meta["collections"] = list(self.collections)
        if self.cover:
            meta["cover"] = self.cover
        if self.lang:
            meta["lang"] = self.lang
        return meta


def split_frontmatter(text: str) -> tuple[dict, str]:
    """Extract a leading `---` YAML block (if present): returns (meta, body)."""
    if not text.startswith("---"):
        return {}, text
    lines = text.split("\n")
    if lines[0].strip() != "---":
        return {}, text
    closing = None
    for i in range(1, min(len(lines), 400)):
        if lines[i].strip() in ("---", "..."):
            closing = i
            break
    if closing is None:
        return {}, text
    block = "\n".join(lines[1:closing])
    try:
        meta = parse_yaml(block)
    except ValueError:
        return {}, text
    if not isinstance(meta, dict):
        return {}, text
    body = "\n".join(lines[closing + 1 :])
    return meta, body.lstrip("\n")


def work_meta_path(work_dir: Path) -> Path | None:
    for name in WORK_META_NAMES:
        candidate = work_dir / name
        if candidate.exists():
            return candidate
    return None


def read_work_meta(work_dir: Path) -> dict:
    meta_path = work_meta_path(work_dir)
    if not meta_path:
        return {}
    raw = meta_path.read_text(encoding="utf-8-sig")
    if meta_path.suffix == ".json":
        try:
            return json.loads(raw) or {}
        except json.JSONDecodeError as exc:
            raise ValueError(f"{meta_path}: invalid JSON: {exc}") from exc
    try:
        return parse_yaml(raw) or {}
    except ValueError as exc:
        raise ValueError(f"{meta_path}: {exc}") from exc


def write_work_meta(work_dir: Path, source: WorkSource) -> Path:
    ensure_dir(work_dir)
    path = work_dir / "work.yaml"
    body = "# Canonical work metadata (edit freely; re-run `ingest --dry-run` to preview)\n"
    body += dump_yaml(source.to_meta()) + "\n"
    write_text_atomic(path, body)
    return path


def chapter_filename(number: int, title: str, suffix: str = ".md") -> str:
    safe = slugify(title, max_length=60, fallback="chapter")
    return f"{number:03d}-{safe}{suffix}"


def parse_chapter_filename(filename: str) -> tuple[int | None, str]:
    stem = Path(filename).stem
    match = CHAPTER_NUM_RE.match(stem)
    if not match:
        return None, stem.replace("_", " ").replace("-", " ").strip()
    number = int(match.group("num"))
    rest = match.group("rest").strip(" -_.")
    title = rest.replace("_", " ").strip() or f"Chapter {number}"
    return number, title


def detect_chapter_slug(number: int, title: str, existing: set[str]) -> str:
    base = slugify(f"{number:03d}-{title}", max_length=72, fallback=f"chapter-{number}")
    slug, n = base, 2
    while slug in existing:
        slug = f"{base}-{n}"
        n += 1
    return slug


def scan_work_dir(work_dir: Path) -> WorkSource:
    """Read a canonical work directory into a WorkSource (no hashing yet)."""
    meta = read_work_meta(work_dir)
    dir_slug = slugify(work_dir.name, fallback="work")
    slug = slugify(str(meta.get("slug") or dir_slug), fallback=dir_slug)
    title = str(meta.get("title") or work_dir.name)
    source = WorkSource(
        directory=work_dir,
        slug=slug,
        title=title,
        author=_opt_str(meta.get("author")),
        kind=_norm_kind(meta.get("kind")),
        status=_norm_status(meta.get("status")),
        summary=_opt_str(meta.get("summary")),
        tags=_normalize_tags(meta.get("tags")),
        collections=[str(c) for c in (meta.get("collections") or []) if str(c).strip()],
        cover=_opt_str(meta.get("cover")),
        lang=normalize_lang(meta.get("lang")),
        tags_declared="tags" in meta,
    )

    taken: set[str] = set()
    files = []
    for candidate in sorted(work_dir.rglob("*")):
        if not candidate.is_file() or candidate.suffix.lower() not in CHAPTER_SUFFIXES:
            continue
        rel = candidate.relative_to(work_dir)
        if any(part.startswith(".") for part in rel.parts):
            continue
        # Never treat media/cover directories as chapters.
        if len(rel.parts) > 1 and rel.parts[0].lower() in ("media", "images", "covers", "assets"):
            continue
        files.append(candidate)
    for index, path in enumerate(files, start=1):
        number, raw_title = parse_chapter_filename(path.name)
        if number is None:
            number = index
            source.warnings.append(f"{path.name}: no leading number, using position {index}")
        slug_value = detect_chapter_slug(number, raw_title, taken)
        taken.add(slug_value)
        volume_num, volume_label = _volume_from_path(path, work_dir)
        source.chapters.append(
            ChapterFile(
                path=path,
                rel_path=path.relative_to(work_dir).as_posix(),
                slug=slug_value,
                number=number,
                title=raw_title,
                volume_num=volume_num,
                volume_label=volume_label,
            )
        )

    if not source.chapters:
        source.warnings.append("no chapter files (.md/.txt) found")
    return source


def _volume_from_path(path: Path, work_dir: Path) -> tuple[int, str | None]:
    """`vol-2/003-chapter.md` → (2, 'vol-2'); top-level files → (1, None)."""
    try:
        rel = path.relative_to(work_dir)
    except ValueError:
        return 1, None
    if len(rel.parts) < 2:
        return 1, None
    folder = rel.parts[0]
    match = re.search(r"(?:vol(?:ume)?|book|part|部|卷)[-_\s]*(\d+)", folder, re.IGNORECASE)
    if match:
        return int(match.group(1)), folder
    return 1, folder


def _opt_str(value) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _normalize_tags(value) -> list[str]:
    """Canonical tag names; one YAML entry may carry several space-separated tags."""
    if isinstance(value, str):
        value = [value]
    out: list[str] = []
    for raw in value or []:
        for tag in tag_tokens(raw):
            if tag not in out:
                out.append(tag)
    return out


def _norm_kind(value) -> str:
    text = str(value or "novel").strip().lower()
    alias = {"book": "novel", "story": "novel", "essay": "article", "post": "article", "memo": "note", "notes": "note"}
    text = alias.get(text, text)
    return text if text in ("novel", "article", "note") else "novel"


def _norm_status(value) -> str:
    text = str(value or "completed").strip().lower()
    alias = {"complete": "completed", "done": "completed", "finished": "completed", "ongoing": "ongoing",
             "wip": "ongoing", "one-shot": "oneshot", "oneshot": "oneshot", "single": "oneshot"}
    text = alias.get(text, text)
    return text if text in ("ongoing", "completed", "oneshot") else "completed"


def write_work_dir(root_dir: Path, source: WorkSource, overwrite: bool = False) -> Path:
    """Materialise a WorkSource under `root_dir/<slug>/`."""
    work_dir = ensure_dir(root_dir / source.slug)
    write_work_meta(work_dir, source)
    used: set[Path] = set()
    for chapter in source.chapters:
        suffix = chapter.path.suffix if chapter.path.suffix.lower() in CHAPTER_SUFFIXES else ".md"
        directory = work_dir if chapter.volume_num == 1 else ensure_dir(work_dir / f"vol-{chapter.volume_num}")
        target = directory / chapter_filename(chapter.number, chapter.title, suffix)
        # Two titles can normalize to the same filename even within a volume.
        base = target.stem
        counter = 2
        while target in used:
            target = directory / f"{base}-{counter}{suffix}"
            counter += 1
        used.add(target)
        if target.exists() and not overwrite and target.read_text(encoding="utf-8", errors="ignore").strip():
            continue
        write_text_atomic(target, chapter.text if chapter.text.endswith("\n") else chapter.text + "\n")
    return work_dir
