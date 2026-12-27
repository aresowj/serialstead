-- Serialstead - tag aliases.
--
-- An alias is another *name* for a tag: typing it anywhere a tag name is
-- accepted (work tag fields, the catalog `?tag=` filter, rename/merge/delete
-- targets) resolves to the canonical tag instead of creating a second tag.
-- `alias` is stored in the same canonical shape as `tags.name` (migration
-- 0002's rule), and a name is never both a tag and an alias: the API refuses
-- to create either while the other exists.
--
-- Aliases point at the tag row, not its name, so renaming a tag keeps its
-- aliases working, and merging a tag folds its aliases onto the survivor
-- (in code, alongside the `work_tags` move). Deleting a tag deletes its
-- aliases with it.

CREATE TABLE IF NOT EXISTS tag_aliases (
  alias TEXT PRIMARY KEY,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tag_aliases_tag
  ON tag_aliases(tag_id, alias);
