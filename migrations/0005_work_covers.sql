-- AI cover candidates, awaiting the reader's Save.
--
-- A paint used to replace `works.cover_r2_key` immediately, so trying another
-- prompt meant overwriting the cover the reader already had. Candidates are now
-- stored beside the saved cover and promoted by an explicit save:
--
--  * `r2_key` is unique, so every paint keeps its own object under
--    `covers/<slug>/ai-<version>.svg` and the UI can compare them;
--  * saving a candidate points `works.cover_r2_key` at that object and removes
--    the row, so a saved cover is no longer a candidate;
--  * a work keeps at most ten candidates; the oldest are deleted (row and R2
--    object) when an eleventh paint lands.
--
-- Deleting a work cascades these rows; `deleteWork` reads the keys first so the
-- R2 objects go too.

CREATE TABLE IF NOT EXISTS work_covers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_covers_work
  ON work_covers(work_id, id DESC);
