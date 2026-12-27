-- Serialstead - full schema (Cloudflare D1 / SQLite)
-- This is the merged final shape: migrations/0001 + 0002 + 0003 + 0004 + 0005 + 0006 + 0007 + 0008 applied in order.
-- tests/python/test_bootstrap.py builds both forms and compares table_info and
-- indexes, so a hand-edited schema cannot drift from the applied migrations.
-- No BEGIN/COMMIT wrappers: this file is fed to `wrangler d1 execute --file`.

PRAGMA foreign_keys = ON;

-- 1. Works (Novels, Articles, Notes)
CREATE TABLE IF NOT EXISTS works (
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
);

-- 1b. AI cover candidates awaiting an explicit Save (migrations/0005)
CREATE TABLE IF NOT EXISTS work_covers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_covers_work
  ON work_covers(work_id, id DESC);

-- 2. Optional Collections / Series Grouping
CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_works (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, work_id)
);

-- 3. Tags & Taxonomy
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  category TEXT DEFAULT 'general'
);

CREATE TABLE IF NOT EXISTS work_tags (
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  from_cli INTEGER NOT NULL DEFAULT 0,
  from_web INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (work_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_work_tags_tag
  ON work_tags(tag_id, work_id);

-- Tag aliases (migrations/0007): alternate names that resolve to a tag.
CREATE TABLE IF NOT EXISTS tag_aliases (
  alias TEXT PRIMARY KEY,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tag_aliases_tag
  ON tag_aliases(tag_id, alias);

-- 4. Chapters (Structural Slot & Active Version Pointer)
CREATE TABLE IF NOT EXISTS chapters (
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
);

CREATE INDEX IF NOT EXISTS idx_chapters_work_order
  ON chapters(work_id, volume_num, chapter_number, id);

CREATE INDEX IF NOT EXISTS idx_chapters_active
  ON chapters(work_id, active_version_id);

-- 5. Immutable Chapter Versions
CREATE TABLE IF NOT EXISTS chapter_versions (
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
);

CREATE INDEX IF NOT EXISTS idx_versions_chapter_hash
  ON chapter_versions(chapter_id, content_hash);

CREATE INDEX IF NOT EXISTS idx_versions_created
  ON chapter_versions(created_at DESC, id DESC);

-- 6. Synced Reading Progress (1 row per work)
CREATE TABLE IF NOT EXISTS reading_progress (
  work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  paragraph_index INTEGER NOT NULL DEFAULT 0,
  scroll_ratio REAL NOT NULL DEFAULT 0.0,
  updated_at TEXT NOT NULL,
  sync_uid TEXT
);

CREATE INDEX IF NOT EXISTS idx_progress_updated
  ON reading_progress(updated_at DESC);

-- 7. Bookmarks & Highlights (Multiple per work/chapter)
CREATE TABLE IF NOT EXISTS bookmarks (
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
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_work_chapter
  ON bookmarks(work_id, chapter_id, paragraph_index, char_offset);

CREATE INDEX IF NOT EXISTS idx_bookmarks_recent
  ON bookmarks(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_bookmarks_chapter
  ON bookmarks(chapter_id, paragraph_index, char_offset);

-- 7b. Per-Paragraph Illustrations (opt-in AI art, one per block slot)
CREATE TABLE IF NOT EXISTS paragraph_illustrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  paragraph_index INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(chapter_id, paragraph_index)
);

CREATE INDEX IF NOT EXISTS idx_paragraph_illustrations_chapter
  ON paragraph_illustrations(chapter_id, paragraph_index);

-- 8. Active-Only Full-Text Search (lowercase fts5 required by D1)
-- Default to trigram for substring + CJK support; make tokenizer configurable
-- (e.g. porter unicode61 for English-only) via scripts/library_cli.py --fts-tokenizer.
CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
  work_slug,
  chapter_slug,
  title,
  body_text,
  tokenize='trigram'
);

-- Catalog keyset helpers
CREATE INDEX IF NOT EXISTS idx_works_archived_id ON works(archived_at, id);
CREATE INDEX IF NOT EXISTS idx_works_kind_id ON works(kind, id);
CREATE INDEX IF NOT EXISTS idx_works_updated_id ON works(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_works_lang_id ON works(lang, id);
CREATE INDEX IF NOT EXISTS idx_works_favorite_id ON works(favorite, id);

-- 9. Sync identity (migrations/0008): stable uids, partial unique indexes, and
--    tombstones written before a hard delete of a row that has a sync_uid.
CREATE TABLE IF NOT EXISTS sync_tombstones (
  sync_uid TEXT NOT NULL,
  table_name TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (sync_uid, table_name)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_works_sync_uid
  ON works(sync_uid) WHERE sync_uid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_chapters_sync_uid
  ON chapters(sync_uid) WHERE sync_uid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_versions_sync_uid
  ON chapter_versions(sync_uid) WHERE sync_uid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmarks_sync_uid
  ON bookmarks(sync_uid) WHERE sync_uid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_reading_progress_sync_uid
  ON reading_progress(sync_uid) WHERE sync_uid IS NOT NULL;
