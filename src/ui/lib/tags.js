/**
 * Tag input parsing for every tag field in the app.
 *
 * The canonical shape (lowercase, traditional Han folded to simplified, no
 * spaces or punctuation) is owned by the Worker's `tagTokens`, which the CLI
 * mirrors in Python — the browser must not invent a second rule. What it does
 * own is the delimiter set, so one field entry can add several tags.
 */

const SEPARATORS = /[\s,，、;；]+/;

/** Split what the user typed into single tag entries, in order, empties gone. */
export function parseTagInput(value) {
  const seen = [];
  for (const piece of String(value ?? "").split(SEPARATORS)) {
    const tag = piece.trim();
    if (tag && !seen.includes(tag)) seen.push(tag);
  }
  return seen;
}
