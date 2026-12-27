/**
 * Per-paragraph illustrations: the reader's *Illustrate* mode.
 *
 * `POST  /api/works/:slug/chapters/:id/illustrations/prepare` — the prompt for
 *        one paragraph; writes nothing.
 * `POST  /api/works/:slug/chapters/:id/illustrations` — paint and store it.
 * `DELETE /api/works/:slug/chapters/:id/illustrations/:index` — drop it.
 *
 * Same contract as the AI cover — write-gated, fixed error messages that never
 * echo the paragraph — plus the storage rules of any generated art: the object
 * lands under `illustrations/`, `works.updated_at` stays put, and nothing is
 * written until the model's answer validates as an image.
 *
 * The model is stubbed through `createWorker({ai})`, exactly as the cover
 * suite does; live paint quality is out of reach here.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedWork, bundleModule } from "./harness.mjs";

const { AI_COVER_MODEL, PARAGRAPH_PROMPT_CHARS, paragraphPrompt } = await bundleModule("src/worker/ai.ts");

const json = (res) => res.json();

const paint = (w, slug, id, body) =>
  jsonRequest(w.fetch, `/api/works/${slug}/chapters/${id}/illustrations`, { method: "POST", body });

const prepare = (w, slug, id, body) =>
  jsonRequest(w.fetch, `/api/works/${slug}/chapters/${id}/illustrations/prepare`, { method: "POST", body });

const remove = (w, slug, id, index) =>
  jsonRequest(w.fetch, `/api/works/${slug}/chapters/${id}/illustrations/${index}`, { method: "DELETE" });

/** The shortest byte string that passes the JPEG magic check: FF D8 FF E0 00 10. */
const JPEG_BASE64 = "/9j/4AAQ";
const painted = { ai: { response: { image: JPEG_BASE64 } } };

const BODY = [
  "# First",
  "",
  "Hello world. This is the first paragraph with a distinctive phrase.",
  "",
  "Second paragraph here.",
].join("\n");

async function chapterId(w, slug, chapterSlug) {
  const row = await w.db
    .prepare(`SELECT c.id FROM chapters c JOIN works w ON w.id = c.work_id WHERE w.slug = ? AND c.slug = ?`)
    .bind(slug, chapterSlug)
    .first();
  return Number(row.id);
}

test("illustrating needs the same write gate as every other chapter route", async () => {
  const w = await createWorker({ devBypass: false, ...painted });
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    const id = await chapterId(w, "gated", "001-first");
    assert.equal((await paint(w, "gated", id, { paragraphIndex: 1 })).status, 401);
    assert.equal((await prepare(w, "gated", id, { paragraphIndex: 1 })).status, 401);
    assert.equal((await remove(w, "gated", id, 1)).status, 401);
    assert.equal(w.aiCalls.length, 0, "an unauthenticated call must not spend a model run");
  } finally {
    await w.dispose();
  }
});

