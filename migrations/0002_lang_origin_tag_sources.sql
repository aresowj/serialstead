-- Serialstead - language, origin, and per-source tag ownership.
--
-- `works.lang` is nullable on purpose: NULL means "detect at read time", and
-- the ingest upsert uses COALESCE(excluded.lang, works.lang) so a re-import
-- that detects nothing never erases a hand-set value.
--
-- `work_tags.from_cli` / `from_web` record *why* a tag is attached. A tag
-- declared in work.yaml sets from_cli; a browser edit sets from_web. A row is
-- only deleted when neither side claims it, so the two writers cannot destroy
-- each other's tags.

ALTER TABLE works ADD COLUMN lang TEXT;
ALTER TABLE works ADD COLUMN origin TEXT NOT NULL DEFAULT 'cli';
ALTER TABLE work_tags ADD COLUMN from_cli INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_tags ADD COLUMN from_web INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_works_lang_id ON works(lang, id);
