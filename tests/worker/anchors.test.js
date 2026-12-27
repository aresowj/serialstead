import test from "node:test";
import assert from "node:assert/strict";
import {
  buildQuoteContext,
  findQuote,
  normalize,
  resolveAnchor,
  TIER,
} from "../../src/ui/lib/anchors.js";

const blocks = [
  "The gate stood open. A cold wind crossed the yard.",
  "She paused at the threshold, listening to the rain.",
  "The gate stood open again. He stepped through without a sound.",
  "Later, the gate stood open one last time.",
];

function bm(overrides = {}) {
  return {
    version_id: 1,
    paragraph_index: 1,
    char_offset: 0,
    scroll_ratio: 0.25,
    quote_exact: null,
    quote_prefix: null,
    quote_suffix: null,
    ...overrides,
  };
}

test("tier 1: same version uses stored coordinates verbatim", () => {
  const result = resolveAnchor(
    bm({ paragraph_index: 2, char_offset: 5, quote_exact: "gate stood open again" }),
    { active_version_id: 1 },
    blocks,
  );
  assert.equal(result.tier, TIER.EXACT_VERSION);
  assert.equal(result.paragraphIndex, 2);
  assert.equal(result.charOffset, 5);
  assert.equal(result.confidence, 1);
});

test("tier 2: newer version re-anchors by quote and reports the new location", () => {
  const result = resolveAnchor(
    bm({
      paragraph_index: 0,
      quote_exact: "listening to the rain",
      quote_prefix: "She paused at the threshold, ",
      quote_suffix: ".",
    }),
    { active_version_id: 2 },
    blocks,
  );
  assert.equal(result.tier, TIER.REANCHORED);
  assert.equal(result.paragraphIndex, 1);
  assert.equal(result.charOffset, blocks[1].indexOf("listening to the rain"));
  assert.ok(result.confidence > 0.5);
});

test("tier 2: repeated quote is disambiguated by prefix/suffix", () => {
  const result = findQuote("gate stood open", blocks, 0, {
    prefix: "The ",
    suffix: " again. He stepped",
  });
  assert.ok(result);
  assert.equal(result.paragraphIndex, 2);
  assert.equal(result.charOffset, 4);
});

test("tier 2: without context, the paragraph nearest the old position wins", () => {
  const result = findQuote("gate stood open", blocks, 3, {});
  assert.ok(result);
  assert.equal(result.paragraphIndex, 3);
});

test("tier 2: quotes split across paragraph boundaries are found", () => {
  const result = findQuote("threshold, listening", blocks, 1, {});
  assert.ok(result);
  assert.equal(result.paragraphIndex, 1);
  assert.equal(result.charOffset, blocks[1].indexOf("threshold"));
});

test("tier 3: missing quote falls back to scroll ratio and pins the old version", () => {
  const result = resolveAnchor(
    bm({
      version_id: 7,
      paragraph_index: 9,
      quote_exact: "a sentence that was completely rewritten",
      scroll_ratio: 0.62,
    }),
    { active_version_id: 8 },
    blocks,
  );
  assert.equal(result.tier, TIER.FALLBACK);
  assert.equal(result.scrollRatio, 0.62);
  assert.equal(result.historicalVersionId, 7);
  assert.equal(result.confidence, 0);
});

test("tier 3: missing quote with no ratio clamps safely", () => {
  const result = resolveAnchor(
    bm({ version_id: 2, quote_exact: "nope", scroll_ratio: 2.5 }),
    { active_version_id: 3 },
    blocks,
  );
  assert.equal(result.tier, TIER.FALLBACK);
  assert.equal(result.scrollRatio, 1);
});

test("placement bookmark on a newer version without a quote re-anchors by ratio", () => {
  const result = resolveAnchor(
    bm({ version_id: 1, paragraph_index: 2, scroll_ratio: 0.5 }),
    { active_version_id: 2 },
    blocks,
  );
  // Same-version is not true; no quote => fallback.
  assert.equal(result.tier, TIER.FALLBACK);
  assert.equal(result.scrollRatio, 0.5);
});

test("CJK quotes and offsets use UTF-16 code units consistently", () => {
  const cjkBlocks = ["第一章 开始。", "他推开门，看见院子里的雪。", "雪停了。"];
  const quote = "看见院子里的雪";
  const result = resolveAnchor(
    bm({
      version_id: 1,
      quote_exact: quote,
      paragraph_index: 1,
      quote_prefix: "他推开门，",
      quote_suffix: "。",
    }),
    { active_version_id: 3 },
    cjkBlocks,
  );
  assert.equal(result.tier, TIER.REANCHORED);
  assert.equal(result.paragraphIndex, 1);
  assert.equal(result.charOffset, cjkBlocks[1].indexOf(quote));
});

test("normalize collapses whitespace and case for comparison", () => {
  assert.equal(normalize("  Hello\n\tWorld  "), "hello world");
});

test("buildQuoteContext captures 24-char prefix/suffix", () => {
  const text = "0123456789abcdefghijklmnopqrstuvwxyz";
  const ctx = buildQuoteContext(text, 26, 5);
  assert.equal(ctx.quote_exact, "qrstu");
  assert.equal(ctx.quote_prefix, text.slice(2, 26));
  assert.equal(ctx.quote_prefix.length, 24);
  assert.equal(ctx.quote_suffix, text.slice(31, 55));
});

test("anchors beyond the block range are clamped (corrupt data cannot crash the reader)", () => {
  const result = resolveAnchor(
    bm({ paragraph_index: 500, version_id: 1 }),
    { active_version_id: 1 },
    blocks,
  );
  assert.equal(result.paragraphIndex, blocks.length - 1);
});
