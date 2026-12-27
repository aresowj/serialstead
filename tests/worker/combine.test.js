/**
 * Combine chapters: fold several chapters of one volume into the earliest of
 * them. The mirror of the split/delete tests — the survivor keeps its id/slug
 * and gains a `web:combine` version, the rest lose everything they had.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, seedBookmark, seedWork } from "./harness.mjs";

const combine = (w, body, path = "/api/works/test-novel/chapters/combine") =>
  w.fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const count = async (db, sql, ...args) => Number((await db.prepare(sql).bind(...args).first())?.n ?? 0);

test("combine: appends the texts into the earliest chapter and absorbs the rest", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "001-a", title: "Alpha", number: 1, body: "# Alpha\n\nThe alpha-only phrase." },
        { slug: "002-b", title: "Bravo", number: 2, body: "# Bravo\n\nThe bravo-only phrase." },
        { slug: "003-c", title: "Charlie", number: 3, body: "# Charlie\n\nThe charlie-only phrase." },
        { slug: "004-d", title: "Delta", number: 4, body: "# Delta\n\nThe delta-only phrase." },
      ],
      progress: { chapterIndex: 1, paragraphIndex: 2 },
    });
    const [a, b, c, d] = seeded.chapters;
    await seedBookmark(w.db, { workId: seeded.workId, chapterId: b.id, versionId: b.versions[0].id, label: "in bravo" });
    await seedBookmark(w.db, { workId: seeded.workId, chapterId: d.id, versionId: d.versions[0].id, label: "in delta" });
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM reading_progress WHERE work_id = ?`, seeded.workId), 1);

    const res = await combine(w, { ids: [a.id, b.id, c.id] });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.combined, 3);
    assert.deepEqual(data.removed, [b.id, c.id]);
    assert.equal(data.ftsIndexed, true);
    // The survivor keeps its identity: id, slug, and its own number slot.
    assert.equal(data.chapter.id, a.id);
    assert.equal(data.chapter.slug, "001-a");
    assert.equal(data.chapter.title, "Alpha", "no title override keeps the survivor's title");
    assert.equal(data.chapter.chapterNumber, 1);

    // Bodies concatenated in reading order.
    const payload = await (await w.fetch("/api/works/test-novel/chapters/001-a")).json();
    assert.equal(
      payload.body,
      "# Alpha\n\nThe alpha-only phrase.\n\n# Bravo\n\nThe bravo-only phrase.\n\n# Charlie\n\nThe charlie-only phrase.",
    );
    assert.equal(payload.chapter.id, a.id);
    assert.equal(payload.next.slug, "004-d", "the absorbed chapters are gone from the chain");

    // One new version on top of the survivor's own history.
    assert.equal(payload.version.versionNum, 2);
    assert.equal(payload.version.sourceFilename, "web:combine");
    assert.equal(payload.chapter.activeVersionId, payload.version.id);
    assert.equal(payload.version.storageMode, "inline");
    const versions = await (await w.fetch(`/api/works/test-novel/chapters/${a.id}/versions`)).json();
    assert.deepEqual(versions.versions.map((v) => v.versionNum), [2, 1]);

    // Absorbed chapters: row, versions, bookmarks, progress and FTS all gone.
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters WHERE id IN (?, ?)`, b.id, c.id), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapter_versions WHERE chapter_id IN (?, ?)`, b.id, c.id), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM bookmarks WHERE chapter_id = ?`, b.id), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM reading_progress WHERE work_id = ?`, seeded.workId), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM bookmarks WHERE chapter_id = ?`, d.id), 1, "untouched chapter keeps its bookmark");
    assert.deepEqual(
      (await w.db.prepare(`SELECT chapter_slug FROM chapters_fts WHERE work_slug = ? ORDER BY chapter_slug`)
        .bind("test-novel").all()).results.map((r) => r.chapter_slug),
      ["001-a", "004-d"],
    );
    assert.equal((await w.fetch("/api/works/test-novel/chapters/002-b")).status, 404);

    // Search: the combined text is one chapter, and no stale row is left.
    const bravo = await (await w.fetch("/api/search?q=bravo-only")).json();
    assert.deepEqual(bravo.items.map((i) => i.chapterSlug), ["001-a"], "absorbed text is findable under the survivor");
    const alpha = await (await w.fetch("/api/search?q=alpha-only")).json();
    assert.deepEqual(alpha.items.map((i) => i.chapterSlug), ["001-a"]);
    const charlie = await (await w.fetch("/api/search?q=charlie-only")).json();
    assert.deepEqual(charlie.items.map((i) => i.chapterSlug), ["001-a"]);
    assert.equal(bravo.items.length, 1, "the absorbed text is indexed once, under the survivor");
  } finally {
    await w.dispose();
  }
});

test("combine: renumbers the volume to contiguous 1..n, slugs included", async () => {
  const w = await createWorker();
  try {
    // Drifted numbers on purpose: an import that left a 5..8 list.
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "005-e", title: "Five", number: 5, body: "Five text." },
        { slug: "006-f", title: "Six", number: 6, body: "Six text." },
        { slug: "007-g", title: "Seven", number: 7, body: "Seven text." },
        { slug: "008-h", title: "Eight", number: 8, body: "Eight text." },
      ],
    });
    const [e, f, g] = seeded.chapters;

    const res = await combine(w, { ids: [f.id, g.id] });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.chapter.id, f.id, "the earliest of the selection survives");
    assert.equal(data.chapter.slug, "006-f", "the survivor keeps its slug");
    assert.equal(data.chapter.chapterNumber, 2, "reported as the post-renumber position");

    const work = await (await w.fetch("/api/works/test-novel")).json();
    assert.deepEqual(
      work.chapters.map((c) => [c.slug, c.chapterNumber]),
      [["005-e", 1], ["006-f", 2], ["008-h", 3]],
      "the whole volume is renumbered, not just the gap closed",
    );
    assert.deepEqual(
      work.chapters.map((c) => c.title),
      ["Five", "Six", "Eight"],
    );
    assert.deepEqual(data.removed, [g.id], "only the later half of the pair is absorbed");
    assert.equal(
      await count(w.db, `SELECT COUNT(*) AS n FROM chapters WHERE id = ? AND chapter_number = 1`, e.id),
      1,
      "the untouched leader takes position 1",
    );
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters WHERE id = ?`, g.id), 0);
  } finally {
    await w.dispose();
  }
});

test("combine: a scrambled, non-adjacent selection still merges in reading order", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "c1", title: "One", number: 1, body: "ONE" },
        { slug: "c2", title: "Two", number: 2, body: "TWO" },
        { slug: "c3", title: "Three", number: 3, body: "THREE" },
        { slug: "c4", title: "Four", number: 4, body: "FOUR" },
        { slug: "c5", title: "Five", number: 5, body: "FIVE" },
      ],
    });
    const [c1, c2, c3, c4, c5] = seeded.chapters;

    const data = await (await combine(w, { ids: [c5.id, c3.id, c1.id], title: "The early parts" })).json();
    assert.equal(data.chapter.id, c1.id);
    assert.equal(data.chapter.slug, "c1");
    assert.equal(data.chapter.title, "The early parts");
    assert.equal(data.chapter.chapterNumber, 1);
    assert.deepEqual(data.removed, [c3.id, c5.id]);

    const payload = await (await w.fetch("/api/works/test-novel/chapters/c1")).json();
    assert.equal(payload.body, "ONE\n\nTHREE\n\nFIVE", "request order is ignored");

    const work = await (await w.fetch("/api/works/test-novel")).json();
    assert.deepEqual(
      work.chapters.map((c) => [c.slug, c.chapterNumber]),
      [["c1", 1], ["c2", 2], ["c4", 3]],
    );
  } finally {
    await w.dispose();
  }
});

test("combine: the survivor's older versions and their R2 bodies stay; absorbed ones are deleted", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "c1", title: "One", number: 1, body: "ONE ORIGINAL" },
        { slug: "c2", title: "Two", number: 2, body: "TWO" },
      ],
    });
    const [a, b] = seeded.chapters;
    // An earlier survivor version that is itself stored in R2, kept for History.
    const keepKey = "chapters/test-novel/c1/web-keep.md";
    await w.r2.put(keepKey, "ONE SUPERSEDED", { httpMetadata: { contentType: "text/markdown" } });
    await w.db
      .prepare(
        `INSERT INTO chapter_versions
           (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)
         VALUES (?, 2, 'h-keep', 'r2', NULL, ?, 2, 'older.md', ?)`,
      )
      .bind(a.id, keepKey, new Date().toISOString())
      .run();
    // Move both active versions to R2, so combine reads through both storage modes.
    const aKey = "chapters/test-novel/c1/web-a.md";
    const bKey = "chapters/test-novel/c2/web-b.md";
    await w.r2.put(aKey, "ONE", { httpMetadata: { contentType: "text/markdown" } });
    await w.r2.put(bKey, "TWO", { httpMetadata: { contentType: "text/markdown" } });
    await w.db.prepare(`UPDATE chapter_versions SET storage_mode = 'r2', body_text = NULL, r2_key = ? WHERE id = ?`)
      .bind(aKey, a.versions[0].id).run();
    await w.db.prepare(`UPDATE chapter_versions SET storage_mode = 'r2', body_text = NULL, r2_key = ? WHERE id = ?`)
      .bind(bKey, b.versions[0].id).run();

    const res = await combine(w, { ids: [a.id, b.id] });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.combined, 2);

    const payload = await (await w.fetch("/api/works/test-novel/chapters/c1")).json();
    assert.equal(payload.body, "ONE\n\nTWO", "R2 bodies are read and concatenated");
    assert.equal(payload.version.versionNum, 3, "appended after the survivor's own history");
    assert.equal(payload.version.storageMode, "inline", "the combined body fits inline");

    assert.ok(await w.r2.head(keepKey), "the survivor's superseded version keeps its body");
    assert.equal(await w.r2.head(bKey), null, "the absorbed chapter's body is deleted from R2");
    assert.ok(await w.r2.head(aKey), "the survivor's active body is not an absorbed one");
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapter_versions WHERE chapter_id = ?`, a.id), 3);

    // The old version is still restorable.
    const rollback = await w.fetch(`/api/works/test-novel/chapters/${a.id}/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ versionNum: 2 }),
    });
    assert.equal(rollback.status, 200);
  } finally {
    await w.dispose();
  }
});

test("combine: the work's word count is recomputed", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "c1", title: "One", number: 1, body: "one two three" },
        { slug: "c2", title: "Two", number: 2, body: "four five" },
        { slug: "c3", title: "Three", number: 3, body: "six" },
      ],
    });
    const [a, b, c] = seeded.chapters;
    const before = await (await w.fetch("/api/works/test-novel")).json();
    assert.equal(before.work.wordCountTotal, 6);

    const data = await (await combine(w, { ids: [a.id, b.id] })).json();
    assert.equal(data.ftsIndexed, true);
    const after = await (await w.fetch("/api/works/test-novel")).json();
    // The survivor's combined version (5 words) plus the untouched chapter (1).
    assert.equal(after.work.wordCountTotal, 6);
    assert.deepEqual(after.chapters.map((ch) => [ch.slug, ch.wordCount]), [["c1", 5], ["c3", 1]]);
  } finally {
    await w.dispose();
  }
});

test("combine: refuses a cross-volume selection, a short list, and bad ids", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "v1a", title: "V1 A", number: 1, volume: 1, body: "Volume one A." },
        { slug: "v1b", title: "V1 B", number: 2, volume: 1, body: "Volume one B." },
        { slug: "v2a", title: "V2 A", number: 1, volume: 2, body: "Volume two A." },
        { slug: "v2b", title: "V2 B", number: 2, volume: 2, body: "Volume two B." },
      ],
    });
    const [v1a, v1b, v2a] = seeded.chapters;
    const other = await seedWork(w.db, { slug: "other-novel", chapters: [{ slug: "o1", title: "Other", body: "Elsewhere." }] });

    const cross = await combine(w, { ids: [v1a.id, v2a.id] });
    assert.equal(cross.status, 400);
    assert.match((await cross.json()).error.message, /same volume/);

    const single = await combine(w, { ids: [v1a.id] });
    assert.equal(single.status, 400);

    const empty = await combine(w, { ids: [] });
    assert.equal(empty.status, 400);

    const dup = await combine(w, { ids: [v1a.id, v1a.id] });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error.message, /twice/);

    const fractional = await combine(w, { ids: [v1a.id, 1.5] });
    assert.equal(fractional.status, 400);

    const nonsense = await combine(w, { ids: [v1a.id, "abc"] });
    assert.equal(nonsense.status, 400);

    const zero = await combine(w, { ids: [v1a.id, 0] });
    assert.equal(zero.status, 400);

    const tooMany = await combine(w, { ids: Array.from({ length: 51 }, (_, i) => i + 1) });
    assert.equal(tooMany.status, 400);
    assert.match((await tooMany.json()).error.message, /at most 50/);

    const notArray = await combine(w, { ids: "7" });
    assert.equal(notArray.status, 400);

    const noBody = await w.fetch("/api/works/test-novel/chapters/combine", { method: "POST" });
    assert.equal(noBody.status, 400);
    assert.equal((await noBody.json()).error.code, "bad_body");

    const missing = await combine(w, { ids: [v1a.id, 987654] });
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).error.message, /Chapter not found/);

    const foreign = await combine(w, { ids: [v1a.id, other.chapters[0].id] });
    assert.equal(foreign.status, 404, "a chapter of another work must not be absorbed");
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters WHERE id = ?`, other.chapters[0].id), 1);

    const missingWork = await combine(w, { ids: [v1a.id, v1b.id] }, "/api/works/nope/chapters/combine");
    assert.equal(missingWork.status, 404);
    assert.match((await missingWork.json()).error.message, /Work not found/);
  } finally {
    await w.dispose();
  }
});

test("combine: a chapter with no active version refuses the whole request", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "c1", title: "One", number: 1, body: "ONE" },
        { slug: "c2", title: "Two", number: 2, body: "TWO" },
        { slug: "c3", title: "Three", number: 3, body: "THREE" },
      ],
    });
    const [a, b, c] = seeded.chapters;
    await w.db.prepare(`UPDATE chapters SET active_version_id = NULL WHERE id = ?`).bind(b.id).run();

    const res = await combine(w, { ids: [a.id, c.id, b.id] });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error.message, /no active version/);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters WHERE id = ?`, b.id), 1, "nothing was deleted");
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapter_versions`), 3, "no version was appended");
  } finally {
    await w.dispose();
  }
});

test("combine: a body that cannot be stored is refused before anything is written", async () => {
  // No R2 binding: storeBody must refuse anything over the 80 KB inline limit.
  const w = await createWorker({ noR2: true });
  try {
    const big = "x".repeat(90_000);
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "c1", title: "One", number: 1, body: "ONE" },
        { slug: "c2", title: "Two", number: 2, body: big },
      ],
    });
    const [a, b] = seeded.chapters;
    const before = await (await w.fetch("/api/works/test-novel")).json();

    const res = await combine(w, { ids: [a.id, b.id] });
    assert.equal(res.status, 413);
    assert.match((await res.json()).error.message, /too large|not configured/);

    const after = await (await w.fetch("/api/works/test-novel")).json();
    assert.deepEqual(
      after.chapters.map((ch) => [ch.slug, ch.chapterNumber]),
      before.chapters.map((ch) => [ch.slug, ch.chapterNumber]),
      "the TOC is untouched",
    );
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapter_versions`), 2);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters WHERE id = ?`, b.id), 1);
    const survivor = await (await w.fetch("/api/works/test-novel/chapters/c1")).json();
    assert.equal(survivor.version.versionNum, 1, "no half-combined state was left behind");
  } finally {
    await w.dispose();
  }
});
