/**
 * The opt-in AI cover: `POST /api/works/:slug/ai/cover`, its review step
 * `POST /api/works/:slug/ai/cover/prepare`, and the candidate list/save pair
 * (`GET /api/works/:slug/ai/covers`,
 * `POST /api/works/:slug/ai/covers/:id/save`).
 *
 * Same contract as the AI assist — write-gated, fixed error messages that
 * never echo the title/summary — plus the storage rules of the procedural
 * cover route: the object lands under `covers/`, `updated_at` stays put, and
 * nothing is written until the model's answer validates as a JPEG. A paint is
 * only a candidate, though: `works.cover_r2_key` changes on an explicit Save,
 * which is what makes "try another prompt" safe.
 *
 * The model is stubbed through `createWorker({ai})`; the stub answers
 * `{image: <base64>}` exactly as flux-2-klein does, and parses the multipart
 * request back into fields so the prompt is assertable. Live model
 * availability and paint quality are out of reach here; only the contract
 * around the call is.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedWork, bundleModule } from "./harness.mjs";

const {
  AI_MODEL, AI_COVER_MODEL, COVER_PROMPT_CHARS, coverPrompt, paragraphPrompt, artOptionLines,
} = await bundleModule("src/worker/ai.ts");

const json = (res) => res.json();

const paint = (w, slug, init = {}) =>
  jsonRequest(w.fetch, `/api/works/${slug}/ai/cover`, { method: "POST", ...init });

const prepare = (w, slug, body) =>
  jsonRequest(w.fetch, `/api/works/${slug}/ai/cover/prepare`, { method: "POST", ...(body !== undefined ? { body } : {}) });

const saveCandidate = (w, slug, id) =>
  jsonRequest(w.fetch, `/api/works/${slug}/ai/covers/${id}/save`, { method: "POST" });

const listCandidates = (w, slug) =>
  jsonRequest(w.fetch, `/api/works/${slug}/ai/covers`);

async function candidates(w, slug) {
  const { results } = await w.db
    .prepare(
      `SELECT wc.id, wc.r2_key, wc.created_at FROM work_covers wc
         JOIN works w ON w.id = wc.work_id
        WHERE w.slug = ? ORDER BY wc.id DESC`,
    )
    .bind(slug)
    .all();
  return results ?? [];
}

/** The shortest byte string that passes the JPEG magic check: FF D8 FF E0 00 10. */
const JPEG_BASE64 = "/9j/4AAQ";
const painted = { ai: { response: { image: JPEG_BASE64 } } };

async function coverRow(w, slug) {
  return w.db
    .prepare(`SELECT cover_r2_key, updated_at FROM works WHERE slug = ?`)
    .bind(slug)
    .first();
}

test("an AI cover needs the same write gate as the other work routes", async () => {
  const w = await createWorker({ devBypass: false, ...painted });
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    const res = await paint(w, "gated");
    assert.equal(res.status, 401);
    assert.equal((await json(res)).error.code, "unauthorized");
    assert.equal(w.aiCalls.length, 0, "an unauthenticated call must not spend a model run");
  } finally {
    await w.dispose();
  }
});

