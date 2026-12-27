-- Serialstead - per-paragraph illustrations painted with Workers AI.
--
-- One photo per paragraph slot: `UNIQUE(chapter_id, paragraph_index)` keeps the
-- upsert honest, so asking again for the same paragraph replaces the row and
-- the R2 object instead of piling duplicates. `paragraph_index` is the same
-- 0-based DOM block index bookmarks and reading progress use
-- (`data-p-idx`), never a character offset: re-wrapping the text does not move
-- a slot.
--
-- The object lives in R2 under `illustrations/<work>/<chapter>/<n>-<rand>.<ext>`
-- and is served through the authenticated media proxy. The file name carries a
-- random suffix so a new paint can never overwrite the bytes a browser still has
-- cached; the old object is deleted after the row points at the new one.
--
-- `prompt` is the exact text sent to the model, kept so the reader can see what
-- a stored picture was painted from - and so a regeneration starts from the
-- same words rather than re-deriving them.
--
-- Chapter deletions cascade; a work deletion removes its chapters and therefore
-- its illustrations. The R2 objects are cleaned up in code, like cover art and
-- R2-backed chapter bodies.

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
