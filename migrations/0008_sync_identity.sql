-- Serialstead - sync identity.
--
-- Every syncable table carries a stable `sync_uid` (UUID) next to its local
-- integer id, so devices can match rows across databases. The column is
-- nullable: rows imported by the CLI keep NULL until a later backfill, and a
-- partial unique index accepts the many NULLs while rejecting duplicate uids.
--
-- Hard deletes record a tombstone (sync_uid, table_name, deleted_at) before
-- removing the row, so a sync merge can propagate the deletion.
--
-- D1 convention: migrations carry no PRAGMA statements (the root schema.sql
-- keeps its local-SQLite pragma).

ALTER TABLE works ADD COLUMN sync_uid TEXT;
ALTER TABLE chapters ADD COLUMN sync_uid TEXT;
ALTER TABLE chapter_versions ADD COLUMN sync_uid TEXT;
ALTER TABLE bookmarks ADD COLUMN sync_uid TEXT;
ALTER TABLE reading_progress ADD COLUMN sync_uid TEXT;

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