test("a cross-origin AI cover is refused before anything is read", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    const res = await paint(w, "gated", { headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("an unknown or archived work is 404 without a model call", async () => {
  const w = await createWorker(painted);
  try {
    assert.equal((await paint(w, "nope")).status, 404);
    await seedWork(w.db, { slug: "arched", title: "Arched" });
    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE slug = 'arched'`).bind(new Date().toISOString()).run();
    assert.equal((await paint(w, "arched")).status, 404);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("no R2 bucket is 503 before any neuron is spent; no AI binding is 502", async () => {
  const unbound = await createWorker({ noR2: true, ...painted });
  try {
    await seedWork(unbound.db, { slug: "nor2", title: "No R2" });
    const res = await paint(unbound, "nor2");
    assert.equal(res.status, 503);
    assert.equal((await json(res)).error.code, "cover_failed");
    assert.equal(unbound.aiCalls.length, 0, "the bucket is checked before the model");
  } finally {
    await unbound.dispose();
  }

  const noAi = await createWorker();
  try {
    await seedWork(noAi.db, { slug: "noai", title: "No AI" });
    const res = await paint(noAi, "noai");
    assert.equal(res.status, 502);
    assert.equal((await json(res)).error.code, "ai_failed");
  } finally {
    await noAi.dispose();
  }
});

test("a paint is only a candidate: the saved cover and updated_at stay put", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, {
      slug: "painted",
      title: "Painted <Night>",
      author: "Writer & Co",
      kind: "novel",
      summary: "A courier crosses a drowned city.",
    });
    const before = await coverRow(w, "painted");

    const res = await paint(w, "painted");
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.equal(body.slug, "painted");
    assert.match(body.candidate.coverUrl, /^\/api\/media\/covers\/painted\/ai-[0-9a-f]{32}\.svg$/);
    assert.match(body.candidate.version, /^[0-9a-f]{32}$/, "a cache-busting version rides along");

    const after = await coverRow(w, "painted");
    assert.equal(after.cover_r2_key, null, "painting alone never replaces the cover");
    assert.equal(after.updated_at, before.updated_at, "art never reshuffles Recently updated");

    const rows = await candidates(w, "painted");
    assert.equal(rows.length, 1, "the candidate is recorded for Save");
    assert.equal(rows[0].r2_key, `covers/painted/ai-${body.candidate.version}.svg`);

    const object = await w.r2.get(rows[0].r2_key);
    assert.ok(object, "the candidate object exists");
    assert.equal(object.httpMetadata.contentType, "image/svg+xml");
    const svg = await object.text();
    assert.ok(svg.includes(`href="data:image/jpeg;base64,${JPEG_BASE64}"`), "the model's JPEG is embedded");
    assert.ok(!svg.includes("<text"), "the cover carries no lettering — the shelf shows the title beside the art");
    assert.ok(!svg.includes("Writer"), "no author line is drawn over the art either");
    assert.ok(svg.includes("<title>Painted &lt;Night&gt;</title>"), "the invisible accessibility label keeps the title, XML-escaped");
    assert.ok(svg.includes('preserveAspectRatio="xMidYMid slice"'), "the square art is cropped to the cover");

    const media = await w.fetch(body.candidate.coverUrl);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get("Content-Type"), "image/svg+xml");
    assert.match(media.headers.get("Content-Security-Policy"), /img-src data:/, "the embedded JPEG must be allowed inside the sandbox");

    assert.equal(w.aiCalls.length, 1);
    const call = w.aiCalls[0];
    assert.equal(call.model, AI_COVER_MODEL);
    const fields = call.input.multipart.fields;
    assert.equal(fields.width, "768");
    assert.equal(fields.height, "768");
    assert.equal(fields.steps, undefined, "klein's 4 steps are fixed; the request carries no steps field");
    assert.match(fields.prompt, /^Painted <Night>\nA courier crosses a drowned city\./, "the premise leads the prompt");
    assert.match(fields.prompt, /一张照片/, "the art is photographic");
    assert.doesNotMatch(fields.prompt, /单一/, "a crowd, an empty landscape and a full scene are all covers");
    assert.match(fields.prompt, /无文字/, "the cover carries no lettering at all");
    assert.doesNotMatch(fields.prompt, /book[- ]?cover|封面|书封/i, "naming a cover invites flux to typeset a title");
    assert.doesNotMatch(fields.prompt, /书名|作者|作品|《|》|Writer/, "no book framing and no author — the title is bare context");
    assert.doesNotMatch(fields.prompt, /以下文字只是内容参考/, "the long meta-instruction boilerplate is gone");
    assert.ok(fields.prompt.length <= 2048);
  } finally {
    await w.dispose();
  }
});

test("Save promotes the selected candidate, removes the row and the previous generated cover", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "promote", title: "Promote" });
    const rolled = await jsonRequest(w.fetch, "/api/works/promote/cover", { method: "POST", body: { seed: "first" } });
    assert.equal(rolled.status, 200);
    assert.ok(await w.r2.get("covers/promote.svg"), "procedural art starts as the saved cover");

    const trimmed = await json(await paint(w, "promote"));
    const saved = await saveCandidate(w, "promote", trimmed.candidate.id);
    assert.equal(saved.status, 200);
    const body = await json(saved);
    assert.equal(body.coverUrl, trimmed.candidate.coverUrl);
    assert.equal((await coverRow(w, "promote")).cover_r2_key, `covers/promote/ai-${trimmed.candidate.version}.svg`);
    assert.equal(await w.r2.get("covers/promote.svg"), null, "the replaced generated cover is deleted");
    assert.equal((await candidates(w, "promote")).length, 0, "a saved candidate is no longer pending");
    assert.ok(await w.r2.get(trimmed.candidate.coverUrl.replace("/api/media/", "")));
  } finally {
    await w.dispose();
  }
});

test("candidates are capped at ten, and the eleventh paint deletes the oldest object", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "many", title: "Many" });
    const versions = [];
    for (let index = 0; index < 12; index += 1) {
      const res = await paint(w, "many");
      assert.equal(res.status, 200);
      versions.push((await json(res)).candidate.version);
    }
    assert.equal(await w.r2.get(`covers/many/ai-${versions[0]}.svg`), null, "the oldest object is deleted");
    assert.equal(await w.r2.get(`covers/many/ai-${versions[1]}.svg`), null, "the second oldest goes too");
    const rows = await candidates(w, "many");
    assert.equal(rows.length, 10, "a work keeps at most ten candidates");
    const keys = new Set(rows.map((row) => row.r2_key));
    const listed = await json(await listCandidates(w, "many"));
    assert.equal(listed.candidates.length, 10);
    assert.deepEqual(listed.candidates.map((cover) => cover.id), rows.map((row) => Number(row.id)), "newest first");
    for (const candidate of listed.candidates) {
      const key = `covers/many/ai-${candidate.version}.svg`;
      assert.ok(keys.has(key));
      assert.ok(await w.r2.get(key), "listed candidates still exist in R2");
    }
  } finally {
    await w.dispose();
  }
});

test("Save rejects a candidate that belongs to another work or was already saved", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "one", title: "One" });
    await seedWork(w.db, { slug: "two", title: "Two" });
    const paintedOne = await json(await paint(w, "one"));
    const wrongWork = await saveCandidate(w, "two", paintedOne.candidate.id);
    assert.equal(wrongWork.status, 404);
    assert.equal((await json(wrongWork)).error.code, "cover_failed");

    assert.equal((await saveCandidate(w, "one", paintedOne.candidate.id)).status, 200);
    const again = await saveCandidate(w, "one", paintedOne.candidate.id);
    assert.equal(again.status, 404, "a promoted candidate cannot be saved twice");
  } finally {
    await w.dispose();
  }
});

test("the candidate list needs the write gate and answers 404 for a missing work", async () => {
  const w = await createWorker({ devBypass: false, ...painted });
  try {
    await seedWork(w.db, { slug: "gated", title: "Gated" });
    assert.equal((await listCandidates(w, "gated")).status, 401);
    assert.equal((await saveCandidate(w, "gated", 1)).status, 401);
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
  const open = await createWorker(painted);
  try {
    await seedWork(open.db, { slug: "present", title: "Present" });
    assert.equal((await listCandidates(open, "nope")).status, 404);
    const listed = await json(await listCandidates(open, "present"));
    assert.deepEqual(listed.candidates, []);
    assert.equal(listed.savedCoverUrl, null);
  } finally {
    await open.dispose();
  }
});

test("deleting a work removes its unsaved candidates and their objects", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "doomed", title: "Doomed" });
    const first = await json(await paint(w, "doomed"));
    const second = await json(await paint(w, "doomed"));
    const keys = [first.candidate, second.candidate].map((candidate) => `covers/doomed/ai-${candidate.version}.svg`);
    for (const key of keys) assert.ok(await w.r2.get(key));

    assert.equal((await w.fetch("/api/works/doomed", { method: "DELETE" })).status, 200);
    for (const key of keys) {
      assert.equal(await w.r2.get(key), null, "the candidate object goes with the work");
    }
    const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM work_covers`).first();
    assert.equal(Number(rows.n), 0);
  } finally {
    await w.dispose();
  }
});

test("the prompt is bounded and works without a summary", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "long", title: "Long", summary: "s".repeat(9000) });
    assert.equal((await paint(w, "long")).status, 200);
    assert.ok(w.aiCalls[0].input.multipart.fields.prompt.length <= 2048);

    await seedWork(w.db, { slug: "bare", title: "Bare", summary: null });
    assert.equal((await paint(w, "bare")).status, 200);
    assert.match(w.aiCalls[1].input.multipart.fields.prompt, /Bare/);
  } finally {
    await w.dispose();
  }

  // The prompt builder itself: the summary is capped.
  const prompt = coverPrompt({ title: "T", summary: "x".repeat(9000) });
  assert.ok(prompt.length <= 2048);
});

