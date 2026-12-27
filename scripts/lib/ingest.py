"""`ingest`: incremental sync from a canonical source tree into D1.

Scans `<work-slug>/<nn-chapter>.md` (+ `work.yaml`), compares SHA-256 against
`ingest_state.sqlite3`, and emits a delta `import.sql` with only the changes:

  * unchanged file  → nothing
  * changed file    → new `chapter_versions` row (version_num + 1) + activate + FTS resync
  * new file        → new chapter + v1
  * missing file    → untouched (default) or soft-archived with `--prune`
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

from .layout import WorkSource, scan_work_dir, split_frontmatter, write_work_meta, slugify
from .sqlgen import (
    BatchWriter,
    activate_latest_version_sql,
    collection_sqls,
    fts_delete_sql,
    fts_insert_sql,
    insert_version_sql,
    prune_chapter_sql,
    tag_alias_map,
    tag_fold_plan,
    tag_fold_sqls,
    tag_sqls,
    quote,
    update_word_count_sql,
    upsert_chapter_sql,
    upsert_work_sql,
)
from .clean import clean_text
from .cover import stage_generated_cover
from .state import IngestState
from .text import normalize_text, read_text_file, rewrite_media_links
from .util import (
    CHAPTER_INLINE_LIMIT_BYTES,
    CliError,
    Progress,
    count_words,
    ensure_dir,
    fts_excerpt,
    human_bytes,
    new_run_id,
    sha256_file,
    sha256_text,
    utcnow,
    utf8_len,
    write_text_atomic,
)
from .wrangler import Wrangler


@dataclass
class ChapterChange:
    work_slug: str
    chapter_slug: str
    title: str
    volume_num: int
    volume_label: str | None
    chapter_number: int
    rel_path: str
    action: str  # 'new' | 'updated' | 'unchanged' | 'pruned'
    content_hash: str
    version_num: int
    word_count: int
    storage_mode: str = "inline"
    r2_key: str | None = None
    body: str | None = None
    previous_hash: str | None = None
    size_bytes: int = 0
    source_url: str | None = None


@dataclass
class WorkChange:
    slug: str
    title: str
    kind: str
    status: str
    author: str | None
    summary: str | None
    tags: list[str]
    collections: list[str]
    cover: str | None
    lang: str | None = None
    tags_declared: bool = False
    # Provenance from the crawler's `.source.json`, when the staged folder came
    # from a crawl. Deliberately outside `meta_hash`: a re-crawl refreshes
    # `crawled_at` on every run and must not mark an unchanged work "changed".
    source_url: str | None = None
    source_adapter: str | None = None
    chapters: list[ChapterChange] = field(default_factory=list)
    metadata_changed: bool = False
    added: int = 0
    updated: int = 0
    pruned: int = 0
    unchanged: int = 0
    word_count_total: int = 0
    meta_hash: str = ""
    cover_path: Path | None = None
    media_uploads: list[Path] = field(default_factory=list)

    @property
    def has_changes(self) -> bool:
        return bool(self.added or self.updated or self.pruned or self.metadata_changed)


@dataclass
class IngestPlan:
    source_dir: Path
    work_changes: list[WorkChange] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    skipped_dirs: list[str] = field(default_factory=list)
    files_scanned: int = 0
    bytes_scanned: int = 0

    @property
    def has_changes(self) -> bool:
        return any(w.has_changes for w in self.work_changes)

    def summary(self) -> dict:
        return {
            "source_dir": str(self.source_dir),
            "works": len(self.work_changes),
            "works_changed": sum(1 for w in self.work_changes if w.has_changes),
            "added": sum(w.added for w in self.work_changes),
            "updated": sum(w.updated for w in self.work_changes),
            "pruned": sum(w.pruned for w in self.work_changes),
            "unchanged": sum(w.unchanged for w in self.work_changes),
            "files_scanned": self.files_scanned,
            "bytes_scanned": self.bytes_scanned,
            "warnings": list(self.warnings),
            "skipped": list(self.skipped_dirs),
        }


# ---- Provenance sidecar -------------------------------------------------------
# `crawl` writes <stage>/<slug>/.source.json next to the chapter files it staged
# (see lib/crawl.py: SOURCE_SIDECAR): where the work came from, which adapter
# read it, and the URL of every chapter. A hand-made canonical tree has no
# sidecar, and then every source_* column stays NULL.
SOURCE_SIDECAR = ".source.json"


@dataclass
class SourceProvenance:
    work_url: str | None = None
    adapter: str | None = None
    chapter_urls: dict[str, str] = field(default_factory=dict)
    warning: str | None = None


def _sidecar_str(value) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def read_source_sidecar(work_dir: Path) -> SourceProvenance:
    """Parse `<work-dir>/.source.json`, degrading to "no provenance" on any problem.

    The sidecar is a convenience, never a requirement: unreadable or malformed
    JSON costs the import its URL columns and a warning, not the ingest itself.
    """
    path = work_dir / SOURCE_SIDECAR
    if not path.is_file():
        return SourceProvenance()
    import json

    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        return SourceProvenance(warning=f"{SOURCE_SIDECAR} was ignored: {exc}")
    if not isinstance(data, dict):
        return SourceProvenance(warning=f"{SOURCE_SIDECAR} was ignored: expected a JSON object")

    provenance = SourceProvenance(
        # `work_url` is the page the crawler resolved to; `origin_url` is what the
        # user typed. Either is worth following, the resolved one first.
        work_url=_sidecar_str(data.get("work_url")) or _sidecar_str(data.get("origin_url")),
        adapter=_sidecar_str(data.get("adapter")),
    )
    chapters = data.get("chapters")
    if isinstance(chapters, dict):
        for key, entry in chapters.items():
            url = _sidecar_str(entry.get("url")) if isinstance(entry, dict) else None
            if not url:
                continue
            # Index every name the chapter can be reached by. Current sidecars key
            # the map by staged file name (two volumes can both number a chapter 1)
            # and carry `number` inside; older ones keyed it by number and carry
            # `file`. Reading both spellings keeps either shape's provenance intact.
            provenance.chapter_urls[str(key)] = url
            filename = _sidecar_str(entry.get("file"))
            if filename:
                provenance.chapter_urls[filename] = url
            number = entry.get("number")
            if number is not None and str(number).strip():
                provenance.chapter_urls[str(number).strip()] = url
    return provenance


def chapter_source_url(
    provenance: SourceProvenance,
    *,
    chapter_number: int,
    file_number: int,
    filename: str | None = None,
) -> str | None:
    """The sidecar URL for a staged chapter, matched by file name then number.

    `filename` is the path the chapter was read from, the one key a source that
    restarts its numbering cannot collide on. `chapter_number` is what lands in
    the row and `file_number` is the number the filename carries; they differ only
    when frontmatter overrides `chapter:`, so both are still tried, after it.
    """
    if filename:
        url = provenance.chapter_urls.get(filename)
        if url:
            return url
    return provenance.chapter_urls.get(str(chapter_number)) or provenance.chapter_urls.get(str(file_number))


# ---- Planning -----------------------------------------------------------------
def plan_ingest(
    source_dir: Path,
    state: IngestState,
    *,
    prune: bool = False,
    split_pattern: str | None = None,
    split_literal: str | None = None,
    r2_spillover: bool = False,
    inline_limit: int = CHAPTER_INLINE_LIMIT_BYTES,
    progress: bool = True,
    clean: bool = True,
) -> IngestPlan:
    if not source_dir.exists():
        raise CliError(f"source directory not found: {source_dir}")
    if split_pattern and split_literal:
        raise CliError("--split-pattern and --split-literal are mutually exclusive")
    # Validate up front: a bad pattern must not surface as a traceback, and an
    # empty multi-line literal is rejected before any scanning happens.
    if split_literal is not None:
        from .splitter import literal_pattern

        try:
            split_literal = literal_pattern(split_literal)
        except ValueError as exc:
            raise CliError(str(exc)) from exc
    if split_pattern is not None:
        import re as _re

        if not split_pattern.strip():
            raise CliError("Invalid --split-pattern regex: the pattern is empty")
        try:
            _re.compile(split_pattern, _re.MULTILINE)
        except _re.error as exc:
            raise CliError(f"Invalid --split-pattern regex: {exc}") from exc
    plan = IngestPlan(source_dir=source_dir)

    work_dirs = sorted(
        p for p in source_dir.iterdir()
        if p.is_dir() and not p.name.startswith((".", "_")) and any(
            f.suffix.lower() in (".md", ".markdown", ".txt") for f in p.iterdir() if f.is_file()
        )
    )
    # Support a flat layout (text files directly in source_dir) as one work.
    flat = [f for f in source_dir.iterdir() if f.is_file() and f.suffix.lower() in (".md", ".markdown", ".txt")]
    if flat and not work_dirs:
        work_dirs = [source_dir]

    for skipped in sorted(p.name for p in source_dir.iterdir() if p.is_dir() and p.name.startswith(".")):
        plan.skipped_dirs.append(skipped)

    iterator = Progress(total=len(work_dirs), label="Scanning") if progress and work_dirs else None
    for i, work_dir in enumerate(work_dirs, start=1):
        work_change = _plan_work(
            work_dir,
            state,
            prune=prune,
            split_pattern=split_pattern,
            split_literal=split_literal,
            r2_spillover=r2_spillover,
            inline_limit=inline_limit,
            plan=plan,
            clean=clean,
        )
        if work_change:
            plan.work_changes.append(work_change)
        if iterator:
            iterator.update(i, extra=work_dir.name)
    if iterator:
        iterator.finish()

    # Prune chapters belonging to work directories that vanished entirely.
    if prune:
        seen = {w.slug for w in plan.work_changes}
        for work_row in state.all_works():
            slug_value = str(work_row["slug"])
            if slug_value in seen:
                continue
            existing_chapters = state.chapters_for_work(slug_value)
            if not existing_chapters:
                continue
            gone = WorkChange(
                slug=slug_value,
                title=str(work_row["title"]),
                kind=str(work_row["kind"] or "novel"),
                status="completed",
                author=None,
                summary=None,
                tags=[],
                collections=[],
                cover=None,
                metadata_changed=False,
            )
            for existing in existing_chapters:
                gone.chapters.append(_pruned_change(existing))
                gone.pruned += 1
            plan.work_changes.append(gone)
    return plan


def _plan_work(
    work_dir: Path,
    state: IngestState,
    *,
    prune: bool,
    split_pattern: str | None,
    split_literal: str | None,
    r2_spillover: bool,
    inline_limit: int,
    plan: IngestPlan,
    clean: bool = True,
) -> WorkChange | None:
    try:
        source = scan_work_dir(work_dir)
    except ValueError as exc:
        raise CliError(str(exc)) from exc
    if not source.chapters:
        if prune and state.chapters_for_work(source.slug):
            plan.warnings.append(f"{source.slug}: no chapter files remain; pruning all chapters")
            empty = WorkChange(
                slug=source.slug,
                title=source.title,
                kind=source.kind,
                status=source.status,
                author=source.author,
                summary=source.summary,
                tags=source.tags,
                collections=source.collections,
                cover=source.cover,
                lang=source.lang,
                tags_declared=source.tags_declared,
                metadata_changed=True,
            )
            for existing in state.chapters_for_work(source.slug):
                empty.chapters.append(_pruned_change(existing))
                empty.pruned += 1
            return empty
        plan.warnings.append(f"{work_dir.name}: no chapter files; skipped")
        return None

    work_change = WorkChange(
        slug=source.slug,
        title=source.title,
        kind=source.kind,
        status=source.status,
        author=source.author,
        summary=source.summary,
        tags=source.tags,
        collections=source.collections,
        cover=source.cover,
        lang=source.lang,
        tags_declared=source.tags_declared,
    )
    provenance = read_source_sidecar(work_dir)
    if provenance.warning:
        plan.warnings.append(f"{source.slug}: {provenance.warning}")
    work_change.source_url = provenance.work_url
    work_change.source_adapter = provenance.adapter
    import hashlib as _hashlib
    import json as _json

    meta_sig = _json.dumps(
        {
            "title": source.title,
            "author": source.author,
            "kind": source.kind,
            "status": source.status,
            "summary": source.summary,
            "tags": sorted(source.tags),
            "tags_declared": source.tags_declared,
            "collections": sorted(source.collections),
            "cover": source.cover,
            "lang": source.lang,
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    meta_hash = _hashlib.sha256(meta_sig.encode("utf-8")).hexdigest()
    work_change.metadata_changed = state.get_work_meta_hash(source.slug) != meta_hash
    work_change.meta_hash = meta_hash
    media_dir = work_dir / "media"
    if media_dir.is_dir():
        work_change.media_uploads = sorted(
            p for p in media_dir.iterdir()
            if p.is_file() and not p.name.startswith(".")
        )
    if source.cover:
        try:
            root = work_dir.resolve()
            candidate = (work_dir / source.cover).resolve()
        except OSError:
            candidate = None
        if candidate is not None and root in candidate.parents and candidate.is_file():
            work_change.cover_path = candidate
        else:
            plan.warnings.append(f"{source.slug}: cover not found or outside the work directory: {source.cover}")

    seen: set[str] = set()
    for chapter in source.sorted_chapters():
        rel = chapter.rel_path
        try:
            decoded, text = read_text_file(chapter.path)
        except OSError as exc:
            plan.warnings.append(f"{rel}: unreadable ({exc})")
            continue
        plan.files_scanned += 1
        plan.bytes_scanned += chapter.path.stat().st_size
        chapter_meta, body_without_frontmatter = split_frontmatter(text)
        if chapter_meta:
            text = body_without_frontmatter
        cleaned = clean_text(text, drop_junk=clean)
        if cleaned.warnings:
            plan.warnings.extend(f"clean: {warning}" for warning in cleaned.warnings)
        text = cleaned.text
        title = str(chapter_meta.get("title") or chapter.title)
        volume_num = _int_or(chapter_meta.get("volume"), chapter.volume_num)
        volume_label = chapter_meta.get("volume_label") or chapter.volume_label
        chapter_number = _int_or(chapter_meta.get("chapter"), chapter.number)
        source_chapter_url = chapter_source_url(
            provenance, chapter_number=chapter_number, file_number=chapter.number, filename=rel
        )

        # Splitting a monolithic chapter file inside ingest.
        if (split_pattern or split_literal) and utf8_len(text) > inline_limit:
            from .splitter import split_on_literal, split_on_pattern

            try:
                if split_literal:
                    split = split_on_literal(text, split_literal, min_chapters=1)
                else:
                    split = split_on_pattern(text, split_pattern, min_chapters=1)
            except ValueError as exc:
                raise CliError(str(exc)) from exc
            if split.strategy == "headings" and split.count > 1:
                for idx, sub in enumerate(split.chapters, start=1):
                    sub_slug = slugify(f"{chapter.number:03d}-{idx:02d}-{sub.title}")
                    subhash = sha256_text(sub.text)
                    seen.add(sub_slug)
                    work_change.chapters.append(
                        _chapter_change(
                            state,
                            work_slug=source.slug,
                            slug=sub_slug,
                            title=sub.title,
                            volume_num=volume_num,
                            volume_label=volume_label,
                            chapter_number=chapter_number * 1000 + idx,
                            rel_path=rel,
                            text=sub.text,
                            content_hash=subhash,
                            r2_spillover=r2_spillover,
                            inline_limit=inline_limit,
                            # Every part of a split page came from that one URL.
                            source_url=source_chapter_url,
                        )
                    )
                continue

        content = normalize_text(text)
        if work_change.media_uploads:
            media_names = {p.name: f"works/{source.slug}/media/{p.name}" for p in work_change.media_uploads}
            content, _ = rewrite_media_links(content, source.slug, media_names)
            content = normalize_text(content)
        content_hash = sha256_text(content)
        seen.add(chapter.slug)
        work_change.chapters.append(
            _chapter_change(
                state,
                work_slug=source.slug,
                slug=chapter.slug,
                title=title,
                volume_num=volume_num,
                volume_label=volume_label,
                chapter_number=chapter_number,
                rel_path=rel,
                text=content,
                content_hash=content_hash,
                r2_spillover=r2_spillover,
                inline_limit=inline_limit,
                source_url=source_chapter_url,
            )
        )

    # Prune chapters that disappeared from disk (soft delete, keep history).
    if prune:
        for existing in state.chapters_for_work(source.slug):
            if existing.slug in seen:
                continue
            work_change.chapters.append(_pruned_change(existing))

    for ch in work_change.chapters:
        if ch.action == "new":
            work_change.added += 1
        elif ch.action == "updated":
            work_change.updated += 1
        elif ch.action == "pruned":
            work_change.pruned += 1
        else:
            work_change.unchanged += 1
    work_change.word_count_total = sum(c.word_count for c in work_change.chapters if c.action != "pruned")

    _warn_if_source_drifts(source, work_change, plan)
    return work_change


def _int_or(value, fallback: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def _pruned_change(existing) -> ChapterChange:
    return ChapterChange(
        work_slug=existing.work_slug,
        chapter_slug=existing.slug,
        title=existing.title,
        volume_num=existing.volume_num,
        volume_label=None,
        chapter_number=existing.chapter_number,
        rel_path=existing.source_path,
        action="pruned",
        content_hash=existing.content_hash,
        version_num=existing.version_num,
        word_count=existing.word_count,
    )


def _chapter_change(
    state: IngestState,
    *,
    work_slug: str,
    slug: str,
    title: str,
    volume_num: int,
    volume_label: str | None,
    chapter_number: int,
    rel_path: str,
    text: str,
    content_hash: str,
    r2_spillover: bool,
    inline_limit: int,
    source_url: str | None = None,
) -> ChapterChange:
    existing = state.get_chapter(work_slug, slug)
    size = utf8_len(text)
    storage_mode = "inline"
    r2_key = None
    body: str | None = text

    if existing and existing.content_hash == content_hash and existing.storage_mode == "inline" and size <= inline_limit:
        return ChapterChange(
            work_slug=work_slug, chapter_slug=slug, title=title, volume_num=volume_num,
            volume_label=volume_label, chapter_number=chapter_number, rel_path=rel_path,
            action="unchanged", content_hash=content_hash, version_num=existing.version_num,
            word_count=existing.word_count, body=None, previous_hash=existing.content_hash,
            source_url=source_url,
        )

    if size > inline_limit:
        if not r2_spillover:
            raise CliError(
                f"{work_slug}/{slug} is {human_bytes(size)} (> {human_bytes(inline_limit)})",
                hint="Re-run with --r2-spillover, or split the file and re-ingest.",
            )
        storage_mode = "r2"
        r2_key = f"chapters/{work_slug}/{slug}.md"
        body = None

    if existing is None:
        version_num = 1
        action = "new"
    elif existing.content_hash == content_hash:
        # Same content but storage mode changed (e.g. moved to R2).
        version_num = existing.version_num + 1
        action = "updated"
    else:
        version_num = state.next_version_num(work_slug, slug)
        action = "updated"

    return ChapterChange(
        work_slug=work_slug,
        chapter_slug=slug,
        title=title,
        volume_num=volume_num,
        volume_label=volume_label,
        chapter_number=chapter_number,
        rel_path=rel_path,
        action=action,
        content_hash=content_hash,
        version_num=version_num,
        word_count=count_words(text),
        storage_mode=storage_mode,
        r2_key=r2_key,
        body=body if storage_mode == "inline" else text,
        previous_hash=existing.content_hash if existing else None,
        size_bytes=size,
        source_url=source_url,
    )


def _warn_if_source_drifts(source: WorkSource, change: WorkChange, plan: IngestPlan) -> None:
    meta = {
        "title": (source.title, change.title),
        "kind": (source.kind, change.kind),
        "status": (source.status, change.status),
    }
    for key, (a, b) in meta.items():
        if a != b:
            plan.warnings.append(f"{source.slug}: {key} differs between work.yaml and state")


# ---- Emitting SQL -------------------------------------------------------------
@dataclass
class EmitDelta:
    sql_path: Path | None = None
    import_sql: str = ""
    statements: int = 0
    r2_uploads: list[tuple[Path, str, str]] = field(default_factory=list)
    expected: dict = field(default_factory=dict)
    plan: "IngestPlan | None" = None


def emit_delta_sql(
    plan: IngestPlan,
    *,
    state: IngestState,
    out_dir: Path,
    run_id: str,
    r2_spillover: bool = False,
    r2_enabled: bool = False,
    inline_limit: int = CHAPTER_INLINE_LIMIT_BYTES,
    record_state: bool = True,
    generated_covers: bool = True,
    tag_fold: list[dict] | None = None,
    tag_aliases: dict[str, str] | None = None,
) -> EmitDelta:
    ensure_dir(out_dir)
    now = utcnow()
    writer = BatchWriter(out_dir, prefix="import")
    result = EmitDelta()
    expected = {"works": 0, "chapters": 0, "chapter_versions": 0, "chapters_fts": 0, "pruned": 0}

    r2_dir = ensure_dir(out_dir / "r2") if r2_spillover else None

    for work in plan.work_changes:
        changed = [c for c in work.chapters if c.action in ("new", "updated")]
        pruned = [c for c in work.chapters if c.action == "pruned"]
        if not changed and not pruned and not work.metadata_changed:
            continue

        cover_key = None
        if work.cover_path is not None:
            cover_key = f"media/{work.slug}/{work.cover_path.name}"
            result.r2_uploads.append((work.cover_path, cover_key, sha256_file(work.cover_path)))
        elif generated_covers and r2_enabled and not state.knows_work(work.slug):
            # Only a work D1 has never seen gets drawn art: `upsert_work_sql`
            # COALESCEs the key, so re-ingesting an existing work must not
            # replace a cover the browser re-rolled.
            local, cover_key, digest = stage_generated_cover(
                out_dir / "r2", work.slug, title=work.title, author=work.author, kind=work.kind
            )
            result.r2_uploads.append((local, cover_key, digest))
        seen_media: set[str] = set()
        for media_path in work.media_uploads:
            key = f"works/{work.slug}/media/{media_path.name}"
            if key in seen_media:
                continue
            seen_media.add(key)
            result.r2_uploads.append((media_path, key, sha256_file(media_path)))
        writer.add(upsert_work_sql(
            slug=work.slug,
            title=work.title,
            author=work.author,
            kind=work.kind,
            status=work.status,
            summary=work.summary,
            word_count_total=work.word_count_total,
            now=now,
            cover_r2_key=cover_key,
            lang=work.lang,
            source_url=work.source_url,
            source_adapter=work.source_adapter,
        ), label=f"work {work.slug}")
        expected["works"] += 1

        for tag_sql in tag_sqls(work.slug, work.tags, now, declared=work.tags_declared, aliases=tag_aliases):
            writer.add(tag_sql, label=f"tag {work.slug}")
        for coll_sql in collection_sqls(work.slug, work.collections, now):
            writer.add(coll_sql, label=f"collection {work.slug}")

        for chapter in changed:
            writer.add(upsert_chapter_sql(
                work_slug=work.slug,
                slug=chapter.chapter_slug,
                title=chapter.title,
                volume_num=chapter.volume_num,
                volume_label=chapter.volume_label,
                chapter_number=chapter.chapter_number,
                now=now,
                source_url=chapter.source_url,
            ), label=f"chapter {work.slug}/{chapter.chapter_slug}")

            body_text = chapter.body if chapter.storage_mode == "inline" else None
            if chapter.storage_mode == "r2":
                assert r2_dir is not None and chapter.r2_key
                assert chapter.body is not None
                tmp = r2_dir / f"{work.slug}__{chapter.chapter_slug}.md"
                write_text_atomic(tmp, chapter.body)
                result.r2_uploads.append((tmp, chapter.r2_key, sha256_text(chapter.body)))

            writer.add(insert_version_sql(
                work_slug=work.slug,
                chapter_slug=chapter.chapter_slug,
                version_num=chapter.version_num,
                content_hash=chapter.content_hash,
                storage_mode=chapter.storage_mode,
                body_text=body_text,
                r2_key=chapter.r2_key,
                word_count=chapter.word_count,
                source_filename=chapter.rel_path,
                now=now,
                # Always append on top of whatever D1 already holds: browser
                # edits and imports from other machines are invisible to the
                # local state, so a fixed number could overwrite them.
                auto_version=True,
            ), label=f"version {work.slug}/{chapter.chapter_slug} v{chapter.version_num}")
            writer.add(activate_latest_version_sql(
                work_slug=work.slug,
                chapter_slug=chapter.chapter_slug,
                now=now,
            ), label=f"activate {work.slug}/{chapter.chapter_slug}")
            writer.add(fts_delete_sql(work.slug, chapter.chapter_slug), label=f"fts-clear {work.slug}/{chapter.chapter_slug}")
            index_body = body_text if body_text is not None else (chapter.body or "")
            writer.add(
                fts_insert_sql(work.slug, chapter.chapter_slug, chapter.title, fts_excerpt(index_body)),
                label=f"fts {work.slug}/{chapter.chapter_slug}",
            )
            expected["chapters_fts"] += 1

            expected["chapters"] += 1
            expected["chapter_versions"] += 1

            if record_state:
                state.upsert_chapter(
                    work_slug=work.slug,
                    slug=chapter.chapter_slug,
                    title=chapter.title,
                    volume_num=chapter.volume_num,
                    chapter_number=chapter.chapter_number,
                    source_path=chapter.rel_path,
                    content_hash=chapter.content_hash,
                    version_num=chapter.version_num,
                    word_count=chapter.word_count,
                    storage_mode=chapter.storage_mode,
                    r2_key=chapter.r2_key,
                )

        for chapter in pruned:
            for sql in prune_chapter_sql(work.slug, chapter.chapter_slug, now):
                writer.add(sql, label=f"prune {work.slug}/{chapter.chapter_slug}")
            if record_state:
                state.archive_chapter(work.slug, chapter.chapter_slug)
            expected["pruned"] += 1

        writer.add(update_word_count_sql(work.slug), label=f"wordcount {work.slug}")
        if pruned and not changed:
            writer.add(
                "UPDATE works SET archived_at = CASE WHEN NOT EXISTS ("
                "SELECT 1 FROM chapters WHERE work_id = works.id AND archived_at IS NULL) "
                f"THEN {quote(now)} ELSE archived_at END WHERE slug = {quote(work.slug)};",
                label=f"archive-empty {work.slug}",
            )
        if record_state:
            state.upsert_work(work.slug, work.title, work.kind, source_dir=str(plan.source_dir), cover_r2_key=cover_key)
            state.set_work_word_count(work.slug, work.word_count_total)
            state.set_work_meta_hash(work.slug, work.meta_hash)

    # Fold last: the canonical keepers above (and every tag this run declares)
    # must exist before legacy names merge into them.
    for row in tag_fold or []:
        for fold_sql in tag_fold_sqls([row]):
            writer.add(fold_sql, label=f"tag fold {row['from']}")

    files = writer.close()
    if len(files) == 1:
        result.sql_path = files[0]
        # Also expose a stable filename for convenience.
        stable = out_dir / "import.sql"
        write_text_atomic(stable, files[0].read_text(encoding="utf-8"))
    elif files:
        combined = "\n".join(p.read_text(encoding="utf-8") for p in files)
        stable = out_dir / "import.sql"
        write_text_atomic(stable, combined)
        result.sql_path = stable
    result.plan = plan
    result.import_sql = result.sql_path.read_text(encoding="utf-8") if result.sql_path else ""
    result.statements = sum(
        1 for line in result.import_sql.splitlines() if line.strip() and not line.strip().startswith("--")
    )
    for path in files:
        state.register_batch(run_id, files.index(path) + 1, path.name, path.stat().st_size)
    for local, key, digest in result.r2_uploads:
        state.register_upload(run_id, key, digest, local.stat().st_size, str(local))
    result.expected = expected
    return result


def record_delta_state(plan: IngestPlan, state: IngestState) -> None:
    """Advance the local state to match an applied (or manually applied) delta."""
    for work in plan.work_changes:
        for chapter in work.chapters:
            if chapter.action == "pruned":
                state.archive_chapter(work.slug, chapter.chapter_slug)
                continue
            if chapter.action == "unchanged":
                continue
            state.upsert_chapter(
                work_slug=work.slug,
                slug=chapter.chapter_slug,
                title=chapter.title,
                volume_num=chapter.volume_num,
                chapter_number=chapter.chapter_number,
                source_path=chapter.rel_path,
                content_hash=chapter.content_hash,
                version_num=chapter.version_num,
                word_count=chapter.word_count,
                storage_mode=chapter.storage_mode,
                r2_key=chapter.r2_key,
            )
        if work.has_changes:
            # Only the file case is knowable here; a drawn cover was already
            # recorded by emit_delta_sql, and upsert_work COALESCEs the column.
            state.upsert_work(
                work.slug,
                work.title,
                work.kind,
                source_dir=str(plan.source_dir),
                cover_r2_key=f"media/{work.slug}/{work.cover_path.name}" if work.cover_path else None,
            )
            state.set_work_word_count(work.slug, work.word_count_total)
            state.set_work_meta_hash(work.slug, work.meta_hash)


def sync_state_from_d1(wrangler: Wrangler, state: IngestState) -> int:
    """Adopt D1's current chapters/versions into the local state file.

    This makes ingest safe on a fresh machine (or after deleting the state file)
    and prevents version numbers from restarting at 1.
    """
    rows = wrangler.query_json(
        """
        SELECT w.slug AS work_slug, w.title AS work_title, w.kind,
               c.slug AS chapter_slug, c.title AS chapter_title,
               c.volume_num, c.chapter_number,
               COALESCE(cv.content_hash, '') AS content_hash,
               COALESCE(cv.word_count, 0) AS word_count,
               COALESCE(cv.storage_mode, 'inline') AS storage_mode,
               cv.r2_key,
               cv.source_filename,
               COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = c.id), 0) AS max_version
          FROM chapters c
          JOIN works w ON w.id = c.work_id
          LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
         WHERE c.archived_at IS NULL
        """
    )
    for row in rows:
        state.merge_remote_chapter(
            work_slug=str(row["work_slug"]),
            work_title=str(row["work_title"]),
            kind=str(row.get("kind") or "novel"),
            slug=str(row["chapter_slug"]),
            title=str(row["chapter_title"]),
            volume_num=int(row.get("volume_num") or 1),
            chapter_number=int(row.get("chapter_number") or 1),
            source_path=str(row.get("source_filename") or ""),
            content_hash=str(row.get("content_hash") or ""),
            version_num=int(row.get("max_version") or 1),
            word_count=int(row.get("word_count") or 0),
            storage_mode=str(row.get("storage_mode") or "inline"),
            r2_key=row.get("r2_key"),
        )
    return len(rows)


# ---- Apply --------------------------------------------------------------------
def apply_delta(
    wrangler: Wrangler,
    delta: EmitDelta,
    *,
    state: IngestState,
    run_id: str,
    out_dir: Path,
    r2_bucket: str | None = None,
    progress: bool = True,
) -> dict:
    if r2_bucket and delta.r2_uploads:
        from .bootstrap import upload_r2_assets

        upload_r2_assets(wrangler, delta.r2_uploads, bucket=r2_bucket, state=state, run_id=run_id, progress=progress)
    files = sorted(out_dir.glob("import_*.sql")) or ([delta.sql_path] if delta.sql_path else [])
    applied = 0
    for i, path in enumerate(files, start=1):
        if path is None:
            continue
        if state.is_batch_applied(run_id, i):
            continue
        wrangler.execute_file(path)
        state.mark_batch(run_id, i, "applied")
        applied += 1
    if delta.plan is not None:
        record_delta_state(delta.plan, state)
    return {"applied_batches": applied, "sql": str(delta.sql_path) if delta.sql_path else None}


# ---- High-level ---------------------------------------------------------------
def run_ingest(
    *,
    source_dir: Path,
    out_dir: Path,
    state: IngestState,
    wrangler: Wrangler | None,
    prune: bool = False,
    split_pattern: str | None = None,
    split_literal: str | None = None,
    r2_spillover: bool = False,
    r2_bucket: str | None = None,
    dry_run: bool = False,
    mark_applied: bool = False,
    sync_state: bool = False,
    progress: bool = True,
    clean: bool = True,
    generated_covers: bool = True,
) -> dict:
    run_id = new_run_id("ingest")
    state.begin_run(run_id, "ingest", source_dir=str(source_dir), out_dir=str(out_dir))
    if sync_state and wrangler is not None:
        adopted = sync_state_from_d1(wrangler, state)
        if adopted:
            state.log_event("state_sync", run_id=run_id, detail={"rows": adopted})
    plan = plan_ingest(
        source_dir,
        state,
        prune=prune,
        split_pattern=split_pattern,
        split_literal=split_literal,
        r2_spillover=r2_spillover,
        progress=progress,
        clean=clean,
    )
    # A legacy tag name (mixed case, spaces, traditional Han) is a duplicate of
    # its canonical form for every query in the app, so fold it while we have a
    # connection. This also runs on an otherwise empty ingest.
    fold = tag_fold_plan(wrangler.query_json("SELECT id, name, category FROM tags")) if wrangler else []
    # Aliases live in the browser-managed taxonomy; read them alongside the
    # fold so a YAML alias resolves to its canonical tag. A database that has
    # not run migration 0007 yet has no aliases to resolve — not an error.
    aliases: dict[str, str] = {}
    if wrangler:
        try:
            aliases = tag_alias_map(wrangler.query_json(
                "SELECT ta.alias AS alias, t.name AS tag FROM tag_aliases ta JOIN tags t ON t.id = ta.tag_id"
            ))
        except CliError:
            aliases = {}
    result: dict = {"run_id": run_id, "summary": plan.summary(), "dry_run": dry_run, "tag_fold": fold}
    if not plan.has_changes and not fold:
        state.finish_run(run_id, "no_changes", plan.summary())
        result.update({"sql": None, "applied": False})
        return result

    if dry_run:
        # Show what would change without writing SQL or touching state.
        changes = []
        for w in plan.work_changes:
            for c in w.chapters:
                if c.action != "unchanged":
                    changes.append({
                        "work": w.slug,
                        "chapter": c.chapter_slug,
                        "action": c.action,
                        "version": c.version_num,
                        "bytes": c.size_bytes,
                        "storage": c.storage_mode,
                    })
        state.finish_run(run_id, "dry_run", plan.summary())
        result.update({"changes": changes, "sql": None, "applied": False})
        return result

    will_apply = wrangler is not None
    delta = emit_delta_sql(
        plan,
        state=state,
        out_dir=out_dir,
        run_id=run_id,
        r2_spillover=r2_spillover,
        r2_enabled=bool(r2_bucket),
        record_state=mark_applied and not will_apply,
        generated_covers=generated_covers,
        tag_fold=fold,
        tag_aliases=aliases,
    )
    apply_info = {}
    if will_apply:
        apply_info = apply_delta(
            wrangler, delta, state=state, run_id=run_id, out_dir=out_dir, r2_bucket=r2_bucket, progress=progress
        )
    elif mark_applied:
        record_delta_state(plan, state)
        apply_info = {"manual": True}
    state.finish_run(run_id, "complete" if will_apply else ("marked_applied" if mark_applied else "emitted"), plan.summary())
    result.update({
        "sql": str(delta.sql_path) if delta.sql_path else None,
        "statements": delta.statements,
        "expected": delta.expected,
        "uploads": [{"key": k, "bytes": p.stat().st_size} for p, k, _ in delta.r2_uploads],
        "apply": apply_info,
        "applied": bool(will_apply),
        "state_recorded": bool(will_apply or mark_applied),
    })
    return result
