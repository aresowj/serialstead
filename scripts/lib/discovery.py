"""Discovery & audit for `bootstrap`: turn an unorganized folder into work candidates.

The scanner is read-only with respect to the raw folder. It produces a
`DiscoveryReport` that the plan builder turns into a human-editable YAML plan.
"""

from __future__ import annotations

import mimetypes
import os
import re
from dataclasses import dataclass, field, replace
from pathlib import Path

from .clean import clean_text
from .layout import split_frontmatter
from .lang import detect_lang, normalize_lang
from .splitter import SplitPlan, auto_split, detect_pattern, preview
from .text import DecodedText, decode_bytes, html_title_suggestion, html_to_markdown, normalize_text
from .util import (
    CHAPTER_INLINE_LIMIT_BYTES,
    CHAPTER_SPLIT_TARGET_BYTES,
    count_words,
    human_bytes,
    sha256_bytes,
    sha256_file,
    slugify,
    unique_slug,
    utf8_len,
)

TEXT_SUFFIXES = {".txt", ".md", ".markdown", ".text"}
HTML_SUFFIXES = {".html", ".htm", ".xhtml"}
EPUB_SUFFIXES = {".epub"}
MEDIA_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg", ".mp3", ".m4a", ".mp4", ".webm"}
IGNORE_NAMES = {".DS_Store", "Thumbs.db", "desktop.ini"}
IGNORE_DIRS = {".git", ".svn", "__MACOSX", "node_modules", ".obsidian", ".trash"}

# Folders whose names imply the kind of the work inside.
# Category folders hold many works. Keep these *plural* (or clearly generic) so a
# work folder named "book" or "story" is not mistaken for a category.
ARTICLE_DIRS = re.compile(r"(articles|essays|posts|blogs|writing|clippings)", re.IGNORECASE)
NOTE_DIRS = re.compile(r"(notes|memos|journal|diary|scratch)", re.IGNORECASE)
NOVEL_DIRS = re.compile(r"(novels|books|stories|fiction|series)", re.IGNORECASE)
MEDIA_DIRS = re.compile(r"(covers|images|media|art|artwork|assets|pictures)", re.IGNORECASE)


@dataclass
class MediaFile:
    path: Path
    rel_path: str
    size: int
    sha256: str
    mime: str
    role: str = "inline"  # 'cover' | 'inline'


@dataclass
class DiscoveredFile:
    path: Path
    rel_path: str
    size: int
    sha256: str
    decoded: DecodedText
    text: str  # normalized markdown/text
    warnings: list[str] = field(default_factory=list)
    meta: dict = field(default_factory=dict)


@dataclass
class DiscoveredWork:
    key: str  # stable id for the plan
    title: str
    author: str | None
    slug: str
    kind: str
    files: list[DiscoveredFile] = field(default_factory=list)
    monolithic: bool = False
    split_plan: SplitPlan | None = None
    detected_pattern: str | None = None
    tags: list[str] = field(default_factory=list)
    lang: str | None = None
    cover: MediaFile | None = None
    media: list[MediaFile] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    notes: str | None = None

    @property
    def total_bytes(self) -> int:
        return sum(f.size for f in self.files) + sum(m.size for m in self.media) + (self.cover.size if self.cover else 0)

    @property
    def total_words(self) -> int:
        if self.split_plan and self.split_plan.chapters:
            return sum(count_words(ch.text) for ch in self.split_plan.chapters)
        return sum(count_words(f.text) for f in self.files)

    @property
    def chapter_count(self) -> int:
        if self.split_plan and self.split_plan.chapters:
            return len(self.split_plan.chapters)
        return max(1, len(self.files))


