/**
 * Bookmark anchor resolution — the 3-tier ladder.
 *
 * Tier 1 (same version): the bookmark already points at the active version, so
 *   `paragraph_index` is authoritative.
 * Tier 2 (newer version): fuzzy-match `quote_exact` inside the active chapter,
 *   disambiguated by `quote_prefix` / `quote_suffix`. Returns a proposal with
 *   the new paragraph index and char offset (the UI offers a "Re-anchored from
 *   vN" badge + one-click commit).
 * Tier 3 (fallback): text was rewritten or deleted. Return `scroll_ratio` plus
 *   a link to the pinned historical snapshot.
 *
 * This module is dependency-free and shared by the UI and the unit tests.
 */

const PREFIX_LEN = 24;
const SUFFIX_LEN = 24;

export const TIER = {
  EXACT_VERSION: "same-version",
  REANCHORED: "reanchored",
  FALLBACK: "fallback",
};

/**
 * @param {object} bookmark   { version_id, paragraph_index, char_offset, scroll_ratio, quote_exact, quote_prefix, quote_suffix }
 * @param {object} chapter    { active_version_id }
 * @param {string[]} blocks   Plain text of each anchored block, index-aligned with data-p-idx
 * @returns {{tier: string, paragraphIndex: number, charOffset: number, scrollRatio: number, confidence: number, historicalVersionId?: number}}
 */
export function resolveAnchor(bookmark, chapter, blocks) {
  const activeVersion = chapter?.active_version_id ?? chapter?.activeVersionId ?? null;
  const bmVersion = bookmark?.version_id ?? bookmark?.versionId ?? null;
  const fallback = {
    tier: TIER.FALLBACK,
    paragraphIndex: clampIndex(bookmark?.paragraph_index ?? bookmark?.paragraphIndex ?? 0, blocks.length),
    charOffset: Math.max(0, Number(bookmark?.char_offset ?? bookmark?.charOffset ?? 0) || 0),
    scrollRatio: clampRatio(bookmark?.scroll_ratio ?? bookmark?.scrollRatio ?? 0),
    confidence: 0,
    historicalVersionId: bmVersion ?? undefined,
  };

  const sameVersion = activeVersion != null && bmVersion != null && Number(bmVersion) === Number(activeVersion);
  if (sameVersion) {
    const pi = Number(bookmark?.paragraph_index ?? bookmark?.paragraphIndex ?? 0);
    return {
      tier: TIER.EXACT_VERSION,
      paragraphIndex: clampIndex(pi, blocks.length),
      charOffset: Math.max(0, Number(bookmark?.char_offset ?? bookmark?.charOffset ?? 0) || 0),
      scrollRatio: clampRatio(bookmark?.scroll_ratio ?? bookmark?.scrollRatio ?? 0),
      confidence: 1,
    };
  }

  const quote = String(bookmark?.quote_exact ?? bookmark?.quoteExact ?? "").trim();
  if (!quote) return fallback;

  const preferred = Number(bookmark?.paragraph_index ?? bookmark?.paragraphIndex ?? -1);
  const match = findQuote(quote, blocks, preferred, {
    prefix: String(bookmark?.quote_prefix ?? bookmark?.quotePrefix ?? ""),
    suffix: String(bookmark?.quote_suffix ?? bookmark?.quoteSuffix ?? ""),
  });
  if (!match) return fallback;

  // Compute a scroll ratio so tier-2 jumps still land in the right region if
  // the user dismisses the re-anchor proposal.
  let total = 0;
  for (const b of blocks) total += Math.max(1, b.length);
  let before = 0;
  for (let i = 0; i < match.paragraphIndex; i++) before += Math.max(1, blocks[i].length);
  before += match.charOffset;

  return {
    tier: TIER.REANCHORED,
    paragraphIndex: match.paragraphIndex,
    charOffset: match.charOffset,
    scrollRatio: total > 0 ? Math.min(1, before / total) : 0,
    confidence: match.confidence,
  };
}

/**
 * Find `quote` across blocks. Handles quotes split over paragraph boundaries by
 * joining with a space. Prefers the neighbourhood of the old paragraph index,
 * then exact prefix/suffix agreement, then earliest occurrence.
 */
