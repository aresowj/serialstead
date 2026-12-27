/**
 * The opt-in AI assist: `POST /api/works/:slug/ai/suggest`.
 *
 * Two properties matter most and are asserted everywhere: the route is
 * write-gated but *read-only* (a draft can never reach the library without an
 * explicit apply), and a model's nonsense is a clean 502 rather than a crash or
 * an echo of private text.
 *
 * The model is stubbed through `createWorker({ai})` — harness.mjs explains why
 * the stub cannot be an ordinary binding. Live Workers AI availability and
 * answer quality are out of reach here; only the contract around the call is.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedWork, bundleModule } from "./harness.mjs";

const { AI_MODEL } = await bundleModule("src/worker/ai.ts");

const json = (res) => res.json();

const suggest = (w, slug, init = {}) =>
  jsonRequest(w.fetch, `/api/works/${slug}/ai/suggest`, { method: "POST", ...init });

/** One round-trip as the stub saw it: system prompt, user prompt, nothing else. */
function prompt(w, index = 0) {
  const call = w.aiCalls[index];
  assert.ok(call, `expected a model call at index ${index}, saw ${w.aiCalls.length}`);
  assert.equal(call.model, AI_MODEL);
  assert.equal(call.input.max_tokens, 1024);
  assert.deepEqual(
    call.input.messages.map((message) => message.role),
    ["system", "user"],
  );
  return { system: call.input.messages[0].content, user: call.input.messages[1].content };
}

/** `opts.ai` for a model that answers `value` as plain text. */
const answer = (value) => ({ ai: { response: JSON.stringify(value) } });
const fenced = (value) => ({ ai: { response: "```json\n" + JSON.stringify(value) + "\n```" } });

async function snapshot(w, slug) {
  const work = await w.db
    .prepare(`SELECT summary, updated_at, word_count_total, title FROM works WHERE slug = ?`)
    .bind(slug)
    .first();
  const tags = await w.db
    .prepare(
      `SELECT t.name, wt.from_cli, wt.from_web FROM work_tags wt JOIN tags t ON t.id = wt.tag_id
        JOIN works w ON w.id = wt.work_id WHERE w.slug = ? ORDER BY t.name`,
    )
    .bind(slug)
    .all();
  return { work, tags: tags.results ?? [] };
}

test("a suggestion needs the same write gate as the other work routes", async () => {
  const w = await createWorker({ devBypass: false, ai: { response: { summary: "x", tags: [] } } });
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    const res = await suggest(w, "gated");
    assert.equal(res.status, 401);
    assert.equal((await json(res)).error.code, "unauthorized");
    assert.equal(w.aiCalls.length, 0, "an unauthenticated call must not spend a model run");
  } finally {
    await w.dispose();
  }
});

