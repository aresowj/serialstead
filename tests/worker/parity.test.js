/**
 * Cross-language parity: the browser/Worker code must compute the same slugs,
 * script labels and canonical tag names as the Python CLI over identical
 * fixtures.
 *
 * Python is available in this repo's test environment (`npm run test:python`
 * runs in the same CI job); if it is missing the test fails loudly rather than
 * silently skipping the guarantee.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex, slugify, uniqueSlug } from "../../src/ui/lib/slug.js";
import { detectLang } from "../../src/ui/lib/lang.js";
import { cleanText } from "../../src/ui/lib/clean.js";
import { bundleModule } from "./harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SLUG_CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/slug-cases.json"), "utf8")).cases;
const LANG_CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/lang-cases.json"), "utf8")).cases;
const CLEAN_CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/clean-cases.json"), "utf8")).cases;
const COVER_CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/cover-cases.json"), "utf8")).cases;
const TAG_CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/tag-cases.json"), "utf8")).cases;

test("slug fixtures", () => {
  for (const entry of SLUG_CASES) {
    assert.equal(slugify(entry.title), entry.slug, JSON.stringify(entry.title));
  }
});

test("slugify falls back to <fallback>-<sha8>", () => {
  assert.equal(slugify("「」"), `work-${sha256Hex("「」").slice(0, 8)}`);
  assert.equal(slugify("", { fallback: "chapter" }), `chapter-${sha256Hex("").slice(0, 8)}`);
});

test("uniqueSlug appends -2, -3", () => {
  assert.equal(uniqueSlug("a", new Set()), "a");
  assert.equal(uniqueSlug("a", new Set(["a"])), "a-2");
  assert.equal(uniqueSlug("a", new Set(["a", "a-2"])), "a-3");
});

test("sha256Hex matches the platform digest", async () => {
  for (const text of ["", "abc", "中文 title", "x".repeat(1000)]) {
    const expected = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    assert.equal(sha256Hex(text), expected);
  }
});

test("Python and JS agree on every slug and language fixture", () => {
  const script = `
import json, sys
sys.path.insert(0, "scripts")
from lib.util import slugify
from lib.lang import detect_lang

payload = json.load(sys.stdin)
print(json.dumps({
    "slugs": [slugify(title) for title in payload["titles"]],
    "langs": [detect_lang(text) for text in payload["texts"]],
}, ensure_ascii=False))
`;
  const stdout = execFileSync("python3", ["-c", script], {
    cwd: ROOT,
    input: JSON.stringify({
      titles: SLUG_CASES.map((entry) => entry.title),
      texts: LANG_CASES.map((entry) => entry.text),
    }),
    encoding: "utf8",
  });
  const result = JSON.parse(stdout);
  assert.deepEqual(result.slugs, SLUG_CASES.map((entry) => slugify(entry.title)));
  assert.deepEqual(result.langs, LANG_CASES.map((entry) => detectLang(entry.text)));
});

test("clean fixtures: JS agrees with Python and matches expected output", () => {  const script = `
import json, sys
sys.path.insert(0, "scripts")
from lib.clean import clean_text

payload = json.load(sys.stdin)
results = []
for case in payload["cases"]:
    cleaned = clean_text(case["text"], drop_junk=True)
    results.append({
        "text": cleaned.text,
        "dropped": cleaned.dropped,
        "warnings": cleaned.warnings,
    })
print(json.dumps(results, ensure_ascii=False))
`;
  const stdout = execFileSync("python3", ["-c", script], {
    cwd: ROOT,
    input: JSON.stringify({ cases: CLEAN_CASES }),
    encoding: "utf8",
  });
  const pythonResults = JSON.parse(stdout);

  for (let i = 0; i < CLEAN_CASES.length; i++) {
    const jsResult = cleanText(CLEAN_CASES[i].text, { dropJunk: true });
    const pyResult = pythonResults[i];
    assert.equal(jsResult.text, pyResult.text, CLEAN_CASES[i].name + ": text mismatch");
    assert.deepEqual(jsResult.dropped, pyResult.dropped, CLEAN_CASES[i].name + ": dropped mismatch");
    assert.deepEqual(jsResult.warnings, pyResult.warnings, CLEAN_CASES[i].name + ": warnings mismatch");
    assert.equal(jsResult.dropped.length, CLEAN_CASES[i].expected.droppedCount, CLEAN_CASES[i].name + ": droppedCount");
  }
});

test("cover fixtures: the two generators emit the same bytes", async () => {
  const { coverBytes, renderCoverSvg, wrapLines } = await bundleModule("src/worker/cover.ts");
  const script = `
import json, sys
sys.path.insert(0, "scripts")
from lib.cover import cover_bytes, render_cover_svg, wrap_lines

payload = json.load(sys.stdin)
svgs = [
    render_cover_svg(
        cover_bytes(case["seed"]),
        title=case["title"],
        author=case["author"],
        kind=case["kind"],
    )
    for case in payload["cases"]
]
wraps = [wrap_lines(text, size, lines) for text, size, lines in payload["wraps"]]
print(json.dumps({"svgs": svgs, "wraps": wraps}, ensure_ascii=False))
`;
  const wraps = [
    ["The Hitchhiker's Guide to the Galaxy", 14, 4],
    ["大世界之树丛中的漫长旅途与不归的旅人", 14, 4],
    ["a b c d e f g h i j k l m n o p q r s t", 3, 2],
    ["  padded   words  here ", 8, 2],
    ["line\nbreak\tand tabs", 14, 4],
    ["🐙 emoji titles are code points not units", 12, 4],
    ["", 14, 4],
  ];
  const stdout = execFileSync("python3", ["-c", script], {
    cwd: ROOT,
    input: JSON.stringify({ cases: COVER_CASES, wraps }),
    encoding: "utf8",
  });
  const result = JSON.parse(stdout);

  for (let i = 0; i < COVER_CASES.length; i++) {
    const entry = COVER_CASES[i];
    const js = renderCoverSvg(await coverBytes(entry.seed), entry);
    assert.equal(js, result.svgs[i], `${entry.name}: JS and Python covers differ`);
    assert.equal(sha256Bytes(js), entry.digest, `${entry.name}: digest drifted from the fixture`);
  }
  for (let i = 0; i < wraps.length; i++) {
    assert.deepEqual(wrapLines(wraps[i][0], wraps[i][1], wraps[i][2]), result.wraps[i], `wrap ${i}`);
  }
});

test("tag fixtures: the Worker and the CLI fold names identically", async () => {
  const { tagTokens, normalizeTag } = await bundleModule("src/worker/db.ts");
  const script = `
import json, sys
sys.path.insert(0, "scripts")
from lib.util import tag_tokens

payload = json.load(sys.stdin)
print(json.dumps([tag_tokens(case["input"]) for case in payload["cases"]], ensure_ascii=False))
`;
  const stdout = execFileSync("python3", ["-c", script], {
    cwd: ROOT,
    input: JSON.stringify({ cases: TAG_CASES }),
    encoding: "utf8",
  });
  const python = JSON.parse(stdout);

  for (let i = 0; i < TAG_CASES.length; i++) {
    const entry = TAG_CASES[i];
    const js = tagTokens(entry.input);
    assert.deepEqual(js, entry.tags, `${entry.name}: Worker output drifted from the fixture`);
    assert.deepEqual(js, python[i], `${entry.name}: Worker and CLI disagree`);
    assert.deepEqual(tagTokens(js.join(" ")), js, `${entry.name}: canonicalization is not idempotent`);
    assert.equal(
      normalizeTag(entry.input),
      js.length === 1 ? js[0] : null,
      `${entry.name}: normalizeTag only accepts a single tag`,
    );
  }
});

test("the generated traditional -> simplified tables are the same table", async () => {
  const { PAIRS_BLOB } = await bundleModule("src/worker/tag-t2s.ts");
  const stdout = execFileSync(
    "python3",
    ["-c", 'import sys; sys.path.insert(0, "scripts"); from lib.tag_t2s import PAIRS_BLOB; print(PAIRS_BLOB)'],
    { cwd: ROOT, encoding: "utf8" },
  ).trim();
  assert.equal(PAIRS_BLOB, stdout, "only one of the two tables was regenerated");
  assert.equal(PAIRS_BLOB.length % 2, 0);
});

function sha256Bytes(text) {
  return createHash("sha256").update(text).digest("hex");
}