@dataclass
class DiscoveryReport:
    raw_dir: Path
    works: list[DiscoveredWork] = field(default_factory=list)
    media: list[MediaFile] = field(default_factory=list)
    skipped: list[dict] = field(default_factory=list)
    unreadable: list[dict] = field(default_factory=list)
    duplicates: list[dict] = field(default_factory=list)
    oversized: list[dict] = field(default_factory=list)
    encoding_counts: dict[str, int] = field(default_factory=dict)
    total_files: int = 0
    total_bytes: int = 0

    def summary(self) -> dict:
        return {
            "raw_dir": str(self.raw_dir),
            "works": len(self.works),
            "novels": sum(1 for w in self.works if w.kind == "novel"),
            "articles": sum(1 for w in self.works if w.kind == "article"),
            "notes": sum(1 for w in self.works if w.kind == "note"),
            "chapters": sum(w.chapter_count for w in self.works),
            "text_files": self.total_files,
            "media_files": len(self.media),
            "total_bytes": self.total_bytes,
            "encodings": dict(sorted(self.encoding_counts.items())),
            "duplicates": len(self.duplicates),
            "unreadable": len(self.unreadable),
            "skipped": len(self.skipped),
            "oversized_files": len(self.oversized),
        }


def iter_files(raw_dir: Path) -> tuple[list[Path], list[dict]]:
    """Recursively list candidate files, skipping noise directories."""
    files: list[Path] = []
    skipped: list[dict] = []
    for root, dirs, names in os.walk(raw_dir):
        dirs[:] = sorted(d for d in dirs if d not in IGNORE_DIRS and not d.startswith("."))
        for name in sorted(names):
            if name in IGNORE_NAMES or name.startswith("."):
                continue
            path = Path(root) / name
            suffix = path.suffix.lower()
            if suffix in TEXT_SUFFIXES or suffix in HTML_SUFFIXES or suffix in EPUB_SUFFIXES or suffix in MEDIA_SUFFIXES:
                files.append(path)
            else:
                skipped.append({"path": str(path.relative_to(raw_dir)), "reason": f"unsupported extension {suffix or '(none)'}"})
    return files, skipped


def discover(
    raw_dir: Path,
    *,
    split_threshold: int = CHAPTER_INLINE_LIMIT_BYTES,
    per_file: bool = False,
    clean: bool = True,
) -> DiscoveryReport:
    if not raw_dir.exists():
        raise FileNotFoundError(f"raw directory not found: {raw_dir}")
    if not raw_dir.is_dir():
        raise NotADirectoryError(f"not a directory: {raw_dir}")

    report = DiscoveryReport(raw_dir=raw_dir)
    files, skipped = iter_files(raw_dir)
    report.skipped = skipped

    text_files: list[DiscoveredFile] = []
    media: list[MediaFile] = []
    hashes: dict[str, list[str]] = {}

    for path in files:
        rel = path.relative_to(raw_dir).as_posix()
        suffix = path.suffix.lower()
        try:
            stat = path.stat()
        except OSError as exc:
            report.unreadable.append({"path": rel, "reason": str(exc)})
            continue
        if stat.st_size == 0:
            report.unreadable.append({"path": rel, "reason": "empty file"})
            continue
        file_hash = sha256_file(path)
        report.total_files += 1
        report.total_bytes += stat.st_size
        hashes.setdefault(file_hash, []).append(rel)

        if suffix in MEDIA_SUFFIXES:
            media.append(
                MediaFile(
                    path=path,
                    rel_path=rel,
                    size=stat.st_size,
                    sha256=file_hash,
                    mime=mimetypes.guess_type(path.name)[0] or "application/octet-stream",
                    role=_guess_media_role(Path(rel)),
                )
            )
            continue

        try:
            raw_bytes = path.read_bytes()
            decoded = decode_bytes(raw_bytes, filename=path.name)
            html_title: str | None = None
            if suffix in HTML_SUFFIXES:
                text = html_to_markdown(decoded.text)
                decoded.encoding = decoded.encoding or "utf-8"
                html_title = html_title_suggestion(decoded.text)
            elif suffix in EPUB_SUFFIXES:
                text, html_title = _read_epub(path)
                if not text:
                    raise ValueError("EPUB contained no readable text")
            else:
                text = normalize_text(decoded.text)
        except Exception as exc:  # noqa: BLE001 - surfaced to the user
            report.unreadable.append({"path": rel, "reason": f"{type(exc).__name__}: {exc}"})
            continue

        cleaned = clean_text(text, drop_junk=clean)
        text = cleaned.text
        clean_warnings = [f"clean: {w}" for w in cleaned.warnings]

        if not text.strip():
            report.unreadable.append({"path": rel, "reason": "no readable text after normalization"})
            continue

        report.encoding_counts[decoded.encoding] = report.encoding_counts.get(decoded.encoding, 0) + 1
        size = utf8_len(text)
        if size > split_threshold:
            report.oversized.append({"path": rel, "bytes": size})
        meta, body = split_frontmatter(text)
        if meta:
            text = normalize_text(body)
            size = utf8_len(text)
        if html_title:
            meta = {**meta, "html_title": html_title}
        df = DiscoveredFile(
            path=path,
            rel_path=rel,
            size=size,
            sha256=sha256_bytes(text.encode("utf-8")),
            decoded=decoded,
            text=text,
            warnings=list(decoded.warnings) + clean_warnings,
            meta=meta,
        )
        text_files.append(df)

    for file_hash, paths in hashes.items():
        if len(paths) > 1:
            report.duplicates.append({"sha256": file_hash, "paths": paths})

    report.media = [m for m in media if m.role == "inline"]
    report.works = _group_into_works(raw_dir, text_files, media, per_file=per_file)
    for work in report.works:
        if work.split_plan:
            for ch in work.split_plan.chapters:
                if ch.byte_size > CHAPTER_INLINE_LIMIT_BYTES:
                    work.warnings.append(
                        f"chapter “{ch.title}” is {human_bytes(ch.byte_size)} (>80 KB); will need splitting or R2 spillover"
                    )
    return report


