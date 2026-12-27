/**
 * On-device SQLite schema for the app-mode local backend.
 *
 * Mirrors schema.sql (all migrations applied) minus the FTS5 virtual table:
 * older iOS SQLite builds may not ship FTS5, and the local backend answers
 * search with a LIKE/instr scan instead. Every statement is idempotent and is
 * executed once on first use by createLocalBackend().
 */

export const LOCAL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS works (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    author TEXT,
    kind TEXT NOT NULL DEFAULT 'novel' CHECK (kind IN ('novel', 'article', 'note')),
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('ongoing', 'completed', 'oneshot')),
    summary TEXT,
    cover_r2_key TEXT,
    word_count_total INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    lang TEXT,
    origin TEXT NOT NULL DEFAULT 'cli',
    favorite INTEGER NOT NULL DEFAULT 0,
    source_url TEXT,
    source_adapter TEXT,
    last_follow_at TEXT,
    follow_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sync_uid TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS work_covers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    r2_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_work_covers_work ON work_covers(work_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collection_works (
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (collection_id, work_id)
  )`,
  `CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    category TEXT DEFAULT 'general'
  )`,
  `CREATE TABLE IF NOT EXISTS work_tags (
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    from_cli INTEGER NOT NULL DEFAULT 0,
    from_web INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (work_id, tag_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_work_tags_tag ON work_tags(tag_id, work_id)`,
  `CREATE TABLE IF NOT EXISTS tag_aliases (
    alias TEXT PRIMARY KEY,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tag_aliases_tag ON tag_aliases(tag_id, alias)`,
  `CREATE TABLE IF NOT EXISTS chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    volume_num INTEGER NOT NULL DEFAULT 1,
    volume_label TEXT,
    chapter_number INTEGER NOT NULL DEFAULT 1,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    active_version_id INTEGER,
    archived_at TEXT,
    source_url TEXT,
    updated_at TEXT NOT NULL,
    sync_uid TEXT,
    UNIQUE(work_id, slug)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chapters_work_order ON chapters(work_id, volume_num, chapter_number, id)`,
  `CREATE INDEX IF NOT EXISTS idx_chapters_active ON chapters(work_id, active_version_id)`,
  `CREATE TABLE IF NOT EXISTS chapter_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    version_num INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    storage_mode TEXT NOT NULL DEFAULT 'inline' CHECK (storage_mode IN ('inline', 'r2')),
    body_text TEXT,
    r2_key TEXT,
    word_count INTEGER NOT NULL DEFAULT 0,
    source_filename TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sync_uid TEXT,
    UNIQUE(chapter_id, version_num)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_versions_chapter_hash ON chapter_versions(chapter_id, content_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_versions_created ON chapter_versions(created_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS reading_progress (
    work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    paragraph_index INTEGER NOT NULL DEFAULT 0,
    scroll_ratio REAL NOT NULL DEFAULT 0.0,
    updated_at TEXT NOT NULL,
    sync_uid TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_progress_updated ON reading_progress(updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    version_id INTEGER NOT NULL REFERENCES chapter_versions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'place' CHECK (kind IN ('place', 'highlight')),
    paragraph_index INTEGER NOT NULL,
    char_offset INTEGER NOT NULL DEFAULT 0,
    scroll_ratio REAL NOT NULL DEFAULT 0.0,
    quote_exact TEXT,
    quote_prefix TEXT,
    quote_suffix TEXT,
    label TEXT,
    note TEXT,
    color TEXT DEFAULT 'amber',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sync_uid TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bookmarks_work_chapter ON bookmarks(work_id, chapter_id, paragraph_index, char_offset)`,
  `CREATE INDEX IF NOT EXISTS idx_bookmarks_recent ON bookmarks(created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_bookmarks_chapter ON bookmarks(chapter_id, paragraph_index, char_offset)`,
  `CREATE TABLE IF NOT EXISTS paragraph_illustrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    paragraph_index INTEGER NOT NULL,
    r2_key TEXT NOT NULL,
    prompt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(chapter_id, paragraph_index)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_paragraph_illustrations_chapter ON paragraph_illustrations(chapter_id, paragraph_index)`,
  `CREATE INDEX IF NOT EXISTS idx_works_archived_id ON works(archived_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_works_kind_id ON works(kind, id)`,
  `CREATE INDEX IF NOT EXISTS idx_works_updated_id ON works(updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_works_lang_id ON works(lang, id)`,
  `CREATE INDEX IF NOT EXISTS idx_works_favorite_id ON works(favorite, id)`,
  `CREATE TABLE IF NOT EXISTS sync_tombstones (
    sync_uid TEXT NOT NULL,
    table_name TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (sync_uid, table_name)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_works_sync_uid ON works(sync_uid) WHERE sync_uid IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_chapters_sync_uid ON chapters(sync_uid) WHERE sync_uid IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_versions_sync_uid ON chapter_versions(sync_uid) WHERE sync_uid IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmarks_sync_uid ON bookmarks(sync_uid) WHERE sync_uid IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_reading_progress_sync_uid ON reading_progress(sync_uid) WHERE sync_uid IS NOT NULL`,
];