test("a cross-origin suggestion is refused before anything is read", async () => {
  const w = await createWorker({ ai: { response: { summary: "x", tags: [] } } });
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    const res = await suggest(w, "gated", { headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("an unknown or archived work is 404, a textless work is 409", async () => {
  const w = await createWorker({ ai: { response: { summary: "x", tags: ["y"] } } });
  try {
    const missing = await suggest(w, "nope");
    assert.equal(missing.status, 404);
    assert.equal((await json(missing)).error.code, "not_found");

    await seedWork(w.db, { slug: "empty", title: "Empty", chapters: [] });
    const barren = await suggest(w, "empty");
    assert.equal(barren.status, 409);
    assert.equal((await json(barren)).error.code, "no_text");

    await seedWork(w.db, { slug: "arched", title: "Arched" });
    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE slug = 'arched'`).bind(new Date().toISOString()).run();
    assert.equal((await suggest(w, "arched")).status, 404);

    assert.equal(w.aiCalls.length, 0, "no model call for a work that cannot be summarized");
  } finally {
    await w.dispose();
  }
});

test("a plain answer returns only {summary, tags} and writes nothing", async () => {
  const w = await createWorker(answer({ summary: "  A draft with edge space.  ", tags: ["cultivation", "urban"] }));
  try {
    const seeded = await seedWork(w.db, {
      slug: "keep",
      title: "Keep Me",
      summary: "The old summary.",
      tags: ["from-cli"],
      chapters: [{ slug: "001-one", title: "One", body: "One chapter of text." }],
    });
    await w.db
      .prepare(`UPDATE work_tags SET from_cli = 1, from_web = 0 WHERE work_id = ?`)
      .bind(seeded.workId)
      .run();
    const before = await snapshot(w, "keep");

    const res = await suggest(w, "keep");
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { summary: "A draft with edge space.", tags: ["cultivation", "urban"] });
    assert.deepEqual(await snapshot(w, "keep"), before, "the endpoint must not touch the database");
  } finally {
    await w.dispose();
  }
});

test("suggested tags are folded to the shape the tag API accepts", async () => {
  // Suggestions reach the same canonical shape as every other tag entry:
  // one token per tag, case and edge punctuation gone, traditional Han folded
  // to simplified, duplicates dropped, non-strings ignored, and an over-long
  // entry discarded.
  const w = await createWorker(
    answer({
      summary: "Folded.",
      tags: ["Sci-Fi Classics!", "Fantasy", " fantasy ", "#Urban", "歷史 傳說", "a".repeat(80), "", null, 42],
    }),
  );
  try {
    await seedWork(w.db, { slug: "fold", title: "Fold" });
    assert.deepEqual((await json(await suggest(w, "fold"))).tags, [
      "sci-fi",
      "classics",
      "fantasy",
      "urban",
      "历史",
      "传说",
      "42",
    ]);
  } finally {
    await w.dispose();
  }
});

test("tag suggestions are capped at eight", async () => {
  const tags = Array.from({ length: 14 }, (_unused, index) => `tag${index}`);
  const w = await createWorker(answer({ summary: "Capped.", tags }));
  try {
    await seedWork(w.db, { slug: "cap", title: "Cap" });
    const body = await json(await suggest(w, "cap"));
    assert.deepEqual(body.tags, tags.slice(0, 8).map((tag) => tag.toLowerCase()));
  } finally {
    await w.dispose();
  }
});

test("a fenced answer parses, and prose around the object is tolerated", async () => {
  const w = await createWorker(fenced({ summary: "Fenced.", tags: ["noir"] }));
  try {
    await seedWork(w.db, { slug: "fence", title: "Fence" });
    assert.deepEqual(await json(await suggest(w, "fence")), { summary: "Fenced.", tags: ["noir"] });
  } finally {
    await w.dispose();
  }

  const chatty = await createWorker({
    ai: { response: 'Sure! Here is the JSON you asked for:\n{"summary": "Chatty.", "tags": ["noir"]}\nHope that helps.' },
  });
  try {
    await seedWork(chatty.db, { slug: "chatty", title: "Chatty" });
    assert.deepEqual(await json(await suggest(chatty, "chatty")), { summary: "Chatty.", tags: ["noir"] });
  } finally {
    await chatty.dispose();
  }
});

test("a summary is sliced to the works cap", async () => {
  const w = await createWorker(answer({ summary: "x".repeat(9000), tags: ["long"] }));
  try {
    await seedWork(w.db, { slug: "long", title: "Long" });
    const body = await json(await suggest(w, "long"));
    assert.equal(body.summary.length, 4000);
    // 4000 is the value `PATCH /api/works/:slug` still accepts, so an Apply of
    // an untouched draft cannot fail.
    const patched = await jsonRequest(w.fetch, "/api/works/long", { method: "PATCH", body: { summary: body.summary } });
    assert.equal(patched.ok, true);
  } finally {
    await w.dispose();
  }
});

test("a non-answer is 502 ai_failed", async () => {
  for (const garbage of ["I cannot summarize this.", "{not json", '{"summary": "   "}', '{"summary": 7}', '{"tags": ["a"]}']) {
    const w = await createWorker({ ai: { response: garbage } });
    try {
      await seedWork(w.db, { slug: "bad", title: "Bad" });
      const res = await suggest(w, "bad");
      assert.equal(res.status, 502, garbage);
      assert.equal((await json(res)).error.code, "ai_failed", garbage);
    } finally {
      await w.dispose();
    }
  }
});

test("a model or binding failure is 502, and never echoes the sampled text", async () => {
  const w = await createWorker({ ai: { error: "model is overloaded" } });
  try {
    await seedWork(w.db, {
      slug: "secret",
      title: "Secret Text",
      chapters: [{ slug: "001-one", title: "One", body: "a distinctive private phrase" }],
    });
    const res = await suggest(w, "secret");
    assert.equal(res.status, 502);
    const body = await json(res);
    assert.equal(body.error.code, "ai_failed");
    assert.equal(JSON.stringify(body).includes("private phrase"), false, "the sampled text is never echoed");
  } finally {
    await w.dispose();
  }

  // No AI binding at all: the route degrades instead of throwing a 500.
  const unbound = await createWorker();
  try {
    await seedWork(unbound.db, { slug: "unbound", title: "Unbound" });
    const res = await suggest(unbound, "unbound");
    assert.equal(res.status, 502);
    assert.equal((await json(res)).error.code, "ai_failed");
  } finally {
    await unbound.dispose();
  }
});

test("the prompt samples first, middle and latest, caps each part, and stays bounded", async () => {
  const w = await createWorker(answer({ summary: "Sampled.", tags: [] }));
  try {
    const chapter = (n, body) => ({ slug: `00${n}-c`, title: `Chapter ${n}`, number: n, body });
    await seedWork(w.db, {
      slug: "sample",
      title: "Sample",
      author: "Writer",
      kind: "novel",
      chapters: [
        chapter(1, "OPENING " + "a".repeat(9000)),
        chapter(2, "SECOND"),
        chapter(3, "MIDDLE " + "m".repeat(9000)),
        chapter(4, "FOURTH"),
        chapter(5, "LATEST " + "z".repeat(9000)),
      ],
    });

    assert.equal((await suggest(w, "sample")).status, 200);
    const { system, user } = prompt(w);
    assert.match(system, /ONLY a JSON object/);
    assert.match(user, /Title: Sample/);
    assert.match(user, /Author: Writer/);
    assert.match(user, /OPENING/);
    assert.match(user, /MIDDLE/);
    assert.match(user, /LATEST/);
    assert.equal(user.includes("SECOND"), false, "only three chapters are sampled");
    assert.equal(user.includes("FOURTH"), false);
    // Each sample is cut at 4000 characters, and the third one is cut again so
    // the whole message never exceeds the 12000 character input cap.
    assert.equal(user.includes("a".repeat(4001)), false, "a single sample is capped");
    assert.equal(/z{3900}/.test(user), false, "the total input is capped");
    assert.match(user, /z{3000}/);
    assert.ok(user.length <= 12000, `prompt was ${user.length} characters`);
  } finally {
    await w.dispose();
  }
});

test("the prompt asks for Simplified Chinese whatever the work's language", async () => {
  const w = await createWorker(answer({ summary: "都市修仙草稿。", tags: ["修仙", "都市"] }));
  try {
    await seedWork(w.db, {
      slug: "trad",
      title: "Traditional Source",
      chapters: [{ slug: "001-one", title: "One", body: "這是一段繁體中文的章節文本。" }],
    });
    const res = await suggest(w, "trad");
    assert.equal(res.status, 200);
    // Han tokens survive the fold untouched: the Simplified-Chinese rule is the
    // prompt's, not a code-level conversion (none exists at this head).
    assert.deepEqual(await json(res), { summary: "都市修仙草稿。", tags: ["修仙", "都市"] });
    const { system } = prompt(w);
    assert.match(system, /summary and every tag in Simplified Chinese/);
    assert.match(system, /Never use Traditional Chinese/);
    assert.equal(/dominant language/.test(system), false, "the draft no longer follows the work's language");
  } finally {
    await w.dispose();
  }
});

test("an R2-backed chapter body is resolved before sampling", async () => {
  const w = await createWorker(answer({ summary: "From R2.", tags: [] }));
  try {
    const seeded = await seedWork(w.db, {
      slug: "r2book",
      title: "R2 Book",
      chapters: [
        { slug: "001-inline", title: "Inline", body: "INLINE MARKER" },
        { slug: "002-spill", title: "Spilled", body: "R2 MARKER TEXT" },
      ],
    });
    const version = await w.db
      .prepare(`SELECT id FROM chapter_versions WHERE chapter_id = ? AND version_num = 1`)
      .bind(seeded.chapters[1].id)
      .first();
    await w.db
      .prepare(`UPDATE chapter_versions SET storage_mode = 'r2', body_text = NULL, r2_key = ? WHERE id = ?`)
      .bind("chapters/r2book/002-spill.md", version.id)
      .run();
    await w.r2.put("chapters/r2book/002-spill.md", "R2 MARKER TEXT");

    assert.equal((await suggest(w, "r2book")).status, 200);
    const { user } = prompt(w);
    assert.match(user, /INLINE MARKER/);
    assert.match(user, /R2 MARKER TEXT/, "the spilled body came from the bucket");

    // A missing object degrades to the samples that can be read.
    await w.r2.delete("chapters/r2book/002-spill.md");
    const res = await suggest(w, "r2book");
    assert.equal(res.status, 200);
    assert.equal(prompt(w, 1).user.includes("R2 MARKER TEXT"), false);
    assert.match(prompt(w, 1).user, /INLINE MARKER/);
  } finally {
    await w.dispose();
  }
});