def _clean_warnings(members: list[DiscoveredFile]) -> list[str]:
    """Unique junk-line notices so `bootstrap --scan` shows what was dropped."""
    notes: list[str] = []
    for member in members:
        for warning in member.warnings:
            if warning.startswith("clean: ") and warning not in notes:
                notes.append(warning)
    return notes


def _guess_media_role(rel: Path) -> str:
    name = rel.name.lower()
    parent = rel.parent.name.lower() if rel.parent.name else ""
    if re.search(r"(cover|front|jacket|thumb)", name):
        return "cover"
    if MEDIA_DIRS.search(parent):
        return "cover" if re.search(r"cover", parent) else "inline"
    return "inline"


def _read_epub(path: Path) -> tuple[str, str | None]:
    """Extract reading-order text from an EPUB without third-party deps.

    Returns (normalized text, title suggested by the first document that
    states one), so a book named `2024-01-02 12.00.00.epub` still gets a
    real name from its own metadata.
    """
    import zipfile

    with zipfile.ZipFile(path) as zf:
        names = zf.namelist()
        opf = next((n for n in names if n.lower().endswith(".opf")), None)
        ordered: list[str] = []
        if opf:
            container = _parse_opf(zf.read(opf).decode("utf-8", errors="replace"))
            base = Path(opf).parent
            for href in container:
                candidate = (base / href).as_posix().lstrip("./")
                if candidate in names:
                    ordered.append(candidate)
        if not ordered:
            ordered = sorted(
                (n for n in names if n.lower().endswith((".xhtml", ".html", ".htm"))),
                key=lambda n: [int(p) if p.isdigit() else p for p in re.split(r"(\d+)", n)],
            )
        parts = []
        first_title: str | None = None
        for name in ordered:
            html = zf.read(name).decode("utf-8", errors="replace")
            md = html_to_markdown(html)
            if not md.strip():
                continue
            suggested = html_title_suggestion(html)
            if first_title is None and suggested:
                first_title = suggested
            if not re.search(r"(?m)^#{1,2}\s+\S", md) and suggested:
                md = f"# {suggested}\n\n{md}"
            parts.append(md.strip())
        return normalize_text("\n\n".join(parts)), first_title