export function findQuote(quote, blocks, preferredIndex, { prefix = "", suffix = "" } = {}) {
  const needle = normalize(quote);
  if (!needle) return null;

  const candidates = [];
  for (let i = 0; i < blocks.length; i++) {
    const text = blocks[i] ?? "";
    const normText = normalize(text);
    if (!normText) continue;
    let from = 0;
    while (from <= normText.length) {
      const at = normText.indexOf(needle, from);
      if (at === -1) break;
      const charOffset = denormalizeOffset(text, at);
      candidates.push({
        paragraphIndex: i,
        charOffset,
        score: scoreCandidate(text, at, needle, prefix, suffix, i, preferredIndex),
      });
      from = at + Math.max(1, needle.length);
    }
  }

  if (candidates.length) return best(candidates);

  // Cross-paragraph match: join adjacent blocks (2 at a time) with a single space.
  for (let i = 0; i + 1 < blocks.length; i++) {
    const joined = `${blocks[i] ?? ""} ${blocks[i + 1] ?? ""}`;
    const normJoined = normalize(joined);
    const at = normJoined.indexOf(needle);
    if (at === -1) continue;
    const charOffset = denormalizeOffset(blocks[i] ?? "", Math.min(at, (blocks[i] ?? "").length));
    candidates.push({
      paragraphIndex: i,
      charOffset,
      score: 40 + scoreCandidate(joined, at, needle, prefix, suffix, i, preferredIndex),
    });
  }
  return candidates.length ? best(candidates) : null;
}

function best(candidates) {
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.paragraphIndex !== b.paragraphIndex) return a.paragraphIndex - b.paragraphIndex;
    return a.charOffset - b.charOffset;
  });
  const top = candidates[0];
  // Confidence: how much better than any competing occurrence.
  const rivals = candidates.filter(
    (c) => c.paragraphIndex !== top.paragraphIndex || c.charOffset !== top.charOffset,
  );
  const runnerUp = rivals.length ? Math.max(...rivals.map((c) => c.score)) : 0;
  const margin = rivals.length ? Math.max(0, top.score - runnerUp) : 30;
  return {
    paragraphIndex: top.paragraphIndex,
    charOffset: top.charOffset,
    confidence: Math.min(1, (60 + margin) / 100),
  };
}

function scoreCandidate(text, at, needle, prefix, suffix, index, preferredIndex) {
  let score = 50;
  if (normalize(text) === needle) score += 25;
  else if (at === 0) score += 8;
  else if (at + needle.length >= normalize(text).length) score += 5;

  if (prefix) {
    const want = normalize(prefix).slice(-PREFIX_LEN).trimEnd();
    const got = normalize(text).slice(Math.max(0, at - want.length - 1), at).trimEnd();
    if (want && got.endsWith(want)) score += 30;
    else if (want && got.length && want.includes(got)) score += 6;
  }
  if (suffix) {
    const want = normalize(suffix).slice(0, SUFFIX_LEN).trimStart();
    const end = at + needle.length;
    const got = normalize(text).slice(end, end + want.length + 1).trimStart();
    if (want && got.startsWith(want)) score += 30;
    else if (want && got.length && want.includes(got)) score += 6;
  }
  if (preferredIndex >= 0) {
    const dist = Math.abs(index - preferredIndex);
    if (dist === 0) score += 12;
    else if (dist === 1) score += 5;
    else if (dist <= 3) score += 2;
    else if (dist > 20) score -= 8;
  }
  return score;
}