test("a cross-origin illustrate call is refused before anything is read", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    const id = await chapterId(w, "gated", "001-first");
    const res = await jsonRequest(w.fetch, `/api/works/gated/chapters/${id}/illustrations`, {
      method: "POST",
      body: { paragraphIndex: 1 },
      headers: { origin: "https://evil.example" },
    });
    assert.equal(res.status, 403);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("unknown work, foreign chapter id and archived work are 404 without a model call", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "one", title: "One" });
    await seedWork(w.db, { slug: "two", title: "Two", chapters: [{ slug: "001-a", title: "A", number: 1, body: BODY }] });
    const foreign = await chapterId(w, "two", "001-a");
    // The id exists, but not under this work.
    assert.equal((await paint(w, "one", foreign, { paragraphIndex: 1 })).status, 404);
    assert.equal((await paint(w, "nope", 1, { paragraphIndex: 1 })).status, 404);

    const own = await chapterId(w, "one", "001-first");
    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE slug = 'one'`).bind(new Date().toISOString()).run();
    assert.equal((await paint(w, "one", own, { paragraphIndex: 1 })).status, 404);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("the paragraph index is validated against the chapter's real blocks", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "idx", title: "Idx" });
    const id = await chapterId(w, "idx", "001-first");

    assert.equal((await paint(w, "idx", id, {})).status, 400, "paragraphIndex is required");
    assert.equal((await paint(w, "idx", id, { paragraphIndex: -1 })).status, 400);
    assert.equal((await paint(w, "idx", id, { paragraphIndex: 1.5 })).status, 400);
    // # First / paragraph / paragraph = blocks 0..2; 99 is past the end.
    assert.equal((await paint(w, "idx", id, { paragraphIndex: 99 })).status, 400);
    assert.equal(w.aiCalls.length, 0, "a bad index never spends a model run");
  } finally {
    await w.dispose();
  }
});

test("prepare returns the prepared prompt and writes nothing", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "prep", title: "Prep" });
    const id = await chapterId(w, "prep", "001-first");
    const before = await w.db.prepare(`SELECT updated_at FROM works WHERE slug = 'prep'`).first();

    const res = await prepare(w, "prep", id, { paragraphIndex: 1 });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.match(body.prompt, /一张照片：自然光/);
    assert.match(body.prompt, /Hello world\. This is the first paragraph/);
    assert.equal(w.aiCalls.length, 0, "preparing a prompt paints nothing");
    const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM paragraph_illustrations`).first();
    assert.equal(Number(rows.n), 0);
    const after = await w.db.prepare(`SELECT updated_at FROM works WHERE slug = 'prep'`).first();
    assert.equal(after.updated_at, before.updated_at);
  } finally {
    await w.dispose();
  }
});

test("the prompt carries the whole paragraph, the lead-in context and the no-lettering rules", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "long", title: "Long Book", chapters: [{ slug: "001-a", title: "A", number: 1, body: BODY }] });
    const id = await chapterId(w, "long", "001-a");
    // Block 0 is the heading, 1 the first paragraph, 2 the second.
    assert.equal((await paint(w, "long", id, { paragraphIndex: 2 })).status, 200);
    const prompt = w.aiCalls[0].input.multipart.fields.prompt;
    assert.equal(w.aiCalls[0].model, AI_COVER_MODEL);
    assert.match(prompt, /Second paragraph here\./, "the tapped paragraph is the subject");
    assert.match(prompt, /前文：/);
    assert.match(prompt, /Hello world\. This is the first paragraph/, "the lead-in context is included");
    assert.match(prompt, /没有任何文字/, "the photo carries no lettering");
    assert.match(prompt, /不是要写进画面的文字/);
    assert.ok(!prompt.includes("封面"));
    assert.ok(!prompt.includes("书名"));
    assert.ok(prompt.length <= PARAGRAPH_PROMPT_CHARS);
  } finally {
    await w.dispose();
  }
});

test("a painted photo is stored under illustrations/ with its own mime and leaves updated_at alone", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "art", title: "Art" });
    const id = await chapterId(w, "art", "001-first");
    const before = await w.db.prepare(`SELECT updated_at FROM works WHERE slug = 'art'`).first();

    const res = await paint(w, "art", id, { paragraphIndex: 1, prompt: "a specific reviewed prompt" });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.equal(body.illustration.paragraphIndex, 1);
    assert.match(body.illustration.url, /^\/api\/media\/illustrations\/art\/001-first\/1-[0-9a-f]+\.jpg$/);
    assert.equal(body.illustration.prompt, "a specific reviewed prompt");
    assert.equal(w.aiCalls[0].input.multipart.fields.prompt, "a specific reviewed prompt",
      "the reviewed prompt is sent verbatim");

    const row = await w.db
      .prepare(`SELECT chapter_id, paragraph_index, r2_key, prompt FROM paragraph_illustrations WHERE chapter_id = ?`)
      .bind(id)
      .first();
    assert.equal(Number(row.chapter_id), id);
    assert.equal(Number(row.paragraph_index), 1);
    assert.equal(row.prompt, "a specific reviewed prompt");

    const object = await w.r2.get(row.r2_key);
    assert.ok(object, "the object exists in R2");
    assert.equal(object.httpMetadata.contentType, "image/jpeg");
    assert.deepEqual(new Uint8Array(await object.arrayBuffer()), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    assert.ok(!row.r2_key.includes("covers/"), "art never shadows the work cover");

    const after = await w.db.prepare(`SELECT updated_at FROM works WHERE slug = 'art'`).first();
    assert.equal(after.updated_at, before.updated_at, "art never reshuffles Recently updated");

    const media = await w.fetch(body.illustration.url);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get("Content-Type"), "image/jpeg");
  } finally {
    await w.dispose();
  }
});