test("a Chinese title and summary reach the prompt verbatim — klein's encoder is multilingual", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "han", title: "夜航西飞", summary: "一名信使穿过被海水淹没的城市。" });
    assert.equal((await paint(w, "han")).status, 200);
    const prompt = w.aiCalls[0].input.multipart.fields.prompt;
    assert.match(prompt, /^夜航西飞\n一名信使穿过被海水淹没的城市。/);
    assert.match(prompt, /无文字/, "the rules survive alongside the non-Latin premise");
  } finally {
    await w.dispose();
  }
});

test("a PNG answer is stored with its own mime type", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  const w = await createWorker({ ai: { response: { image: png } } });
  try {
    await seedWork(w.db, { slug: "png", title: "PNG" });
    const body = await json(await paint(w, "png"));
    const svg = await (await w.r2.get(`covers/png/ai-${body.candidate.version}.svg`)).text();
    assert.ok(svg.includes(`href="data:image/png;base64,${png}"`), "the wrapper declares the format the model answered");
  } finally {
    await w.dispose();
  }
});

test("a model failure is 502, writes nothing, and never echoes the work's text", async () => {
  const w = await createWorker({ ai: { error: "model is overloaded" } });
  try {
    await seedWork(w.db, { slug: "secret", title: "Secret Title", summary: "a distinctive private phrase" });
    const res = await paint(w, "secret");
    assert.equal(res.status, 502);
    const body = await json(res);
    assert.equal(body.error.code, "ai_failed");
    assert.equal(JSON.stringify(body).includes("private phrase"), false);
    assert.equal(JSON.stringify(body).includes("Secret Title"), false);
    assert.equal((await coverRow(w, "secret")).cover_r2_key, null);
    assert.equal((await candidates(w, "secret")).length, 0);
    assert.equal(await w.r2.get("covers/secret.svg"), null);
  } finally {
    await w.dispose();
  }
});

