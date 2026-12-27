/**
 * Generated covers: the procedural SVG generator (unit) and the endpoints that
 * store it (integration through Miniflare + R2).
 *
 * The digests in tests/fixtures/cover-cases.json are shared with
 * scripts/lib/cover.py, so they are asserted here as well as in the Python suite.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bundleModule, createWorker, jsonRequest, seedWork } from "./harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/cover-cases.json"), "utf8")).cases;

const cover = await bundleModule("src/worker/cover.ts");
const { coverBytes, renderCoverSvg, wrapLines, coverKey, isGeneratedCover, randomCoverSeed } = cover;

const digest = (text) => createHash("sha256").update(text).digest("hex");
const svgFor = async (entry) => renderCoverSvg(await coverBytes(entry.seed), entry);

test("every golden cover renders byte-identical", async () => {
  for (const entry of CASES) {
    const svg = await svgFor(entry);
    assert.equal(digest(svg), entry.digest, `${entry.name}: cover art changed`);
    assert.equal(Buffer.byteLength(svg), entry.bytes, `${entry.name}: cover size changed`);
  }
});

test("the fixtures pin all five artwork schemes", () => {
  assert.deepEqual([...new Set(CASES.map((entry) => entry.scheme))].sort(), [0, 1, 2, 3, 4]);
});

test("same seed, same cover; different seed, different cover", async () => {
  const input = { seed: "stable", title: "Stable", author: "A", kind: "novel" };
  assert.equal(await svgFor(input), await svgFor(input));
  const rolls = new Set();
  for (let i = 0; i < 40; i++) rolls.add(await svgFor({ ...input, seed: randomCoverSeed() }));
  assert.equal(rolls.size, 40, "40 random seeds produced a repeat");
});

test("wrapLines breaks Latin words and hard-chunks CJK", () => {
  assert.deepEqual(wrapLines("The Hitchhiker's Guide to the Galaxy", 14, 4), [
    "The",
    "Hitchhiker's",
    "Guide to the",
    "Galaxy",
  ]);
  assert.deepEqual(wrapLines("大世界之树丛中的漫长旅途与不归的旅人", 14, 4), ["大世界之树丛中的漫长旅途与不", "归的旅人"]);
  assert.deepEqual(wrapLines("short", 14, 4), ["short"]);
  assert.deepEqual(wrapLines("", 14, 4), []);
  assert.deepEqual(wrapLines("a b c d e f g h i j k l m n o p q r s t", 3, 2), ["a b", "c …"]);
});

test("control characters never reach the SVG", async () => {
  const svg = await svgFor({ seed: "ctrl", title: "line\nbreak\ttab", author: "a\r\nb", kind: "novel" });
  const texts = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]);
  assert.ok(texts.length >= 2);
  for (const text of texts) assert.equal(text, text.trim(), "whitespace survived normalization");
  assert.match(svg, /line break tab/);
});

test("titles are XML-escaped, not injected", async () => {
  const evil = '</title><script>alert(1)</script><text x="1"';
  const svg = await svgFor({ seed: "xss", title: evil, author: evil, kind: "novel" });
  assert.equal((svg.match(/<script/g) ?? []).length, 0, "script element survived escaping");
  assert.equal((svg.match(/<svg/g) ?? []).length, 1, "title opened a nested root");
  assert.equal((svg.match(/<\/svg>/g) ?? []).length, 1);
  assert.equal((svg.match(/<\/title>/g) ?? []).length, 1, "title closed <title> early");
  assert.match(svg, /&lt;\/title&gt;&lt;script&gt;/);
  assert.equal(
    (svg.match(/<text[ >]/g) ?? []).length,
    (svg.match(/<\/text>/g) ?? []).length,
    "unbalanced text elements",
  );
});

test("output is a self-contained SVG with namespaced ids", async () => {
  const svg = await svgFor({ seed: "ids", title: "Ids", author: null, kind: "note" });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.trimEnd().endsWith("</svg>"));
  assert.match(svg, /viewBox="0 0 600 900"/);
  assert.ok(!svg.includes("http://www.w3.org/1999/xlink"), "no external references");
  assert.ok(!/<image|href=|xlink:/.test(svg), "no remote or embedded raster content");
  const ids = [...svg.matchAll(/id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(ids.length, new Set(ids).size, "duplicate ids inside one cover");
});

test("cover keys are namespaced apart from user-supplied covers", () => {
  assert.equal(coverKey("the-gatekeeper"), "covers/the-gatekeeper.svg");
  assert.equal(isGeneratedCover("covers/a.svg"), true);
  assert.equal(isGeneratedCover("media/a/cover.png"), false);
  assert.equal(isGeneratedCover("covers/a.png"), false);
  assert.equal(isGeneratedCover(null), false);
});

// ---- Endpoint ---------------------------------------------------------------

async function workerWithWork(opts = {}) {
  const w = await createWorker(opts);
  await seedWork(w.db, { slug: "demo", title: "Demo Novel", author: "A. Writer", kind: "novel" });
  return w;
}

test("POST /api/works/:slug/cover stores art and exposes it through the media proxy", async () => {
  const w = await workerWithWork();
  try {
    const res = await jsonRequest(w.fetch, "/api/works/demo/cover", {
      method: "POST",
      body: { seed: CASES[0].seed },
    });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.slug, "demo");
    assert.equal(result.coverUrl, "/api/media/covers/demo.svg");

    const stored = await w.r2.get("covers/demo.svg");
    assert.ok(stored, "no object in R2");
    assert.equal(stored.httpMetadata.contentType, "image/svg+xml");
    const svg = await stored.text();
    assert.match(svg, /Demo Novel/);
    assert.match(svg, /A\. Writer/);
    assert.match(svg, /NOVEL/);
    assert.equal(
      digest(svg),
      digest(await svgFor({ seed: CASES[0].seed, title: "Demo Novel", author: "A. Writer", kind: "novel" })),
      "the endpoint and the pure generator disagree",
    );

    const media = await w.fetch("/api/media/covers/demo.svg");
    assert.equal(media.status, 200);
    assert.equal(media.headers.get("Content-Type"), "image/svg+xml");
    assert.match(media.headers.get("Content-Disposition"), /inline/);
    assert.match(media.headers.get("Content-Security-Policy"), /sandbox/, "SVG must be sandboxed when opened directly");
    assert.match(media.headers.get("Content-Security-Policy"), /img-src data:/, "an embedded AI-cover JPEG must render inside the sandbox");

    const detail = await (await w.fetch("/api/works/demo")).json();
    assert.equal(detail.work.coverUrl, "/api/media/covers/demo.svg");
  } finally {
    await w.dispose();
  }
});

test("a random roll produces art without a body", async () => {
  const w = await workerWithWork();
  try {
    const first = await (await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: {} })).json();
    const second = await (await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: {} })).json();
    assert.notEqual(first.seed, second.seed);
    assert.match(first.seed, /^[0-9a-f]{32}$/);
    const stored = await w.r2.get("covers/demo.svg");
    assert.equal(digest(await stored.text()), digest(await (await w.fetch(first.coverUrl)).text()));
  } finally {
    await w.dispose();
  }
});

test("regenerating replaces one object and never touches a CLI cover", async () => {
  const w = await workerWithWork();
  try {
    await w.r2.put("media/demo/cover.png", new Blob(["fake"]), { httpMetadata: { contentType: "image/png" } });
    await w.db.prepare(`UPDATE works SET cover_r2_key = 'media/demo/cover.png' WHERE slug = 'demo'`).run();

    await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: { seed: "one" } });
    assert.equal((await w.db.prepare(`SELECT cover_r2_key FROM works WHERE slug='demo'`).first()).cover_r2_key, "covers/demo.svg");
    assert.ok(await w.r2.get("media/demo/cover.png"), "the user's real cover was deleted");

    await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: { seed: "two" } });
    assert.ok(await w.r2.get("covers/demo.svg"));
  } finally {
    await w.dispose();
  }
});

test("cover generation needs a bucket and an existing work", async () => {
  const w = await workerWithWork({ noR2: true });
  try {
    const res = await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: {} });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "cover_failed");
  } finally {
    await w.dispose();
  }

  const w2 = await createWorker();
  try {
    const res = await jsonRequest(w2.fetch, "/api/works/nope/cover", { method: "POST", body: {} });
    assert.equal(res.status, 404);
  } finally {
    await w2.dispose();
  }
});

test("a bad seed is rejected before anything is written", async () => {
  const w = await workerWithWork();
  try {
    for (const seed of ["", " ", "x".repeat(129), 42]) {
      const res = await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: { seed } });
      assert.equal(res.status, 400, JSON.stringify(seed));
      assert.equal((await res.json()).error.code, "bad_seed");
    }
    assert.equal((await w.db.prepare(`SELECT cover_r2_key FROM works WHERE slug='demo'`).first()).cover_r2_key, null);
  } finally {
    await w.dispose();
  }
});

// ---- Import -----------------------------------------------------------------

test("importing a new work generates a cover", async () => {
  const w = await createWorker();
  try {
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: {
        mode: "new",
        work: { title: "Fresh Book", kind: "novel", author: "Someone" },
        chapters: [{ title: "One", body: "text" }],
      },
    });
    assert.equal(res.status, 201);
    const result = await res.json();
    assert.equal(result.cover, true);

    const stored = await w.r2.get("covers/fresh-book.svg");
    assert.ok(stored, "no cover object after import");
    const svg = await stored.text();
    assert.match(svg, /Fresh Book/);
    assert.match(svg, /Someone/);
    assert.match(svg, /NOVEL/);

    const detail = await (await w.fetch("/api/works/fresh-book")).json();
    assert.equal(detail.work.coverUrl, "/api/media/covers/fresh-book.svg");

    const catalog = await (await w.fetch("/api/works")).json();
    assert.equal(catalog.items[0].coverUrl, "/api/media/covers/fresh-book.svg");
  } finally {
    await w.dispose();
  }
});

test("appending keeps an existing cover and only fills a missing one", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "kept", title: "Kept", chapters: [{ slug: "001", title: "One", body: "a" }] });
    await w.db.prepare(`UPDATE works SET cover_r2_key = 'media/kept/cover.png' WHERE slug = 'kept'`).run();

    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: { mode: "append", targetSlug: "kept", chapters: [{ title: "Two", body: "b" }] },
    });
    assert.equal((await res.json()).cover, false);
    assert.equal((await w.db.prepare(`SELECT cover_r2_key FROM works WHERE slug='kept'`).first()).cover_r2_key, "media/kept/cover.png");

    await seedWork(w.db, { slug: "bare", title: "Bare", chapters: [{ slug: "001", title: "One", body: "a" }] });
    const second = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: { mode: "append", targetSlug: "bare", chapters: [{ title: "Two", body: "b" }] },
    });
    assert.equal((await second.json()).cover, true);
    assert.ok(await w.r2.get("covers/bare.svg"), "a coverless work should get art on append");
  } finally {
    await w.dispose();
  }
});

test("import still succeeds when there is no bucket for art", async () => {
  const w = await createWorker({ noR2: true });
  try {
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: { mode: "new", work: { title: "No Bucket" }, chapters: [{ title: "One", body: "a" }] },
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).cover, false);
    assert.equal((await w.db.prepare(`SELECT cover_r2_key FROM works WHERE slug='no-bucket'`).first()).cover_r2_key, null);
  } finally {
    await w.dispose();
  }
});

test("deleting a work removes its generated cover", async () => {
  const w = await workerWithWork();
  try {
    await jsonRequest(w.fetch, "/api/works/demo/cover", { method: "POST", body: { seed: "s" } });
    assert.ok(await w.r2.get("covers/demo.svg"));
    await jsonRequest(w.fetch, "/api/works/demo", { method: "DELETE" });
    assert.equal(await w.r2.get("covers/demo.svg"), null, "cover orphaned in R2");
  } finally {
    await w.dispose();
  }
});
