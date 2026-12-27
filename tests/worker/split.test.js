import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  autoSplit,
  detectPattern,
  literalPattern,
  splitBySize,
  splitOnLiteral,
  splitOnPattern,
  suggestPattern,
  preview,
} from "../../src/ui/lib/split.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/split-cases.json"), "utf8")).cases;
const CUSTOM_CASES = JSON.parse(
  readFileSync(path.join(ROOT, "tests/fixtures/split-custom-cases.json"), "utf8"),
).cases;

function splitCustom(entry) {
  return entry.mode === "literal"
    ? splitOnLiteral(entry.text, entry.value, { minChapters: 1 })
    : splitOnPattern(entry.text, entry.value, { minChapters: 1 });
}

test("splitter matches the shared fixture file (Python is the other half)", () => {
  for (const entry of CASES) {
    const plan = autoSplit(entry.text, entry.options?.maxBytes ? { maxBytes: entry.options.maxBytes } : {});
    assert.equal(plan.strategy, entry.expected.strategy, entry.name);
    assert.deepEqual(plan.chapters.map((chapter) => chapter.title), entry.expected.titles, entry.name);
    assert.deepEqual(plan.chapters.map((chapter) => chapter.number), entry.expected.numbers, entry.name);
    assert.equal(plan.preamble, entry.expected.preamble, entry.name);
  }
});

test("decorated headings keep the text around them", () => {
  const plan = splitOnPattern("before … 【Title】（01） after\n\nbody one\n\nnext … 【Two】（02）\n\nbody two");
  assert.equal(plan.strategy, "headings");
  assert.equal(plan.chapters[0].title, "Title");
  assert.equal(plan.chapters[0].number, 1);
  assert.match(plan.chapters[0].text, /^after/);
  assert.match(plan.preamble, /before/);
});

test("japanese chapters: wa, maku, kan, prologue", () => {
  const plan = splitOnPattern("序章\n\nはじめに。\n\n第一話 出会い\n\n本文。\n\n第二幕 別れ\n\n本文。\n\n第三巻 帰還\n\n本文。\n\nエピローグ\n\nおわりに。");
  assert.equal(plan.strategy, "headings");
  assert.deepEqual(
    plan.chapters.map((chapter) => chapter.title),
    ["序章", "第一話 出会い", "第二幕 別れ", "第三巻 帰還", "エピローグ"],
  );
});

test("numerals: full width digits, cjk numerals and roman", () => {
  assert.equal(splitOnPattern("第３章 テスト\n\n本文\n\n第４章 続き\n\n本文").chapters[0].title, "第３章 テスト");
  assert.equal(splitOnPattern("第十二章 归来\n\n内容\n\n第十三章 离去\n\n内容").chapters[0].title, "第十二章 归来");
  const roman = splitOnPattern("=====Book (IV)=====\n\n一\n\n=====Next (V)=====\n\n二");
  assert.deepEqual(roman.chapters.map((chapter) => chapter.number), [4, 5]);
});