test("an answer that is not a usable image is 502 and nothing is stored", async () => {
  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38]).toString("base64");
  const garbage = [
    { response: {} },
    { response: { image: "" } },
    { response: { image: "!!!not base64!!!" } },
    { response: { image: gif } },
    { response: { image: 42 } },
    { response: "plain text" },
  ];
  for (const ai of garbage) {
    const w = await createWorker({ ai });
    try {
      await seedWork(w.db, { slug: "bad", title: "Bad" });
      const res = await paint(w, "bad");
      assert.equal(res.status, 502, JSON.stringify(ai));
      assert.equal((await json(res)).error.code, "ai_failed", JSON.stringify(ai));
      assert.equal((await coverRow(w, "bad")).cover_r2_key, null);
      assert.equal((await candidates(w, "bad")).length, 0);
      assert.equal(await w.r2.get("covers/bad.svg"), null);
    } finally {
      await w.dispose();
    }
  }
});

test("procedural and AI art swap only when the AI candidate is saved", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "swap", title: "Swap" });

    const rolled = await jsonRequest(w.fetch, "/api/works/swap/cover", { method: "POST", body: { seed: "fixed-seed" } });
    assert.equal(rolled.status, 200);
    assert.ok(!(await (await w.r2.get("covers/swap.svg")).text()).includes("data:image/jpeg"));

    const body = await json(await paint(w, "swap"));
    assert.ok(
      !(await (await w.r2.get("covers/swap.svg")).text()).includes("data:image/jpeg"),
      "painting leaves the saved procedural cover untouched",
    );
    assert.equal((await coverRow(w, "swap")).cover_r2_key, "covers/swap.svg");

    assert.equal((await saveCandidate(w, "swap", body.candidate.id)).status, 200);
    assert.equal((await coverRow(w, "swap")).cover_r2_key, `covers/swap/ai-${body.candidate.version}.svg`);
    assert.equal(await w.r2.get("covers/swap.svg"), null, "promotion deletes the displaced generated cover");

    const back = await jsonRequest(w.fetch, "/api/works/swap/cover", { method: "POST", body: { seed: "fixed-seed" } });
    assert.equal(back.status, 200);
    assert.ok(!(await (await w.r2.get("covers/swap.svg")).text()).includes("data:image/jpeg"));
    assert.equal(await w.r2.get(`covers/swap/ai-${body.candidate.version}.svg`), null, "a new roll deletes the old generated cover");
  } finally {
    await w.dispose();
  }
});