def _parse_opf(opf_xml: str) -> list[str]:
    """Pull spine itemrefs -> manifest hrefs, in reading order."""
    manifest: dict[str, str] = {}
    for match in re.finditer(r"<item\b([^>]*)/?>", opf_xml, re.IGNORECASE):
        attrs = dict(re.findall(r'([\w:-]+)\s*=\s*"([^"]*)"', match.group(1)))
        if attrs.get("id") and attrs.get("href"):
            manifest[attrs["id"]] = attrs["href"]
    ordered = []
    for match in re.finditer(r"<itemref\b([^>]*)/?>", opf_xml, re.IGNORECASE):
        attrs = dict(re.findall(r'([\w:-]+)\s*=\s*"([^"]*)"', match.group(1)))
        href = manifest.get(attrs.get("idref", ""))
        if href:
            ordered.append(href)
    return ordered


def _group_into_works(
    raw_dir: Path,
    files: list[DiscoveredFile],
    media: list[MediaFile],
    *,
    per_file: bool = False,
) -> list[DiscoveredWork]:
    """Group files into works using a "work root" rule.

    The work root for a file is the nearest ancestor directory that is *not* a
    generic category folder (`novels/`, `articles/`, `notes/`, …). So:

      novels/The Gatekeeper/01.md  → work root `The Gatekeeper` (all files inside)
      articles/quantum-notes.md   → work root = the file itself (one work)
      notes/shopping.md           → work root = the file itself
      raw/loose-book.txt          → work root = the file itself

    Files sharing a work root are chapters of one work; each standalone file is
    its own 1-chapter work.

    With `per_file=True` the folder rule is skipped entirely and every text file
    becomes one work. Use it for exports where a folder is just a container of
    unrelated books (`remotely-save/vault/various/one.md`, `.../two.md`).
    """
    if per_file:
        return _one_work_per_file(raw_dir, files, media)

    roots: dict[str, dict] = {}
    for f in files:
        root_dir = _work_root(f.path.parent, raw_dir)
        key = str(root_dir) if root_dir else f.rel_path
        entry = roots.setdefault(key, {"root_dir": root_dir, "members": []})
        entry["members"].append(f)

    works: list[DiscoveredWork] = []
    taken_slugs: set[str] = set()
    used_media: set[str] = set()

    # Deterministic order: by the shared root (directory) then file name.
    ordered = sorted(roots.items(), key=lambda kv: (str(kv[1]["root_dir"] or kv[0]), _natural_key(kv[0])))

    for root_key, entry in ordered:
        root_dir = entry["root_dir"]
        members = sorted(entry["members"], key=lambda f: _natural_key(f.rel_path))
        directory = root_dir or members[0].path.parent
        title_guess, author = _guess_title_author(directory, members, raw_dir)
        kind = _guess_kind(directory, members, raw_dir)
        slug = unique_slug(slugify(title_guess, fallback=slugify(directory.name or "work", fallback="work")), taken_slugs)
        taken_slugs.add(slug)
        work = DiscoveredWork(
            key="pending",
            title=title_guess,
            author=author,
            slug=slug,
            kind=kind,
        )
        work.files = members
        merged_tags: list[str] = []
        for member in members:
            for tag in (getattr(member, "meta", {}) or {}).get("tags") or []:
                if str(tag).strip() and str(tag).strip() not in merged_tags:
                    merged_tags.append(str(tag).strip())
        work.tags = merged_tags
        work.lang = _detect_work_lang(members)
        work.warnings.extend(_clean_warnings(members))
        work.monolithic = len(members) == 1
        if work.monolithic:
            f = members[0]
            work.detected_pattern = detect_pattern(f.text)
            if work.detected_pattern or utf8_len(f.text) > CHAPTER_INLINE_LIMIT_BYTES:
                plan = auto_split(f.text, max_bytes=min(CHAPTER_INLINE_LIMIT_BYTES, CHAPTER_SPLIT_TARGET_BYTES))
                if plan.count > 1:
                    work.split_plan = plan

        # Inline media in the work's subtree. A loose file in a category folder
        # (articles/pic.md) also owns images under articles/images/.
        scope_dir = root_dir
        if scope_dir is None and directory != raw_dir:
            scope_dir = directory
        scope = _media_scope(scope_dir, raw_dir)
        candidates = [
            m for m in media
            if m.rel_path not in used_media
            and m.role != "cover"
            and _media_in_scope(m.rel_path, scope, scope_dir, raw_dir)
        ]
        work.media = candidates
        for m in candidates:
            used_media.add(m.rel_path)
        works.append(work)

    # Covers: match by name similarity (cover-gatekeeper.png → the-gatekeeper),
    # then by containing directory. Never grab an unrelated cover just because
    # it is the only image around.
    unattached = [m for m in media if m.role == "cover" and m.rel_path not in used_media]
    for cover in unattached:
        target = _match_cover(cover, works)
        if target and target.cover is None:
            target.cover = cover
            used_media.add(cover.rel_path)

    works.sort(key=lambda w: w.title.lower())
    for i, work in enumerate(works, start=1):
        work.key = f"work-{i:03d}"
    return works