test("the chapter payload carries the saved photos in reading order", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "read", title: "Read" });
    const id = await chapterId(w, "read", "001-first");
    assert.equal((await paint(w, "read", id, { paragraphIndex: 2 })).status, 200);
    assert.equal((await paint(w, "read", id, { paragraphIndex: 1 })).status, 200);

    const res = await w.fetch("/api/works/read/chapters/001-first");
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.deepEqual(body.illustrations.map((i) => i.paragraphIndex), [1, 2]);
    assert.ok(body.illustrations.every((i) => i.url.startsWith("/api/media/illustrations/")));
  } finally {
    await w.dispose();
  }
});

test("repainting a paragraph replaces the row and deletes the previous object", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "swap", title: "Swap" });
    const id = await chapterId(w, "swap", "001-first");

    const first = await json(await paint(w, "swap", id, { paragraphIndex: 1 }));
    const firstKey = (await w.db.prepare(`SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first()).r2_key;
    assert.ok(await w.r2.get(firstKey));

    const second = await json(await paint(w, "swap", id, { paragraphIndex: 1 }));
    const secondKey = (await w.db.prepare(`SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first()).r2_key;
    assert.notEqual(secondKey, firstKey, "a repaint lands under a fresh key");
    assert.notEqual(second.illustration.url, first.illustration.url, "so the browser cannot reuse cached bytes");
    assert.equal(await w.r2.get(firstKey), null, "the replaced object is removed");

    const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first();
    assert.equal(Number(rows.n), 1, "one row per paragraph slot");
  } finally {
    await w.dispose();
  }
});

test("remove deletes the row and the object; a second remove is 404", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "gone", title: "Gone" });
    const id = await chapterId(w, "gone", "001-first");
    await paint(w, "gone", id, { paragraphIndex: 1 });
    const key = (await w.db.prepare(`SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first()).r2_key;

    const res = await remove(w, "gone", id, 1);
    assert.equal(res.status, 200);
    assert.equal(await w.r2.get(key), null);
    const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first();
    assert.equal(Number(rows.n), 0);

    assert.equal((await remove(w, "gone", id, 1)).status, 404);
  } finally {
    await w.dispose();
  }
});

test("a model failure is 502, writes nothing, and never echoes the paragraph", async () => {
  const w = await createWorker({ ai: { error: "model is overloaded" } });
  try {
    await seedWork(w.db, {
      slug: "secret",
      title: "Secret Title",
      chapters: [{ slug: "001-a", title: "A", number: 1, body: "# H\n\na distinctive private phrase\n\nmore" }],
    });
    const id = await chapterId(w, "secret", "001-a");
    const res = await paint(w, "secret", id, { paragraphIndex: 1 });
    assert.equal(res.status, 502);
    const body = await json(res);
    assert.equal(body.error.code, "ai_failed");
    assert.equal(JSON.stringify(body).includes("private phrase"), false);
    const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM paragraph_illustrations`).first();
    assert.equal(Number(rows.n), 0);
  } finally {
    await w.dispose();
  }
});

/**
 * The binding throws `InferenceUpstreamError` whose message workerd builds as
 * `"<internalCode>: <description>"`. The description is upstream prose and for an
 * image model can quote the refused text back, so only the code is read: it picks
 * a message the reader can act on, and nothing upstream ever reaches the client.
 */