test("a user-supplied cover object survives painting and saving a candidate", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "mine", title: "Mine" });
    await w.r2.put("media/mine.jpg", "the user's own bytes");
    await w.db.prepare(`UPDATE works SET cover_r2_key = ? WHERE slug = 'mine'`).bind("media/mine.jpg").run();

    const body = await json(await paint(w, "mine"));
    assert.equal((await coverRow(w, "mine")).cover_r2_key, "media/mine.jpg", "painting never touches it");
    assert.equal((await saveCandidate(w, "mine", body.candidate.id)).status, 200);
    assert.equal((await coverRow(w, "mine")).cover_r2_key, `covers/mine/ai-${body.candidate.version}.svg`);
    assert.equal(await (await w.r2.get("media/mine.jpg")).text(), "the user's own bytes", "a real cover file is never deleted");
  } finally {
    await w.dispose();
  }
});

test("prepare auto-drafts and saves a missing summary, folding the options into the prompt", async () => {
  const draft = { summary: "雨夜的城市，一位迟到的侦探。", tags: ["noir"] };
  const w = await createWorker({ ai: { response: JSON.stringify(draft) } });
  try {
    await seedWork(w.db, { slug: "prep", title: "Prepared" });
    const res = await prepare(w, "prep", {
      style: "电影感", mood: "忧郁", era: "近未来",
      race: "东亚人", people: "2人", scene: "雨夜的街道",
    });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.summarized, true, "the draft happened without a consent question");
    assert.equal(body.summary, draft.summary);
    assert.equal(body.warning, null);
    assert.match(body.prompt, /风格：电影感/);
    assert.match(body.prompt, /氛围：忧郁/);
    assert.match(body.prompt, /时代：近未来/);
    assert.match(body.prompt, /人物种族：东亚人/);
    assert.match(body.prompt, /画面人数：2人/);
    assert.match(body.prompt, /场景：雨夜的街道/);
    assert.match(body.prompt, /雨夜的城市，一位迟到的侦探。/);
    assert.equal(w.aiCalls.length, 1, "only the text model ran — prepare paints nothing");
    assert.equal(w.aiCalls[0].model, AI_MODEL);
    const stored = await w.db.prepare(`SELECT summary FROM works WHERE slug = 'prep'`).first();
    assert.equal(stored.summary, draft.summary, "the draft is saved through the ordinary update path");
  } finally {
    await w.dispose();
  }
});

test("prepare with a stored summary spends nothing and paints nothing", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "has", title: "Has", summary: "已有的简介。" });
    const res = await prepare(w, "has", {});
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.summarized, false);
    assert.equal(body.summary, "已有的简介。");
    assert.match(body.prompt, /已有的简介。/);
    assert.equal(w.aiCalls.length, 0);
    assert.equal((await coverRow(w, "has")).cover_r2_key, null);
  } finally {
    await w.dispose();
  }
});

test("prepare degrades to a title-only prompt with a warning when there is no text", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "notext", title: "No Text", chapters: [] });
    const res = await prepare(w, "notext");
    assert.equal(res.status, 200, "a failed draft must not block the paint");
    const body = await json(res);
    assert.equal(body.summarized, false);
    assert.equal(body.summary, null);
    assert.ok(body.warning, "the reader is told why the summary is missing");
    assert.match(body.prompt, /No Text/);
    assert.equal(body.prompt.includes("简介"), false);
  } finally {
    await w.dispose();
  }
});

