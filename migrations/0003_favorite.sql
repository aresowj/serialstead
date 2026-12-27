-- Serialstead - favorites.
--
-- `works.favorite` is a reader-side annotation, not catalog metadata: the star
-- is set in the browser only, never by the CLI. `upsert_work_sql` deliberately
-- leaves it out of its ON CONFLICT SET list, so re-ingesting a folder keeps
-- every star you put on it.
--
-- Starring also leaves `works.updated_at` alone, exactly like rolling a new
-- cover, so favoriting a work never reshuffles "Recently updated".

ALTER TABLE works ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_works_favorite_id ON works(favorite, id);