test("the model's own error code becomes an actionable answer, never echoed upstream", async () => {
  const upstream = "prompt about a distinctive private phrase";
  const cases = [
    { error: `3030: ${upstream}`, status: 422, code: "ai_flagged", says: /Content filter \(3030\) blocked/ },
    { error: `3036: ${upstream}`, status: 429, code: "ai_quota", says: /daily Workers AI allowance/ },
    { error: `3040: Capacity temporarily exceeded, please try again.`, status: 503, code: "ai_busy", says: /no spare capacity/ },
    { error: `3007: ${upstream}`, status: 504, code: "ai_timeout", says: /ran out of time/ },
    { error: `3006: ${upstream}`, status: 413, code: "ai_too_large", says: /too large/ },
    // An unmapped code and a plain failure keep the generic 502.
    { error: `9999: ${upstream}`, status: 502, code: "ai_failed", says: /failed/ },
    { error: upstream, status: 502, code: "ai_failed", says: /failed/ },
  ];
  for (const { error, status, code, says } of cases) {
    const w = await createWorker({ ai: { error } });
    try {
      await seedWork(w.db, {
        slug: "coded",
        title: "Coded",
        chapters: [{ slug: "001-a", title: "A", number: 1, body: "# H\n\na distinctive private phrase\n\nmore" }],
      });
      const id = await chapterId(w, "coded", "001-a");
      const res = await paint(w, "coded", id, { paragraphIndex: 1 });
      assert.equal(res.status, status, error);
      const body = await json(res);
      assert.equal(body.error.code, code, error);
      assert.match(body.error.message, says, error);
      assert.equal(JSON.stringify(body).includes("private phrase"), false, `leaked prompt: ${error}`);
      const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM paragraph_illustrations`).first();
      assert.equal(Number(rows.n), 0, error);
    } finally {
      await w.dispose();
    }
  }
});

/**
 * Code 3030 covers two different refusals — the wording that was sent and the
 * picture that was drawn — and they need different fixes, so the message says
 * which one it was and names what was being painted.
 */
test("a 3030 says whether the prompt or the output was refused, and what was being painted", async () => {
  const cases = [
    {
      error: "3030: Input prompt contains NSFW content.",
      says: [/the prompt sent for this paragraph/, /Rewrite the prompt to be less explicit/, /chapter text is untouched/],
      not: [/the picture painted/],
    },
    {
      error: "3030: AiError: Your output has been flagged. Please choose another prompt / input image combination (8aa63d05).",
      says: [/the finished picture of this paragraph/, /Try it once more/, /chapter text is untouched/],
      not: [/Rewrite the prompt to be less explicit/],
    },
    {
      // An unrecognised 3030 wording still names the subject and both causes.
      error: "3030: undefined code",
      says: [/the prompt or the picture/, /Rewrite the prompt, or try once more/],
      not: [],
    },
  ];
  for (const { error, says, not } of cases) {
    const w = await createWorker({ ai: { error } });
    try {
      await seedWork(w.db, { slug: "why", title: "Why" });
      const id = await chapterId(w, "why", "001-first");
      const res = await paint(w, "why", id, { paragraphIndex: 1 });
      assert.equal(res.status, 422, error);
      const body = await json(res);
      for (const re of says) assert.match(body.error.message, re, error);
      for (const re of not) assert.doesNotMatch(body.error.message, re, error);
    } finally {
      await w.dispose();
    }
  }
});

test("a flagged cover paint answers 422 and names the cover, not the paragraph", async () => {
  const w = await createWorker({ ai: { error: "3030: Your output has been flagged." } });
  try {
    await seedWork(w.db, { slug: "flag", title: "Flag" });
    const res = await jsonRequest(w.fetch, "/api/works/flag/ai/cover", { method: "POST", body: {} });
    assert.equal(res.status, 422);
    const body = await json(res);
    assert.equal(body.error.code, "ai_flagged");
    assert.match(body.error.message, /the finished picture of this cover/);
    assert.match(body.error.message, /The current cover is unchanged/);
    assert.doesNotMatch(body.error.message, /paragraph/);
    assert.equal((await w.db.prepare(`SELECT COUNT(*) AS n FROM work_covers`).first()).n, 0);
  } finally {
    await w.dispose();
  }
});

test("an answer that is not a usable image is 502 and nothing is stored", async () => {
  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38]).toString("base64");
  for (const ai of [{ response: { image: gif } }, { response: { image: "" } }, { response: "text" }]) {
    const w = await createWorker({ ai });
    try {
      await seedWork(w.db, { slug: "bad", title: "Bad" });
      const id = await chapterId(w, "bad", "001-first");
      const res = await paint(w, "bad", id, { paragraphIndex: 1 });
      assert.equal(res.status, 502, JSON.stringify(ai));
      assert.equal((await json(res)).error.code, "ai_failed", JSON.stringify(ai));
      const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM paragraph_illustrations`).first();
      assert.equal(Number(rows.n), 0);
    } finally {
      await w.dispose();
    }
  }
});