test("prepare with redraft re-summarizes a stored summary and saves it", async () => {
  const draft = { summary: "新的简介。", tags: [] };
  const w = await createWorker({ ai: { response: JSON.stringify(draft) } });
  try {
    await seedWork(w.db, { slug: "redraft", title: "Redraft", summary: "旧的简介。" });
    const res = await prepare(w, "redraft", { redraft: true });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.summarized, true);
    assert.equal(body.summary, "新的简介。");
    assert.match(body.prompt, /新的简介。/);
    assert.equal(body.prompt.includes("旧的简介"), false, "the fresh draft replaces the old one");
    assert.equal(w.aiCalls.length, 1);
    const stored = await w.db.prepare(`SELECT summary FROM works WHERE slug = 'redraft'`).first();
    assert.equal(stored.summary, "新的简介。");
  } finally {
    await w.dispose();
  }
});

test("a failed redraft keeps the stored summary and warns", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "keep", title: "Keep", summary: "要保留的简介。", chapters: [] });
    const res = await prepare(w, "keep", { redraft: true });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.summarized, false);
    assert.equal(body.summary, "要保留的简介。", "a bad redraft must not wipe a good summary");
    assert.ok(body.warning);
    assert.match(body.prompt, /要保留的简介。/);
    const stored = await w.db.prepare(`SELECT summary FROM works WHERE slug = 'keep'`).first();
    assert.equal(stored.summary, "要保留的简介。");
  } finally {
    await w.dispose();
  }
});

test("prepare needs the write gate and rejects non-string options", async () => {
  const gated = await createWorker({ devBypass: false, ...painted });
  try {
    await seedWork(gated.db, { slug: "gated", title: "Gated" });
    assert.equal((await prepare(gated, "gated")).status, 401);
    assert.equal(gated.aiCalls.length, 0);
  } finally {
    await gated.dispose();
  }
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "bad", title: "Bad" });
    const res = await prepare(w, "bad", { race: 5 });
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error.code, "bad_body");
    assert.equal(w.aiCalls.length, 0);
  } finally {
    await w.dispose();
  }
});

test("the cover route paints a reader-reviewed prompt verbatim", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "reviewed", title: "Reviewed", summary: "stored premise" });
    const reviewed = "读者改过的提示词：只要一座灯塔。";
    const res = await paint(w, "reviewed", { body: { prompt: reviewed } });
    assert.equal(res.status, 200);
    assert.equal(w.aiCalls[0].input.multipart.fields.prompt, reviewed, "the override replaces the built prompt entirely");
  } finally {
    await w.dispose();
  }
});

test("the cover route rejects an empty or oversized prompt before any neuron is spent", async () => {
  const w = await createWorker(painted);
  try {
    await seedWork(w.db, { slug: "badprompt", title: "Bad Prompt" });
    for (const prompt of ["", "   ", "x".repeat(COVER_PROMPT_CHARS + 1), 42]) {
      const res = await paint(w, "badprompt", { body: { prompt } });
      assert.equal(res.status, 400, JSON.stringify(prompt).slice(0, 40));
      assert.equal((await json(res)).error.code, "bad_body");
    }
    assert.equal(w.aiCalls.length, 0);
    assert.equal((await coverRow(w, "badprompt")).cover_r2_key, null);
  } finally {
    await w.dispose();
  }
});

test("the prompt builder leads with the premise, folds options, trims the summary, and caps them", () => {
  const plain = coverPrompt({ title: "T", summary: null });
  assert.equal(plain.includes("人物种族"), false, "unset options stay out of the prompt");
  assert.doesNotMatch(plain, /单一/, "no one-centred-subject rule");
  assert.match(plain, /^T\n一张照片/, "the subject leads even without a summary");
  const withOptions = coverPrompt(
    { title: "T", summary: "S" },
    { style: "水彩", mood: "宁静", era: "古代", race: "东亚人", people: "无人", scene: "灯塔" },
  );
  assert.match(
    withOptions,
    /^T\nS\n风格：水彩\n氛围：宁静\n时代：古代\n人物种族：东亚人\n画面人数：无人\n场景：灯塔\n一张照片/,
    "the premise is followed by the options and the compact photo rule",
  );
  const trimmed = coverPrompt({ title: "T", summary: "s".repeat(900) });
  assert.match(trimmed, /^T\ns{300}\n/, "the summary is trimmed to its opening 300 characters");
  assert.equal(trimmed.includes("s".repeat(301)), false);
  const capped = coverPrompt({ title: "T", summary: null }, { scene: "x".repeat(9000) });
  assert.ok(capped.length <= COVER_PROMPT_CHARS);
});