def _one_work_per_file(
    raw_dir: Path,
    files: list[DiscoveredFile],
    media: list[MediaFile],
) -> list[DiscoveredWork]:
    """One work per text file, regardless of which folder it happens to sit in."""
    works: list[DiscoveredWork] = []
    taken_slugs: set[str] = set()
    used_media: set[str] = set()

    for f in sorted(files, key=lambda item: _natural_key(item.rel_path)):
        title, author = _title_from_file(f)
        f = _strip_title_heading(f, title)
        stem = f.path.stem
        slug = unique_slug(slugify(title, fallback=slugify(stem, fallback="work")), taken_slugs)
        taken_slugs.add(slug)

        # One file may still contain many chapters. In per-file mode always look
        # for headings: the file *is* the book, so `#`/`##` chapters are the
        # natural structure even when the file is small enough to inline.
        split_plan = _plan_for_file(f)
        work = DiscoveredWork(
            key="pending",
            title=title,
            author=author,
            slug=slug,
            # A file with real chapters is a novel even if it is short; explicit
            # metadata or an `articles/`-style folder still wins.
            kind=_explicit_kind(f, raw_dir)
            or ("novel" if split_plan and split_plan.count > 1 else _guess_kind(f.path.parent, [f], raw_dir)),
        )
        work.files = [f]
        merged_tags: list[str] = []
        for tag in (getattr(f, "meta", {}) or {}).get("tags") or []:
            if str(tag).strip() and str(tag).strip() not in merged_tags:
                merged_tags.append(str(tag).strip())
        work.tags = merged_tags

        work.monolithic = True
        work.lang = _detect_work_lang([f])
        work.warnings.extend(_clean_warnings([f]))
        work.detected_pattern = detect_pattern(f.text)
        if split_plan and split_plan.count > 1:
            work.split_plan = split_plan

        # Media belongs to this work only if it shares the file's stem and folder;
        # a folder of many books must not hand the same images to all of them.
        candidates = [
            m for m in media
            if m.rel_path not in used_media
            and m.role != "cover"
            and m.path.parent == f.path.parent
            and Path(m.rel_path).stem.lower() == stem.lower()
        ]
        work.media = candidates
        for m in candidates:
            used_media.add(m.rel_path)
        works.append(work)

    # Covers are matched by name similarity, same as folder mode.
    unattached = [m for m in media if m.role == "cover" and m.rel_path not in used_media]
    for cover in unattached:
        target = _match_cover(cover, works)
        if target and target.cover is None:
            target.cover = cover
            used_media.add(cover.rel_path)

    works.sort(key=lambda w: w.title.lower())
    for i, work in enumerate(works, start=1):
        work.key = f"work-{i:03d}"
    return works