test("split-by-size uses paragraph boundaries and Part titles", () => {
  const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} with enough words to take space.`).join("\n\n");
  const plan = splitBySize(text, { maxBytes: 400 });
  assert.equal(plan.strategy, "size");
  assert.ok(plan.chapters.length > 1);
  assert.match(plan.chapters[0].title, /^Part 1$/);
  // The tiny-first-chunk merge allows a small overshoot (+512 bytes headroom).
  assert.ok(plan.chapters.every((chapter) => chapter.byteSize <= 400 + 512));
});

test("detectPattern names the dominant family", () => {
  assert.equal(detectPattern("第一章 一\n\n内容\n\n第二章 二\n\n内容"), "cjk_chapter");
  assert.equal(detectPattern("Chapter 1\n\nbody\n\nChapter 2\n\nbody"), "en_chapter");
  assert.equal(detectPattern("# One\n\nbody\n\n# Two\n\nbody"), "en_chapter_heading");
  assert.equal(detectPattern("Just prose without headings at all."), null);
});

test("preview rows", () => {
  const plan = splitOnPattern("第一章 一\n\n内容\n\n第二章 二\n\n内容");
  assert.deepEqual(preview(plan, 1), [{ n: 1, title: "第一章 一", bytes: plan.chapters[0].byteSize }]);
});

test("a single heading is not enough to split", () => {
  const plan = autoSplit("第一章 唯一\n\n只有一章。");
  assert.equal(plan.strategy, "none");
});

test("custom split fixtures match the Python suite (literal + regex)", () => {
  for (const entry of CUSTOM_CASES) {
    if (entry.expected.error) {
      assert.throws(() => splitCustom(entry), /Invalid --split-pattern regex|Invalid/, entry.name);
      continue;
    }
    const plan = splitCustom(entry);
    assert.equal(plan.strategy, entry.expected.strategy, entry.name);
    assert.deepEqual(plan.chapters.map((chapter) => chapter.title), entry.expected.titles, entry.name);
    assert.deepEqual(
      plan.chapters.map((chapter) => chapter.generated),
      entry.expected.generated,
      entry.name,
    );
    assert.equal(plan.preamble, entry.expected.preamble, entry.name);
    if (entry.expected.warning) {
      assert.ok(plan.warnings.includes(entry.expected.warning), entry.name);
    }
  }
});

test("splitOnLiteral matches the whole trimmed line, case-sensitively", () => {
  const text = "Intro\n\n----\n\nOne.\n\n ---- \n\nTwo.";
  const plan = splitOnLiteral(text, "----");
  assert.equal(plan.strategy, "headings");
  assert.deepEqual(plan.chapters.map((chapter) => chapter.title), ["Chapter 1", "Chapter 2"]);
  assert.deepEqual(plan.chapters.map((chapter) => chapter.generated), [true, true]);
  assert.equal(plan.preamble, "Intro");
  // A literal is not a regex: `.` and `+` are ordinary characters.
  assert.equal(splitOnLiteral("a.b\n\nx\n\naXb\n\ny", "a.b").chapters.length, 1);
  assert.equal(splitOnPattern("a.b\n\nx\n\naXb\n\ny", "a.b", { minChapters: 1 }).chapters.length, 2);
});

test("literalPattern rejects empty and multi-line separators", () => {
  assert.equal(literalPattern("  ----  "), "----");
  assert.throws(() => literalPattern(""), /empty/);
  assert.throws(() => literalPattern("   "), /empty/);
  assert.throws(() => literalPattern("a\nb"), /single line/);
});

test("explicit patterns need one match; the auto-detector still needs two", () => {
  const text = "Scene A\n\nOnly one scene.\n";
  const explicit = splitOnPattern(text, "^Scene", { minChapters: 1 });
  assert.equal(explicit.strategy, "headings");
  assert.equal(explicit.chapters.length, 1);
  assert.equal(autoSplit(text, { pattern: "^Scene" }).strategy, "headings");
  // The built-in detector keeps its two-match minimum.
  assert.equal(autoSplit("第一章 唯一\n\n只有一章。").strategy, "none");
  assert.equal(splitOnPattern("第一章 唯一\n\n只有一章。").strategy, "none");
});

test("suggestPattern covers the documented shapes", () => {
  assert.deepEqual(suggestPattern("Chapter 12: The Beginning"), {
    mode: "regex",
    pattern: "(?i)^Chapter\\s+[0-9]+\\b.*$",
  });
  assert.deepEqual(suggestPattern("第12章 风起"), {
    mode: "regex",
    pattern: "^第\\s*[0-9０-９]+\\s*章.*$",
  });
  assert.deepEqual(suggestPattern("十二話 出会い"), {
    mode: "regex",
    pattern: "^[一二三四五六七八九十百千万零〇两]+\\s*[話章].*$",
  });
  assert.deepEqual(suggestPattern("12. Title"), {
    mode: "regex",
    pattern: "^[0-9０-９]{1,4}\\s*[.、．].*$",
  });
  // A punctuation separator becomes a plain-text literal.
  assert.deepEqual(suggestPattern("----"), { mode: "literal", pattern: "----" });
});

test("suggestPattern handles full-width digits, number words, roman and CJK units", () => {
  assert.equal(suggestPattern("Chapter １２: 开始").pattern, "(?i)^Chapter\\s+[0-9０-９]+\\b.*$");
  assert.equal(
    suggestPattern("Chapter Twelve: The Gate").pattern,
    "(?i)^Chapter\\s+(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\\b.*$",
  );
  assert.equal(
    suggestPattern("Part IV").pattern,
    "(?i)^Part\\s+(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\\b.*$",
  );
  assert.equal(suggestPattern("第１２章 続き").pattern, "^第\\s*[0-9０-９]+\\s*章.*$");
  assert.equal(suggestPattern("第一回 旅立ち").pattern, "^第\\s*[一二三四五六七八九十百千万零〇两]+\\s*回.*$");
  assert.equal(suggestPattern("１２、タイトル").pattern, "^[0-9０-９]{1,4}\\s*[.、．].*$");
  // Prose and unnumbered titles are not guessed.
  assert.equal(suggestPattern("The Beginning"), null);
  assert.equal(suggestPattern("Chapter"), null);
  assert.equal(suggestPattern(""), null);
});