test("paragraph photos fold the very same fields as a cover", () => {
  const options = { style: "水彩", mood: "宁静", era: "古代", race: "东亚人", people: "无人", scene: "灯塔" };
  const lines = artOptionLines(options);
  assert.deepEqual(lines, [
    "风格：水彩", "氛围：宁静", "时代：古代", "人物种族：东亚人", "画面人数：无人", "场景：灯塔",
  ]);
  // One definition, two prompts: a new directive cannot reach one flow only.
  const cover = coverPrompt({ title: "T", summary: "S" }, options);
  const paragraph = paragraphPrompt({ title: "T" }, "P", null, options);
  for (const line of lines) {
    assert.ok(cover.includes(line), `cover: ${line}`);
    assert.ok(paragraph.includes(line), `paragraph: ${line}`);
  }
  assert.deepEqual(artOptionLines({}), [], "unset fields contribute nothing");
});

test("the bulk list names works with no cover or a placeholder, not AI or uploaded covers", async () => {
  const w = await createWorker(painted);
  try {
    for (const slug of ["none", "proc", "ai", "upload", "arch"]) await seedWork(w.db, { slug, title: slug });
    const set = (slug, key) => w.db.prepare(`UPDATE works SET cover_r2_key = ? WHERE slug = ?`).bind(key, slug).run();
    await set("none", null);
    await set("proc", "covers/proc.svg");
    await set("ai", "covers/ai/ai-abc.svg");
    await set("upload", "media/mine.jpg");
    await set("arch", null);
    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE slug = 'arch'`).bind(new Date().toISOString()).run();

    const body = await json(await jsonRequest(w.fetch, "/api/ai/covers/missing"));
    assert.deepEqual(body.works.map((x) => x.slug).sort(), ["none", "proc"]);
    assert.equal(body.total, 2);
    assert.equal(w.aiCalls.length, 0, "listing never spends a model run");
  } finally {
    await w.dispose();
  }
});

test("the bulk list is write-gated", async () => {
  const w = await createWorker({ devBypass: false, ...painted });
  try {
    assert.equal((await jsonRequest(w.fetch, "/api/ai/covers/missing")).status, 401);
  } finally {
    await w.dispose();
  }
});

test("the summary/tags list says which half each work is missing", async () => {
  const w = await createWorker(painted);
  try {
    for (const slug of ["bare", "nosum", "notags", "full"]) await seedWork(w.db, { slug, title: slug });
    const setSummary = (slug, v) => w.db.prepare(`UPDATE works SET summary = ? WHERE slug = ?`).bind(v, slug).run();
    await setSummary("bare", null);
    await setSummary("nosum", "  ");
    await setSummary("notags", "has one");
    await setSummary("full", "has one");
    await w.db.prepare(`DELETE FROM work_tags WHERE work_id IN (SELECT id FROM works WHERE slug IN ('bare','nosum','notags','full'))`).run();
    await w.db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES ('t1')`).run();
    for (const slug of ["bare", "nosum", "full"]) {
      if (slug === "bare") continue;
      await w.db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, from_web) SELECT w.id, t.id, 1 FROM works w, tags t WHERE w.slug = ? AND t.name = 't1'`,
      ).bind(slug).run();
    }
    const body = await json(await jsonRequest(w.fetch, "/api/ai/suggest/missing"));
    const by = Object.fromEntries(body.works.map((x) => [x.slug, [x.needsSummary, x.needsTags]]));
    assert.deepEqual(by, { bare: [true, true], nosum: [true, false], notags: [false, true] });
    assert.equal(w.aiCalls.length, 0);
    assert.equal((await jsonRequest(w.fetch, "/api/ai/suggest/missing")).status, 200);
  } finally {
    await w.dispose();
  }
});
