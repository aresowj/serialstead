-- Serialstead - where a crawled work came from, so it can be followed later.
--
-- The crawler writes `<stage>/<slug>/.source.json` next to the files it stages,
-- and `ingest` copies that provenance into these columns: `works.source_url` is
-- the page to revisit for new chapters, `works.source_adapter` records which
-- adapter (`generic`) understood it, and `chapters.source_url` keeps
-- the URL an individual chapter was read from.
--
-- `last_follow_at` and `follow_error` belong to the re-check itself, not to a
-- crawl: when it last looked, and the message from the last attempt that failed.
-- Nothing writes them yet; they exist so the scheduler that follows has a place
-- to record progress without another migration.
--
-- All five are nullable, and NULL means "not crawled" -- a work you imported
-- from your own files has no source to follow. Because the browser may edit a
-- URL afterwards, the ingest upserts use COALESCE(works.source_url,
-- excluded.source_url): an existing value always wins over the sidecar.

ALTER TABLE works ADD COLUMN source_url TEXT;
ALTER TABLE works ADD COLUMN source_adapter TEXT;
ALTER TABLE works ADD COLUMN last_follow_at TEXT;
ALTER TABLE works ADD COLUMN follow_error TEXT;
ALTER TABLE chapters ADD COLUMN source_url TEXT;