def _strip_title_heading(f: DiscoveredFile, title: str) -> DiscoveredFile:
    """Drop a leading `# Title` line that just repeats the work title.

    An export like `# Salt Road\n\nChapter 1\n...` otherwise becomes three
    chapters: "Salt Road" (a one-line title), "Chapter 1", "Chapter 2". The title
    already lives in `work.yaml`, so the duplicate heading is noise.
    """
    lines = f.text.split("\n")
    index = 0
    while index < len(lines) and not lines[index].strip():
        index += 1
    if index >= len(lines):
        return f
    match = re.match(r"^#\s+(.+?)\s*$", lines[index].strip())
    if not match:
        return f

    rest = "\n".join(lines[index + 1 :])
    if not rest.strip():
        return f

    def words(value: str) -> list[str]:
        return [w for w in re.sub(r"[^\w\s]+", " ", value, flags=re.UNICODE).casefold().split() if w]

    heading_words, title_words = words(match.group(1)), words(title)
    if not title_words or not (
        heading_words == title_words
        or heading_words[-len(title_words):] == title_words
        or heading_words[: len(title_words)] == title_words
    ):
        return f

    body = rest.lstrip("\n")
    return replace(
        f,
        text=body,
        size=utf8_len(body),
        sha256=sha256_bytes(body.encode("utf-8")),
    )


def _plan_for_file(f: DiscoveredFile) -> SplitPlan | None:
    return auto_split(f.text, max_bytes=min(CHAPTER_INLINE_LIMIT_BYTES, CHAPTER_SPLIT_TARGET_BYTES))


def _explicit_kind(f: DiscoveredFile, raw_dir: Path) -> str | None:
    """Kind stated by metadata or a category folder; None if the file is neutral."""
    meta_kind = str((getattr(f, "meta", {}) or {}).get("kind") or "").strip().lower()
    if meta_kind in ("novel", "article", "note"):
        return meta_kind
    try:
        rel = f.path.parent.relative_to(raw_dir)
    except ValueError:
        return None
    for segment in rel.parts:
        if ARTICLE_DIRS.fullmatch(segment):
            return "article"
        if NOVEL_DIRS.fullmatch(segment):
            return "novel"
        if NOTE_DIRS.fullmatch(segment):
            return "note"
    return None


def _title_from_file(f: DiscoveredFile) -> tuple[str, str | None]:
    """Title/author for a single file: the filename wins, metadata is a fallback.

    In a vault of one-book-per-file, the filename is the name the owner chose and
    the first `# Heading` is usually a site banner or "Chapter 1", so the filename
    is the better novel name. Only a degenerate filename (a bare timestamp, a
    number) falls back to frontmatter, a `Title:` line, or the first H1.
    """
    meta = getattr(f, "meta", {}) or {}
    author = str(meta.get("author") or "").strip() or None

    for line in f.text.split("\n")[:8]:
        m = re.match(r"^\s*(?:#+\s*)?(?:author|作者)\s*[:：]\s*(.+)$", line, re.IGNORECASE)
        if m and not author:
            author = m.group(1).strip()
            break

    from_name = _title_from_filename(f.path.stem)
    if from_name:
        return from_name, author

    title_line = None
    for line in f.text.split("\n")[:8]:
        m = re.match(r"^\s*(?:#+\s*)?(?:title|书名|标题)\s*[:：]\s*(.+)$", line, re.IGNORECASE)
        if m:
            title_line = m.group(1).strip()
            break
    if title_line:
        return title_line, author
    if meta.get("title"):
        return str(meta["title"]).strip(), author
    if meta.get("html_title"):
        return str(meta["html_title"]).strip(), author

    for line in f.text.split("\n")[:6]:
        m = re.match(r"^#\s+(\S.*)$", line)
        if m:
            return m.group(1).strip(), author
    return _nicify(f.path.stem) or "Untitled", author


def _title_from_filename(stem: str) -> str | None:
    """A readable title from a filename, or None when it carries no name.

    `07_The-Gate` -> `The Gate`; `2024-01-02 12.00.00` -> None (no words).
    """
    cleaned = re.sub(r"^\d{1,6}[-_.\s]+", "", stem)
    cleaned = cleaned.replace("_", " ").replace("-", " ").strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    # Needs at least one letter: timestamps, ids and "001" are not names.
    if not cleaned or not re.search(r"[^\W\d_]", cleaned, re.UNICODE):
        return None
    return _nicify(cleaned) or None


def _work_root(directory: Path, raw_dir: Path) -> Path | None:
    """Nearest non-category ancestor; None if the file is directly in a category dir."""
    if directory == raw_dir:
        return None
    if _is_category(directory.name):
        return None
    return directory


