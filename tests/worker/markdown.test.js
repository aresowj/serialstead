import test from "node:test";
import assert from "node:assert/strict";
import { blockTexts, parseBlocks, renderBlocks, renderInline } from "../../src/ui/lib/markdown.js";

test("paragraphs, headings, quotes, and lists get deterministic 0-based indices", () => {
  const md = `# Chapter One

First paragraph.

> A quoted line.

- one
- two

Second paragraph.`;
  const blocks = parseBlocks(md);
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "paragraph", "blockquote", "li", "li", "paragraph"]);
  assert.deepEqual(blocks.map((b) => b.index), [0, 1, 2, 3, 4, 5]);
  assert.equal(blocks[0].text, "Chapter One");
  assert.equal(blocks[3].text, "one");
});

test("each block reports its offset in the source markdown", () => {
  const md = `# Chapter One

First paragraph.

- alpha
- beta

Last paragraph.`;
  const blocks = parseBlocks(md);
  for (const block of blocks) {
    const slice = md.slice(block.start);
    assert.ok(
      slice.startsWith(block.raw ?? block.text ?? "") || block.type === "li" || block.type === "heading",
      `block ${block.index} (${block.type}) does not start at its source offset`,
    );
  }
  // Offsets are strictly increasing and usable as split points.
  assert.deepEqual([...blocks].sort((a, b) => a.start - b.start).map((b) => b.start), blocks.map((b) => b.start));
  const first = blocks.find((b) => b.type === "li" && b.text === "beta");
  assert.equal(md.slice(first.start), "- beta\n\nLast paragraph.");
  const last = blocks[blocks.length - 1];
  assert.equal(md.slice(last.start), "Last paragraph.");
});

test("rendered HTML carries data-p-idx on every anchored block", () => {
  const html = renderBlocks(parseBlocks("# T\n\nA\n\n> B\n\n- C"));
  const indices = [...html.matchAll(/data-p-idx="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(indices, [0, 1, 2, 3]);
  assert.match(html, /<h2 data-p-idx="0">T<\/h2>/);
  assert.match(html, /<p data-p-idx="1">A<\/p>/);
  assert.match(html, /<blockquote data-p-idx="2">B<\/blockquote>/);
  assert.match(html, /<li data-p-idx="3">C<\/li>/);
});

test("blank-line separation controls paragraph count (matches CLI word counting)", () => {
  const a = parseBlocks("line one\nline two\n\nline three");
  assert.equal(a.length, 2);
  assert.equal(a[0].text, "line one line two");
  assert.equal(a[1].text, "line three");
});

test("CJK text is preserved without injected spaces", () => {
  const blocks = parseBlocks("第一段内容。\n\n第二段内容。");
  assert.deepEqual(blockTexts("第一段内容。\n\n第二段内容。"), ["第一段内容。", "第二段内容。"]);
  assert.equal(blocks.length, 2);
});

test("fenced code blocks are escaped and never execute markup", () => {
  const md = "```html\n<script>alert(1)</script>\n```";
  const html = renderBlocks(parseBlocks(md));
  assert.match(html, /&lt;script&gt;/);
  assert.ok(!html.includes("<script>"));
});

test("block text matches rendered DOM text (bookmark offsets stay aligned)", () => {
  const md = "A **bold** word, a [link](https://example.com) and `code` here.\n\n![pic](x.png) caption.";
  const blocks = parseBlocks(md);
  assert.equal(blocks[0].text, "A bold word, a link and code here.");
  assert.equal(blocks[0].raw, md.split("\n")[0]);
  // Inline images contribute no text content.
  assert.equal(blocks[1].text, " caption.");
  const html = renderBlocks(blocks);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<a href="https:\/\/example\.com"/);
  assert.match(html, /<code>code<\/code>/);
});

test("raw HTML in prose is escaped", () => {
  const html = renderBlocks(parseBlocks('<img src=x onerror="alert(1)">'));
  assert.match(html, /&lt;img/);
  assert.ok(!html.includes("onerror=\""));
});

test("javascript: links are dropped", () => {
  assert.equal(renderInline("[click](javascript:alert)"), "click");
  assert.match(renderInline("[ok](https://example.com)"), /href="https:\/\/example\.com"/);
  assert.match(renderInline("**bold** and *italic*"), /<strong>bold<\/strong> and <em>italic<\/em>/);
});

test("horizontal rules are not anchored blocks", () => {
  const md = "before\n\n---\n\nafter";
  const blocks = parseBlocks(md);
  assert.deepEqual(blocks.map((b) => b.type), ["paragraph", "hr", "paragraph"]);
  assert.deepEqual(blocks.map((b) => b.index), [0, 1, 2]);
  const html = renderBlocks(blocks);
  assert.match(html, /<hr>/);
  assert.match(html, /data-p-idx="2"/);
});

test("setext headings and fenced code fences parse", () => {
  const md = "Chapter\n=======\n\nbody\n\n~~~\ncode\n~~~";
  const blocks = parseBlocks(md);
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[0].text, "Chapter");
  assert.equal(blocks[2].type, "code");
  assert.equal(blocks[2].text, "code");
});

test("list items keep their own indices even across ordered/unordered switches", () => {
  const md = "- a\n- b\n\n1. c\n2. d";
  const blocks = parseBlocks(md);
  assert.deepEqual(blocks.map((b) => [b.type, b.index, b.ordered]), [
    ["li", 0, false],
    ["li", 1, false],
    ["li", 2, true],
    ["li", 3, true],
  ]);
});
