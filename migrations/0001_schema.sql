-- Serialstead - initial schema (Cloudflare D1)
--
-- This is the Wrangler migration. It deliberately omits `PRAGMA foreign_keys`
-- because D1 enforces foreign keys for every query and rejects that pragma
-- under `wrangler d1 migrations apply`. ../schema.sql keeps the pragma for
-- local SQLite use; the two files are otherwise identical (checked by tests).
--
-- No BEGIN/COMMIT wrappers: this file is fed to `wrangler d1 execute --file`.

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
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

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
  PRIMARY KEY (work_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_work_tags_tag
  ON work_tags(tag_id, work_id);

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
  updated_at TEXT NOT NULL,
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
  updated_at TEXT NOT NULL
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
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_work_chapter
  ON bookmarks(work_id, chapter_id, paragraph_index, char_offset);

CREATE INDEX IF NOT EXISTS idx_bookmarks_recent
  ON bookmarks(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_bookmarks_chapter
  ON bookmarks(chapter_id, paragraph_index, char_offset);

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