def _is_category(name: str) -> bool:
    return bool(
        ARTICLE_DIRS.fullmatch(name)
        or NOTE_DIRS.fullmatch(name)
        or NOVEL_DIRS.fullmatch(name)
        or MEDIA_DIRS.fullmatch(name)
        or re.fullmatch(r"(?i)(texts?|txt|markdown|md|sources?|raw|input|content|library|import|inbox|unsorted|misc)", name)
    )


def _match_cover(cover: MediaFile, works: list[DiscoveredWork]) -> DiscoveredWork | None:
    """Find the work whose slug/title shares a meaningful token with the cover name."""
    stem = re.sub(r"[^a-z0-9\u3400-\u9fff]+", "", Path(cover.rel_path).stem.lower())
    stem = re.sub(r"^(cover|front|jacket|art|image)+", "", stem)
    if not stem:
        return None
    scored: list[tuple[int, DiscoveredWork]] = []
    for work in works:
        slug = re.sub(r"[^a-z0-9\u3400-\u9fff]+", "", work.slug.lower())
        title = re.sub(r"[^a-z0-9\u3400-\u9fff]+", "", work.title.lower())
        if not slug:
            continue
        if stem == slug or stem == title:
            scored.append((100, work))
        elif stem in slug or slug in stem:
            scored.append((60 + min(len(stem), len(slug)), work))
        elif len(stem) >= 4 and (stem in title or title in stem):
            scored.append((40, work))
    if not scored:
        return None
    scored.sort(key=lambda item: item[0], reverse=True)
    return scored[0][1]


def _media_scope(root_dir: Path | None, raw_dir: Path) -> str:
    if root_dir is None:
        return "."
    try:
        return root_dir.relative_to(raw_dir).as_posix()
    except ValueError:
        return "."


def _media_in_scope(rel_path: str, scope: str, root_dir: Path | None, raw_dir: Path) -> bool:
    """Media counts for a work if it's beside it or under a media subfolder."""
    parent = rel_path.rsplit("/", 1)[0] if "/" in rel_path else ""
    if scope == ".":
        return parent == "" or bool(MEDIA_DIRS.fullmatch(parent.split("/")[0] if parent else ""))
    if parent == scope:
        return True
    if parent.startswith(scope + "/"):
        sub = parent[len(scope) + 1 :].split("/")[0]
        return bool(MEDIA_DIRS.fullmatch(sub))
    return False


def _natural_key(value: str):
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", value)]


def _guess_title_author(directory: Path, members: list[DiscoveredFile], raw_dir: Path) -> tuple[str, str | None]:
    """Pick a title from metadata, the folder name, first heading, or filename."""
    author = None
    for f in members:
        meta = getattr(f, "meta", {}) or {}
        if meta.get("author"):
            author = str(meta["author"]).strip()
        if meta.get("title"):
            return str(meta["title"]).strip(), author
    for f in members:
        head = f.text.split("\n")[:6]
        for line in head:
            m = re.match(r"^\s*(?:#+\s*)?(?:title|书名|标题)\s*[:：]\s*(.+)$", line, re.IGNORECASE)
            if m:
                return m.group(1).strip(), author
            m = re.match(r"^\s*(?:#+\s*)?(?:author|作者)\s*[:：]\s*(.+)$", line, re.IGNORECASE)
            if m:
                author = m.group(1).strip()

    if directory != raw_dir and not _is_category(directory.name):
        name = directory.name
        cleaned = re.sub(r"^\d{1,3}[-_.\s]+", "", name).replace("_", " ").strip()
        if cleaned:
            return _nicify(cleaned), author

    # Use a first-line H1 as the title if present, otherwise the filename.
    for f in members:
        for line in f.text.split("\n")[:4]:
            m = re.match(r"^#\s+(\S.*)$", line)
            if m:
                return m.group(1).strip(), author

    first = members[0]
    if first.path.stem and not re.match(r"^\d+$", first.path.stem):
        cleaned = re.sub(r"^\d{1,3}[-_.\s]+", "", first.path.stem).replace("_", " ").replace("-", " ").strip()
        if cleaned:
            return _nicify(cleaned), author

    # Fall back to the containing folder if it carries meaning.
    if directory != raw_dir and not _is_category(directory.name):
        return _nicify(directory.name.replace("_", " ").strip()), author
    return "Untitled", author