/** Normalize for comparison: collapse whitespace, unify CJK full-width space, casefold. */
export function normalize(s) {
  return String(s ?? "")
    .replace(/\s+/g, " ")
    .replace(/\u3000/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .trim()
    .toLowerCase();
}

/**
 * Map a normalised offset back to an offset in the original string.
 * (Whitespace collapsing means surfaces can differ in length.)
 */
function denormalizeOffset(original, normalizedOffset) {
  let seen = 0;
  let i = 0;
  const s = String(original ?? "");
  let pendingSpace = false;
  while (i < s.length) {
    const ch = s[i];
    const isSpace = /\s/.test(ch);
    if (isSpace) {
      if (seen > 0) pendingSpace = true;
      i++;
      continue;
    }
    if (pendingSpace) {
      seen++; // the collapsed space
      pendingSpace = false;
      if (seen > normalizedOffset) return i;
    }
    seen++;
    if (seen > normalizedOffset) return i;
    i++;
  }
  return s.length;
}

export function clampIndex(value, length) {
  const n = Math.trunc(Number(value) || 0);
  if (length <= 0) return 0;
  return Math.min(length - 1, Math.max(0, n));
}

export function clampRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** Build the ~24-char prefix/suffix context stored with a highlight. */
export function buildQuoteContext(paragraphText, charOffset, quoteLength) {
  const text = String(paragraphText ?? "");
  const start = Math.max(0, Math.trunc(charOffset) || 0);
  const end = Math.min(text.length, start + Math.max(0, Math.trunc(quoteLength) || 0));
  return {
    quote_exact: text.slice(start, end),
    quote_prefix: text.slice(Math.max(0, start - PREFIX_LEN), start),
    quote_suffix: text.slice(end, Math.min(text.length, end + SUFFIX_LEN)),
  };
}

/**
 * Given a DOM selection range inside the chapter container, return an anchor
 * descriptor suitable for POST /api/bookmarks.
 */
export function selectionToAnchor(selection, container, blockSelector = "[data-p-idx]") {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;

  const startBlock = closestBlock(range.startContainer, container, blockSelector);
  const endBlock = closestBlock(range.endContainer, container, blockSelector);
  if (!startBlock) return null;
  if (startBlock !== endBlock) {
    // Only support single-block highlights; clamp to the start block's tail.
    const text = startBlock.textContent ?? "";
    const offset = offsetWithin(startBlock, range.startContainer, range.startOffset);
    const quote = text.slice(offset).trim();
    if (!quote) return null;
    return {
      paragraphIndex: Number(startBlock.dataset.pIdx),
      charOffset: offset,
      quoteExact: quote,
      ...prefixSuffix(startBlock.textContent ?? "", offset, quote.length),
      scrollRatio: blockScrollRatio(startBlock, container),
    };
  }

  const offset = offsetWithin(startBlock, range.startContainer, range.startOffset);
  const quote = String(range.toString());
  if (!quote.trim()) return null;
  return {
    paragraphIndex: Number(startBlock.dataset.pIdx),
    charOffset: offset,
    quoteExact: quote,
    ...prefixSuffix(startBlock.textContent ?? "", offset, quote.length),
    scrollRatio: blockScrollRatio(startBlock, container),
  };
}

function closestBlock(node, container, selector) {
  let el = node.nodeType === 1 ? node : node.parentElement;
  while (el && el !== container) {
    if (el.matches?.(selector)) return el;
    el = el.parentElement;
  }
  return null;
}

function offsetWithin(block, node, nodeOffset) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let total = 0;
  let current;
  while ((current = walker.nextNode())) {
    if (current === node) return total + nodeOffset;
    total += current.textContent?.length ?? 0;
  }
  // Node might be an element (e.g. selection starts at element boundary).
  if (node.nodeType === 1) {
    const r = document.createRange();
    r.setStart(block, 0);
    r.setEnd(node, nodeOffset);
    return r.toString().length;
  }
  return total;
}

function prefixSuffix(text, offset, length) {
  const start = Math.max(0, offset);
  const end = Math.min(text.length, start + length);
  return {
    quotePrefix: text.slice(Math.max(0, start - PREFIX_LEN), start),
    quoteSuffix: text.slice(end, Math.min(text.length, end + SUFFIX_LEN)),
  };
}

/** Ratio of a block's top within the chapter body (used for tier-3 fallbacks). */
export function blockScrollRatio(block, container) {
  const cRect = container.getBoundingClientRect();
  const bRect = block.getBoundingClientRect();
  const height = container.scrollHeight || cRect.height || 1;
  const offset = bRect.top - cRect.top + (container.scrollTop || 0);
  return clampRatio(offset / height);
}

/** Wrap `quote` in <mark> inside an already-rendered block element. */
export function applyHighlightToElement(blockEl, charOffset, quote, color = "amber", bookmarkId = null) {
  if (!blockEl || !quote) return false;
  const full = blockEl.textContent ?? "";
  const start = Math.max(0, Math.trunc(charOffset) || 0);
  let at = start;
  if (full.slice(at, at + quote.length) !== quote) {
    const found = full.indexOf(quote);
    if (found === -1) return false;
    at = found;
  }
  const end = at + quote.length;

  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  const segments = [];
  let node;
  let cursor = 0;
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length ?? 0;
    const nodeStart = cursor;
    cursor += len;
    if (cursor > at && nodeStart < end) {
      segments.push({
        node,
        localStart: Math.max(0, at - nodeStart),
        localEnd: Math.min(len, end - nodeStart),
      });
    }
  }

  // Work backwards so splitText() calls never invalidate earlier offsets.
  let wrapped = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    const { node: tn, localStart, localEnd } = segments[i];
    if (localEnd <= localStart) continue;
    let target = tn;
    if (localStart > 0) target = target.splitText(localStart);
    const remainder = target.splitText(localEnd - localStart);
    const mark = document.createElement("mark");
    mark.className = "hl";
    mark.dataset.color = color || "amber";
    if (bookmarkId != null) mark.dataset.bookmarkId = String(bookmarkId);
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
    void remainder;
    wrapped++;
  }
  return wrapped > 0;
}