test("a PNG answer is stored with its own mime type", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  const w = await createWorker({ ai: { response: { image: png } } });
  try {
    await seedWork(w.db, { slug: "png", title: "PNG" });
    const id = await chapterId(w, "png", "001-first");
    const body = await json(await paint(w, "png", id, { paragraphIndex: 1 }));
    assert.match(body.illustration.url, /\.png$/);
    const key = (await w.db.prepare(`SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first()).r2_key;
    assert.equal((await w.r2.get(key)).httpMetadata.contentType, "image/png");
  } finally {
    await w.dispose();
  }
});

test("no R2 bucket is 503 before any neuron is spent", async () => {
  const w = await createWorker({ noR2: true, ...painted });
  try {
    await seedWork(w.db, { slug: "nor2", title: "No R2" });
    const id = await chapterId(w, "nor2", "001-first");
    const res = await paint(w, "nor2", id, { paragraphIndex: 1 });
    assert.equal(res.status, 503);
    assert.equal((await json(res)).error.code, "illustration_failed");
    assert.equal(w.aiCalls.length, 0, "the bucket is checked before the model");
  } finally {
    await w.dispose();
  }
});

test("an overlong prompt is refused before the model", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "cap", title: "Cap" });
    const id = await chapterId(w, "cap", "001-first");
    const res = await paint(w, "cap", id, { paragraphIndex: 1, prompt: "x".repeat(PARAGRAPH_PROMPT_CHARS + 1) });
    assert.equal(res.status, 400);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("deleting the chapter or the work removes its photos and their objects", async () => {
  // Chapter delete.
  {
    const w = await createWorker(painted);
    try {
      await seedWork(w.db, { slug: "del", title: "Del" });
      const id = await chapterId(w, "del", "001-first");
      await paint(w, "del", id, { paragraphIndex: 1 });
      const key = (await w.db.prepare(`SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first()).r2_key;

      const res = await jsonRequest(w.fetch, `/api/works/del/chapters/${id}`, { method: "DELETE" });
      assert.equal(res.status, 200);
      assert.equal(await w.r2.get(key), null, "the object is gone with the chapter");
    } finally {
      await w.dispose();
    }
  }
  // Work delete.
  {
    const w = await createWorker(painted);
    try {
      await seedWork(w.db, { slug: "delw", title: "DelW" });
      const id = await chapterId(w, "delw", "001-first");
      await paint(w, "delw", id, { paragraphIndex: 1 });
      const key = (await w.db.prepare(`SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first()).r2_key;

      const res = await jsonRequest(w.fetch, `/api/works/delw`, { method: "DELETE" });
      assert.equal(res.status, 200);
      assert.equal(await w.r2.get(key), null, "the object is gone with the work");
    } finally {
      await w.dispose();
    }
  }
});

test("prepare folds the reader's art options into the paragraph prompt", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "opts", title: "Opts" });
    const id = await chapterId(w, "opts", "001-first");
    const res = await prepare(w, "opts", id, {
      paragraphIndex: 1,
      style: "水彩", mood: "宁静", era: "古代",
      race: "东亚人", people: "无人", scene: "灯塔",
    });
    assert.equal(res.status, 200);
    const body = await json(res);
    for (const line of ["风格：水彩", "氛围：宁静", "时代：古代", "人物种族：东亚人", "画面人数：无人", "场景：灯塔"]) {
      assert.ok(body.prompt.includes(line), line);
    }
    assert.match(body.prompt, /这段：Hello world\./, "the paragraph stays the subject");
    assert.equal(w.aiCalls.length, 0, "preparing a prompt still paints nothing");
  } finally {
    await w.dispose();
  }
});

test("a paint folds the art options into the stored prompt", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "optpaint", title: "OptPaint" });
    const id = await chapterId(w, "optpaint", "001-first");
    const res = await paint(w, "optpaint", id, { paragraphIndex: 1, race: "东亚人", people: "2人" });
    assert.equal(res.status, 200);
    const sent = w.aiCalls[0].input.multipart.fields.prompt;
    assert.ok(sent.includes("人物种族：东亚人"));
    assert.ok(sent.includes("画面人数：2人"));
    const row = await w.db.prepare(`SELECT prompt FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).first();
    assert.equal(row.prompt, sent, "the built prompt is what the sheet shows on a reopen");
  } finally {
    await w.dispose();
  }
});

test("a non-string art option is refused before the model", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "badopt", title: "BadOpt" });
    const id = await chapterId(w, "badopt", "001-first");
    for (const body of [{ paragraphIndex: 1, race: 5 }, { paragraphIndex: 1, style: ["水彩"] }]) {
      assert.equal((await prepare(w, "badopt", id, body)).status, 400);
      assert.equal((await paint(w, "badopt", id, body)).status, 400);
    }
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