def _nicify(text: str) -> str:
    """Title-case all-lowercase ASCII names like `the-gatekeeper` or `book`."""
    if text and text.isascii() and not any(ch.isupper() for ch in text):
        return " ".join(word.capitalize() for word in text.split())
    return text


def _guess_kind(directory: Path, members: list[DiscoveredFile], raw_dir: Path) -> str:
    for f in members:
        meta_kind = str((getattr(f, "meta", {}) or {}).get("kind") or "").strip().lower()
        if meta_kind in ("novel", "article", "note"):
            return meta_kind
    rel = directory.relative_to(raw_dir).as_posix() if directory != raw_dir else ""
    # Only category words in the path (as whole segments) should force a kind.
    segments = [seg for seg in rel.split("/") if seg]
    for seg in segments:
        if ARTICLE_DIRS.fullmatch(seg):
            return "article"
        if NOVEL_DIRS.fullmatch(seg):
            return "novel"
    for seg in segments:
        if NOTE_DIRS.fullmatch(seg):
            return "note"
    if len(members) > 1:
        return "novel"
    # Single file: decide from size + heading density.
    f = members[0]
    words = count_words(f.text)
    if words < 1200:
        return "note"
    if words < 9000 and not f.text.lstrip().startswith("第") and not re.search(r"(?im)^#{1,3}\s+(chapter|第)", f.text):
        return "article"
    return "novel" if words >= 9000 else "article"


def _detect_work_lang(members: list[DiscoveredFile]) -> str | None:
    """Explicit frontmatter `lang` wins; otherwise detect over ~10 KB of text.

    Detection only fills the database: it never rewrites a user's work.yaml.
    """
    for member in members:
        declared = normalize_lang((getattr(member, "meta", {}) or {}).get("lang"))
        if declared:
            return declared
    sample = ""
    for member in members:
        sample += member.text or ""
        if len(sample) >= 10_000:
            break
    return detect_lang(sample[:10_000])


def work_plan_entry(work: DiscoveredWork, *, split_threshold: int = CHAPTER_INLINE_LIMIT_BYTES) -> dict:
    entry: dict = {
        "key": work.key,
        "slug": work.slug,
        "title": work.title,
        "kind": work.kind,
        "status": "oneshot" if work.kind in ("article", "note") and work.chapter_count == 1 else "completed",
    }
    if work.author:
        entry["author"] = work.author
    if work.tags:
        entry["tags"] = list(work.tags)
    if work.lang:
        entry["lang"] = work.lang
    if work.cover:
        entry["cover"] = work.cover.rel_path
    entry["sources"] = [f.rel_path for f in work.files]
    entry["chapters"] = work.chapter_count
    entry["words"] = work.total_words
    entry["bytes"] = sum(f.size for f in work.files)
    if work.split_plan and work.split_plan.chapters:
        entry["split"] = {
            "strategy": work.split_plan.strategy,
            "pattern": work.split_plan.pattern,
            "preview": preview(work.split_plan, limit=6),
        }
    oversized = [
        {"title": f.path.name, "bytes": f.size, "action": "split"}
        for f in work.files
        if f.size > split_threshold
    ]
    if work.split_plan:
        seen_titles = {o["title"] for o in oversized}
        for ch in work.split_plan.chapters:
            if ch.byte_size > split_threshold and ch.title not in seen_titles:
                oversized.append({"title": ch.title, "bytes": ch.byte_size, "action": "split"})
                seen_titles.add(ch.title)
    if oversized:
        entry["oversized"] = oversized
    if work.warnings:
        entry["warnings"] = list(work.warnings)
    if work.monolithic:
        entry["monolithic"] = True
    if work.detected_pattern:
        entry["detected_pattern"] = work.detected_pattern
    entry["media"] = [m.rel_path for m in work.media]
    return entry