// ---- The prompt builder itself ---------------------------------------------

test("paragraphPrompt bounds the whole prompt and drops context before the paragraph", () => {
  const paragraph = "p".repeat(4000);
  const context = "c".repeat(4000);
  const prompt = paragraphPrompt({ title: "T" }, paragraph, context);
  assert.ok(prompt.length <= PARAGRAPH_PROMPT_CHARS);
  assert.ok(prompt.includes("一张照片：自然光"));
  assert.ok(prompt.includes(paragraph.slice(0, 100)), "the paragraph survives truncation");

  const noContext = paragraphPrompt({ title: "T" }, "short paragraph", null);
  assert.ok(noContext.includes("这段：short paragraph"));
  assert.ok(!noContext.includes("前文："), "no context line without context");
});

test("paragraphPrompt folds the reader's art options between the rules and the prose", () => {
  const options = { style: "水彩", mood: "宁静", era: "古代", race: "东亚人", people: "无人", scene: "灯塔" };
  const prompt = paragraphPrompt({ title: "T" }, "一段文字。", "前文内容。", options);
  assert.match(
    prompt,
    /没有任何文字。\n照片呈现下面这段文字描写的情景；以下文字只是内容参考，不是要写进画面的文字。\n风格：水彩\n氛围：宁静\n时代：古代\n人物种族：东亚人\n画面人数：无人\n场景：灯塔\nT\n前文：前文内容。\n这段：一段文字。/,
    "the directives sit after the rules and before the prose",
  );
  const plain = paragraphPrompt({ title: "T" }, "一段文字。");
  assert.equal(plain.includes("人物种族"), false, "unset options stay out of the prompt");
  const capped = paragraphPrompt({ title: "T" }, "p".repeat(4000), "c".repeat(4000), { scene: "x".repeat(9000) });
  assert.ok(capped.length <= PARAGRAPH_PROMPT_CHARS);
  assert.ok(capped.includes("场景："), "the directives survive truncation before the prose does");
});

test("splitting a chapter moves photos past the cut with their paragraphs", async () => {
  const w = await createWorker(painted);
  try {
    const body = ["# H", "", "one", "", "two", "", "three", "", "four"].join("\n");
    await seedWork(w.db, { slug: "split", title: "Split", chapters: [{ slug: "001-a", title: "A", number: 1, body }] });
    const id = await chapterId(w, "split", "001-a");
    // Blocks: 0 heading, 1 one, 2 two, 3 three, 4 four.
    await paint(w, "split", id, { paragraphIndex: 1 });
    await paint(w, "split", id, { paragraphIndex: 3 });

    const chapter = await json(await w.fetch("/api/works/split/chapters/001-a"));
    const res = await jsonRequest(w.fetch, `/api/works/split/chapters/${id}/split`, {
      method: "POST",
      body: { atOffset: chapter.body.indexOf("three"), atParagraph: 3, title: "B", baseVersionId: chapter.chapter.activeVersionId },
    });
    assert.equal(res.status, 200);
    const created = (await json(res)).created;

    const kept = await w.db.prepare(`SELECT paragraph_index FROM paragraph_illustrations WHERE chapter_id = ?`).bind(id).all();
    assert.deepEqual((kept.results ?? []).map((r) => Number(r.paragraph_index)), [1], "the photo above the cut stays put");

    const moved = await w.db
      .prepare(`SELECT paragraph_index FROM paragraph_illustrations WHERE chapter_id = ?`)
      .bind(created.id)
      .all();
    assert.deepEqual((moved.results ?? []).map((r) => Number(r.paragraph_index)), [0], "the photo past the cut follows its paragraph");
  } finally {
    await w.dispose();
  }
});
