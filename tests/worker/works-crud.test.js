import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedBookmark, seedWork } from "./harness.mjs";

const json = (res) => res.json();

async function count(db, sql) {
  const row = await db.prepare(sql).first();
  return Number(row.n);
}

test("create a work with a first chapter: slug, origin, language, tags, FTS", async () => {
  const w = await createWorker();
  try {
    const res = await jsonRequest(w.fetch, "/api/works", {
      method: "POST",
      body: {
        title: "夜の図書館",
        author: "誰か",
        kind: "novel",
        lang: "ja",
        tags: ["fiction", " #日本語 "],
        chapter: { title: "第一章 始まり", body: "# 始まり\n\n本文です。ここに固有の言葉があります。\n\n続き。" },
      },
    });
    assert.equal(res.status, 201);
    const created = await json(res);
    assert.equal(created.work.slug, "夜の図書館");
    assert.equal(created.chapter.slug, "001-第一章-始まり");

    const detail = await json(await w.fetch(`/api/works/${encodeURIComponent("夜の図書館")}`));
    assert.equal(detail.work.origin, "web");
    assert.equal(detail.work.lang, "ja");
    // A tag is global, so pure-Han text folds to simplified even on a Japanese
    // work; a tag carrying kana keeps its Han forms (see fixtures/tag-cases.json).
    assert.deepEqual(detail.tags, ["fiction", "日本语"]);
    assert.deepEqual(
      detail.tagDetails.map((tag) => [tag.name, tag.fromWeb]),
      [["fiction", true], ["日本语", true]],
    );
    assert.equal(detail.chapters.length, 1);
    assert.ok(detail.work.wordCountTotal > 0);

    const payload = await json(await w.fetch(`/api/works/${encodeURIComponent("夜の図書館")}/chapters/${encodeURIComponent("001-第一章-始まり")}`));
    assert.equal(payload.work.lang, "ja");
    assert.equal(payload.work.origin, "web");
    assert.equal(payload.version.sourceFilename, "web:chapter");
    assert.match(payload.body, /固有の言葉/);

    const hits = await json(await w.fetch("/api/search?q=" + encodeURIComponent("固有")));
    assert.equal(hits.items.length, 1);
    assert.equal(hits.items[0].chapterSlug, "001-第一章-始まり");
  } finally {
    await w.dispose();
  }
});

test("kinds, defaults, and slug uniqueness across works", async () => {
  const w = await createWorker();
  try {
    const article = await json(
      await jsonRequest(w.fetch, "/api/works", { method: "POST", body: { title: "An Essay", kind: "article" } }),
    );
    assert.equal(article.work.slug, "an-essay");
    const note = await json(
      await jsonRequest(w.fetch, "/api/works", { method: "POST", body: { title: "A Note", kind: "note" } }),
    );
    assert.equal(note.work.slug, "a-note");
    assert.equal(note.chapter, null, "no chapter text means no chapter");

    const duplicate = await json(
      await jsonRequest(w.fetch, "/api/works", { method: "POST", body: { title: "An Essay", kind: "article" } }),
    );
    assert.equal(duplicate.work.slug, "an-essay-2");

    const detail = await json(await w.fetch("/api/works/a-note"));
    assert.equal(detail.work.kind, "note");
    assert.equal(detail.work.status, "completed");
    assert.equal(detail.work.origin, "web");
    assert.equal(detail.chapters.length, 0);
  } finally {
    await w.dispose();
  }
});

test("create validation rejects bad input with 400", async () => {
  const w = await createWorker();
  try {
    const post = (body) => jsonRequest(w.fetch, "/api/works", { method: "POST", body });
    assert.equal((await post({ title: "" })).status, 400);
    assert.equal((await post({ title: "x", kind: "poem" })).status, 400);
    assert.equal((await post({ title: "x", status: "done" })).status, 400);
    assert.equal((await post({ title: "x", lang: "ko" })).status, 400);
    assert.equal((await post({ title: "x", summary: "y".repeat(4001) })).status, 400);
    assert.equal((await post({ title: "x", tags: Array.from({ length: 25 }, (_, i) => `t${i}`) })).status, 400);
    assert.equal((await post({ title: "x", tags: ["z".repeat(65)] })).status, 400);
    assert.equal((await post({ title: "x".repeat(1024) })).status, 201, "titles may be 1024 characters");
    const long = await post({ title: "x".repeat(1025) });
    assert.equal(long.status, 400);
  } finally {
    await w.dispose();
  }
});

test("titles whose slug exceeds D1's 50-byte LIKE cap still create, append and rename", async () => {
  const w = await createWorker();
  try {
    // CJK passes 50 bytes after ~16 characters while the slug itself is capped
    // at 72 code points; the old `slug LIKE 'base%'` probe returned a D1 error
    // for both. Equality probes must handle the same series.
    const longTitle = "很长的标题".repeat(20);
    const created = await json(await jsonRequest(w.fetch, "/api/works", { method: "POST", body: { title: longTitle } }));
    assert.ok(created.work.slug.length <= 72);
    const duplicate = await json(await jsonRequest(w.fetch, "/api/works", { method: "POST", body: { title: longTitle } }));
    assert.equal(duplicate.work.slug, `${created.work.slug}-2`);

    const workPath = `/api/works/${encodeURIComponent(created.work.slug)}`;
    const chapter = await json(await jsonRequest(w.fetch, `${workPath}/chapters`, {
      method: "POST",
      body: { title: longTitle, body: "Body." },
    }));
    assert.ok(chapter.chapter.slug.length <= 72);
    const twin = await json(await jsonRequest(w.fetch, `${workPath}/chapters`, {
      method: "POST",
      body: { title: longTitle, body: "Twin body." },
    }));
    assert.match(twin.chapter.slug, /^002-/);

    const renamed = await json(await jsonRequest(w.fetch, `${workPath}/chapters/${chapter.chapter.id}`, {
      method: "PATCH",
      body: { title: `${longTitle}改` },
    }));
    assert.ok(renamed.chapter.slug.length <= 72);
  } finally {
    await w.dispose();
  }
});

test("edit work metadata without touching the table of contents", async () => {
  const w = await createWorker();
  try {
    const { workId } = await seedWork(w.db, {
      chapters: [
        { slug: "001-a", title: "A", body: "One." },
        { slug: "002-b", title: "B", body: "Two." },
      ],
    });
    const before = await json(await w.fetch("/api/works/test-novel"));
    const res = await jsonRequest(w.fetch, "/api/works/test-novel", {
      method: "PATCH",
      body: { title: "Renamed", status: "ongoing", lang: "zh-Hant", summary: "New summary", author: null },
    });
    assert.equal(res.status, 200);
    const updated = await json(await w.fetch("/api/works/test-novel"));
    assert.equal(updated.work.title, "Renamed");
    assert.equal(updated.work.status, "ongoing");
    assert.equal(updated.work.lang, "zh-Hant");
    assert.equal(updated.work.summary, "New summary");
    assert.equal(updated.work.author, null);
    assert.ok(updated.work.updatedAt >= before.work.updatedAt);
    assert.deepEqual(updated.chapters.map((chapter) => chapter.slug), ["001-a", "002-b"]);
    assert.equal(updated.work.id, workId);

    const bad = await jsonRequest(w.fetch, "/api/works/test-novel", { method: "PATCH", body: { title: "  " } });
    assert.equal(bad.status, 400);
    const missing = await jsonRequest(w.fetch, "/api/works/nope", { method: "PATCH", body: { title: "x" } });
    assert.equal(missing.status, 404);
  } finally {
    await w.dispose();
  }
});

test("add chapters appends after the last chapter in the volume", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { chapters: [{ slug: "001-a", title: "A", number: 1, body: "One." }] });
    const first = await json(
      await jsonRequest(w.fetch, "/api/works/test-novel/chapters", { method: "POST", body: { title: "Second", body: "Two body." } }),
    );
    assert.equal(first.chapter.chapterNumber, 2);
    assert.equal(first.chapter.slug, "002-second");
    assert.equal(first.chapter.volumeNum, 1);
    assert.equal(first.version.versionNum, 1);

    const vol2 = await json(
      await jsonRequest(w.fetch, "/api/works/test-novel/chapters", {
        method: "POST",
        body: { title: "Anew", body: "Volume two body.", volumeNum: 2, volumeLabel: "Vol. 2" },
      }),
    );
    assert.equal(vol2.chapter.chapterNumber, 1, "numbers restart per volume");
    assert.equal(vol2.chapter.slug, "001-anew");

    const detail = await json(await w.fetch("/api/works/test-novel"));
    assert.equal(detail.chapters.length, 3);
    const versions = await json(await w.fetch("/api/works/test-novel/chapters/" + first.chapter.id + "/versions"));
    assert.equal(versions.versions[0].sourceFilename, "web:chapter");

    // With no explicit volume, a chapter joins the work's last volume.
    const lastVolume = await json(
      await jsonRequest(w.fetch, "/api/works/test-novel/chapters", { method: "POST", body: { title: "Next", body: "More." } }),
    );
    assert.equal(lastVolume.chapter.volumeNum, 2);
    assert.equal(lastVolume.chapter.chapterNumber, 2);

    const empty = await jsonRequest(w.fetch, "/api/works/test-novel/chapters", { method: "POST", body: { body: "   " } });
    assert.equal(empty.status, 400);
    const missing = await jsonRequest(w.fetch, "/api/works/nope/chapters", { method: "POST", body: { body: "x" } });
    assert.equal(missing.status, 404);
  } finally {
    await w.dispose();
  }
});

test("rename a chapter: slug regenerates, uniqueness suffixed, FTS follows", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      chapters: [
        { slug: "001-first", title: "First", number: 1, body: "One." },
        { slug: "002-second", title: "Second", number: 2, body: "Two." },
      ],
    });
    const detail = await json(await w.fetch("/api/works/test-novel"));
    const first = detail.chapters[0];

    const renamed = await json(
      await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${first.id}`, { method: "PATCH", body: { title: "第三章：新章！" } }),
    );
    assert.equal(renamed.chapter.slug, "001-第三章-新章");
    assert.equal(renamed.chapter.title, "第三章：新章！");

    // Same title again on the second chapter -> -2 suffix from the shared slugify.
    const second = detail.chapters[1];
    const collision = await json(
      await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${second.id}`, { method: "PATCH", body: { title: "第三章：新章！" } }),
    );
    assert.equal(collision.chapter.slug, "002-第三章-新章");

    const payload = await json(await w.fetch(`/api/works/test-novel/chapters/${encodeURIComponent(renamed.chapter.slug)}`));
    assert.equal(payload.chapter.title, "第三章：新章！");

    const stale = await w.fetch("/api/works/test-novel/chapters/001-first");
    assert.equal(stale.status, 404, "the old slug no longer resolves");

    const bad = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${first.id}`, { method: "PATCH", body: { title: "  " } });
    assert.equal(bad.status, 400);
  } finally {
    await w.dispose();
  }
});

test("renumbering shifts the occupied range inside one volume", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      chapters: [
        { slug: "001-a", title: "A", number: 1, body: "One." },
        { slug: "002-b", title: "B", number: 2, body: "Two." },
        { slug: "003-c", title: "C", number: 3, body: "Three." },
      ],
    });
    const detail = await json(await w.fetch("/api/works/test-novel"));
    const a = detail.chapters.find((chapter) => chapter.title === "A");

    const moved = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${a.id}`, { method: "PATCH", body: { chapterNumber: 3 } });
    assert.equal(moved.status, 200);

    const after = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(
      after.chapters.map((chapter) => [chapter.title, chapter.chapterNumber]),
      [["B", 1], ["C", 2], ["A", 3]],
    );

    // Moving to another volume takes the next slot there and closes the gap here.
    const b = after.chapters.find((chapter) => chapter.title === "B");
    const movedVolume = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${b.id}`, { method: "PATCH", body: { volumeNum: 2 } });
    assert.equal(movedVolume.status, 200);
    const final = await json(await w.fetch("/api/works/test-novel"));
    const bAfter = final.chapters.find((chapter) => chapter.title === "B");
    assert.equal(bAfter.volumeNum, 2);
    assert.equal(bAfter.chapterNumber, 1);
    assert.deepEqual(
      final.chapters.filter((chapter) => chapter.volumeNum === 1).map((chapter) => [chapter.title, chapter.chapterNumber]),
      [["C", 1], ["A", 2]],
    );

    const bad = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${a.id}`, { method: "PATCH", body: { chapterNumber: 0 } });
    assert.equal(bad.status, 400);
    const missing = await jsonRequest(w.fetch, "/api/works/test-novel/chapters/999999", { method: "PATCH", body: { title: "x" } });
    assert.equal(missing.status, 404);
  } finally {
    await w.dispose();
  }
});

test("moving a chapter to another volume appends it and adopts the target label", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "001-a", title: "A", number: 1, volume: 1, volumeLabel: "Book One", body: "One." },
        { slug: "002-b", title: "B", number: 2, volume: 1, volumeLabel: "Book One", body: "Two." },
        { slug: "003-c", title: "C", number: 3, volume: 1, volumeLabel: "Book One", body: "Three." },
        { slug: "001-d", title: "D", number: 1, volume: 2, volumeLabel: "Book Two", body: "Four." },
      ],
    });
    const b = seeded.chapters.find((chapter) => chapter.slug === "002-b");
    const res = await json(
      await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${b.id}`, {
        method: "PATCH",
        body: { volumeNum: 2 },
      }),
    );
    assert.equal(res.chapter.volumeNum, 2);
    assert.equal(res.chapter.chapterNumber, 2, "appended after the target volume's last chapter");
    const after = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(
      after.chapters.map((chapter) => [chapter.volumeNum, chapter.chapterNumber, chapter.title, chapter.volumeLabel]),
      [
        [1, 1, "A", "Book One"],
        [1, 2, "C", "Book One"],
        [2, 1, "D", "Book Two"],
        [2, 2, "B", "Book Two"],
      ],
    );
  } finally {
    await w.dispose();
  }
});

test("POST /api/works/:slug/chapters/reorder saves order, volumes and labels atomically", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "001-a", title: "A", number: 1, volume: 1, volumeLabel: "One", body: "One." },
        { slug: "002-b", title: "B", number: 2, volume: 1, volumeLabel: "One", body: "Two." },
        { slug: "003-c", title: "C", number: 3, volume: 1, volumeLabel: "One", body: "Three." },
        { slug: "001-d", title: "D", number: 1, volume: 2, volumeLabel: "Two", body: "Four." },
      ],
    });
    const before = await json(await w.fetch("/api/works/test-novel"));
    const byTitle = Object.fromEntries(before.chapters.map((ch) => [ch.title, ch.id]));
    const reordered = await json(
      await jsonRequest(w.fetch, "/api/works/test-novel/chapters/reorder", {
        method: "POST",
        body: {
          chapters: [
            { id: byTitle.C, volumeNum: 1, volumeLabel: "Tome I" },
            { id: byTitle.A, volumeNum: 1, volumeLabel: "Tome I" },
            { id: byTitle.D, volumeNum: 2, volumeLabel: "Tome II" },
            { id: byTitle.B, volumeNum: 2, volumeLabel: "Tome II" },
          ],
        },
      }),
    );
    assert.equal(reordered.ok, true);
    const after = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(
      after.chapters.map((chapter) => [chapter.volumeNum, chapter.chapterNumber, chapter.title, chapter.volumeLabel, chapter.slug]),
      [
        [1, 1, "C", "Tome I", "003-c"],
        [1, 2, "A", "Tome I", "001-a"],
        [2, 1, "D", "Tome II", "001-d"],
        [2, 2, "B", "Tome II", "002-b"],
      ],
      "order/numbering/labels change, slugs stay stable",
    );

    // A partial list, duplicate id, or bad volume writes nothing.
    const partial = await jsonRequest(w.fetch, "/api/works/test-novel/chapters/reorder", {
      method: "POST",
      body: { chapters: [{ id: byTitle.C, volumeNum: 1 }] },
    });
    assert.equal(partial.status, 400);
    const duplicate = await jsonRequest(w.fetch, "/api/works/test-novel/chapters/reorder", {
      method: "POST",
      body: {
        chapters: [
          { id: byTitle.C, volumeNum: 1 },
          { id: byTitle.C, volumeNum: 1 },
          { id: byTitle.D, volumeNum: 2 },
          { id: byTitle.B, volumeNum: 2 },
        ],
      },
    });
    assert.equal(duplicate.status, 400);
    const badVolume = await jsonRequest(w.fetch, "/api/works/test-novel/chapters/reorder", {
      method: "POST",
      body: {
        chapters: [
          { id: byTitle.C, volumeNum: 0 },
          { id: byTitle.A, volumeNum: 1 },
          { id: byTitle.D, volumeNum: 2 },
          { id: byTitle.B, volumeNum: 2 },
        ],
      },
    });
    assert.equal(badVolume.status, 400);
    const unchanged = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(unchanged.chapters.map((chapter) => chapter.title), ["C", "A", "D", "B"]);
    const missing = await jsonRequest(w.fetch, "/api/works/nope/chapters/reorder", {
      method: "POST",
      body: { chapters: [] },
    });
    assert.equal(missing.status, 404);
  } finally {
    await w.dispose();
  }
});

test("word count total tracks added and renamed chapters", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { chapters: [{ slug: "001-a", title: "A", body: "one two three" }] });
    const created = await json(
      await jsonRequest(w.fetch, "/api/works/test-novel/chapters", {
        method: "POST",
        body: { title: "B", body: "one two three four five" },
      }),
    );
    const detail = await json(await w.fetch("/api/works/test-novel"));
    assert.equal(detail.work.wordCountTotal, 5 + 3);
    const chapterPayload = await json(
      await w.fetch(`/api/works/test-novel/chapters/${encodeURIComponent(created.chapter.slug)}`),
    );
    assert.equal(chapterPayload.version.wordCount, 5);
  } finally {
    await w.dispose();
  }
});

test("deleting a work removes it and everything under it", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      tags: ["fantasy"],
      collections: ["series"],
      progress: { chapterIndex: 0 },
    });
    const chapter = seeded.chapters[0];
    await seedBookmark(w.db, {
      workId: seeded.workId,
      chapterId: chapter.id,
      versionId: chapter.versions[0].id,
      quoteExact: "Hello",
    });

    const deleted = await jsonRequest(w.fetch, "/api/works/test-novel", { method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.equal((await json(deleted)).slug, "test-novel");

    assert.equal((await w.fetch("/api/works/test-novel")).status, 404);
    const list = await json(await w.fetch("/api/works"));
    assert.equal(list.items.length, 0);

    const hits = await json(await w.fetch("/api/search?q=distinctive"));
    assert.equal(hits.items.length, 0);

    const taxonomy = await json(await w.fetch("/api/taxonomy"));
    assert.equal(taxonomy.tags.find((tag) => tag.name === "fantasy").count, 0);

    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM works`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapter_versions`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM bookmarks`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM reading_progress`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM work_tags`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM collection_works`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters_fts`), 0, "search rows are removed with the work");

    const again = await jsonRequest(w.fetch, "/api/works/test-novel", { method: "DELETE" });
    assert.equal(again.status, 404);
  } finally {
    await w.dispose();
  }
});

test("chapter ids are scoped to their work", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      slug: "first-work",
      title: "First",
      chapters: [{ slug: "001-a", title: "A", body: "first work body" }],
    });
    const other = await seedWork(w.db, {
      slug: "second-work",
      title: "Second",
      chapters: [{ slug: "001-b", title: "B", body: "second work body" }],
    });
    const otherChapter = other.chapters[0];

    const wrongWork = await jsonRequest(w.fetch, `/api/works/first-work/chapters/${otherChapter.id}`, {
      method: "DELETE",
    });
    assert.equal(wrongWork.status, 404);
    assert.equal((await w.fetch("/api/works/second-work/chapters/001-b")).status, 200);

    const wrongVersions = await w.fetch(`/api/works/first-work/chapters/${otherChapter.id}/versions`);
    assert.equal(wrongVersions.status, 404);

    const rightWork = await jsonRequest(w.fetch, `/api/works/second-work/chapters/${otherChapter.id}`, {
      method: "DELETE",
    });
    assert.equal(rightWork.status, 200);
  } finally {
    await w.dispose();
  }
});

test("deleting a chapter removes its versions and bookmarks, keeping the work readable", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "001-first", title: "First", number: 1, body: "alpha unique first body" },
        { slug: "002-second", title: "Second", number: 2, body: "beta unique second body" },
      ],
      progress: { chapterIndex: 1 },
    });
    const second = seeded.chapters[1];
    await seedBookmark(w.db, {
      workId: seeded.workId,
      chapterId: second.id,
      versionId: second.versions[0].id,
      quoteExact: "beta",
    });
    const before = await json(await w.fetch("/api/works/test-novel"));
    assert.equal(before.progress.chapterId, second.id);

    const deleted = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${second.id}`, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.equal((await json(deleted)).workSlug, "test-novel");

    const after = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(after.chapters.map((chapter) => chapter.title), ["First"]);
    assert.equal(after.work.wordCountTotal, 4);
    assert.equal(after.progress, null, "progress pointing at the deleted chapter is cleared");
    assert.equal(after.bookmarkCount, 0);

    assert.equal((await w.fetch("/api/works/test-novel/chapters/002-second")).status, 404);
    const gone = await json(await w.fetch("/api/search?q=beta"));
    assert.equal(gone.items.length, 0);
    const kept = await json(await w.fetch("/api/search?q=alpha"));
    assert.equal(kept.items.length, 1);

    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters`), 1);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapter_versions WHERE chapter_id = ${second.id}`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM bookmarks`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM reading_progress`), 0);
    assert.equal(await count(w.db, `SELECT COUNT(*) AS n FROM chapters_fts`), 1);

    const again = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${second.id}`, { method: "DELETE" });
    assert.equal(again.status, 404);
  } finally {
    await w.dispose();
  }
});

test("deleting a chapter renumbers what is left from 1", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      chapters: [
        // Numbers that already drifted away from 1 must be normalised too.
        { slug: "009-a", title: "A", number: 9, body: "alpha body" },
        { slug: "010-b", title: "B", number: 10, body: "beta body" },
        { slug: "011-c", title: "C", number: 11, body: "gamma body" },
        { slug: "012-d", title: "D", number: 12, body: "delta body" },
        { slug: "001-other", title: "Other Volume", number: 1, volume: 2, body: "second volume body" },
      ],
    });
    const byTitle = (detail, title) => detail.chapters.find((chapter) => chapter.title === title);

    const first = await json(await w.fetch("/api/works/test-novel"));
    const b = byTitle(first, "B");
    const removed = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${b.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200);

    const after = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(
      after.chapters.map((chapter) => [chapter.title, chapter.chapterNumber]),
      [["A", 1], ["C", 2], ["D", 3], ["Other Volume", 1]],
      "the volume is renumbered 1..n; the other volume keeps its own numbering",
    );

    // Deleting the last chapter needs no shift, so the numbers stay 1..n-1.
    const d = byTitle(after, "D");
    const last = await jsonRequest(w.fetch, `/api/works/test-novel/chapters/${d.id}`, { method: "DELETE" });
    assert.equal(last.status, 200);
    const final = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(
      final.chapters.map((chapter) => [chapter.title, chapter.chapterNumber]),
      [["A", 1], ["C", 2], ["Other Volume", 1]],
    );

    // Slugs stay stable so links and bookmarks keep resolving.
    assert.equal((await w.fetch("/api/works/test-novel/chapters/011-c")).status, 200);
  } finally {
    await w.dispose();
  }
});

test("GET /api/chapters/short lists works with a chapter under 1000 characters, a page at a time", async () => {
  const w = await createWorker();
  try {
    const long = "字".repeat(1200);
    await seedWork(w.db, { slug: "mixed", title: "Mixed", chapters: [
      { slug: "a", title: "A", number: 1, body: long },
      { slug: "b", title: "B", number: 2, body: "short one" },
      { slug: "c", title: "C", number: 3, body: "   " + "x".repeat(999) + "  " },
    ] });
    await seedWork(w.db, { slug: "fine", title: "Fine", chapters: [{ slug: "a", title: "A", number: 1, body: long }] });
    const body = await (await jsonRequest(w.fetch, "/api/chapters/short")).json();
    assert.equal(body.minChars, 1000);
    assert.equal(body.totalWorks, 1);
    assert.equal(body.totalChapters, 2);
    assert.deepEqual(body.works[0].chapters.map((c) => [c.slug, c.chars]), [["b", 9], ["c", 999]]);
    assert.equal(body.works[0].chapters[0].preview, "short one");
    assert.equal(body.works[0].chapters[1].preview.length, 160, "the preview is capped");

    // Pages: totals cover everything, the rows only the page.
    const p2 = await (await jsonRequest(w.fetch, "/api/chapters/short?limit=1&offset=1")).json();
    assert.equal(p2.totalChapters, 2);
    assert.deepEqual(p2.works[0].chapters.map((c) => c.slug), ["c"]);

    const exact = await (await jsonRequest(w.fetch, "/api/chapters/short?min=9")).json();
    assert.equal(exact.totalChapters, 0, "9 characters is not shorter than 9");
  } finally {
    await w.dispose();
  }
});

test("POST /api/works/:slug/chapters/delete removes the picked chapters and renumbers", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "bulk", title: "Bulk", chapters: [
      { slug: "a", title: "A", number: 1, body: "one" },
      { slug: "b", title: "B", number: 2, body: "two" },
      { slug: "c", title: "C", number: 3, body: "three" },
      { slug: "d", title: "D", number: 4, body: "four" },
    ] });
    await seedWork(w.db, { slug: "other", title: "Other", chapters: [{ slug: "z", title: "Z", number: 1, body: "zed" }] });
    const ids = Object.fromEntries(
      (await w.db.prepare(`SELECT c.id, c.slug, w.slug AS ws FROM chapters c JOIN works w ON w.id = c.work_id`).all()).results
        .map((r) => [`${r.ws}/${r.slug}`, r.id]),
    );
    const del = (slug, list) => jsonRequest(w.fetch, `/api/works/${slug}/chapters/delete`, { method: "POST", body: { ids: list } });

    assert.equal((await del("bulk", [])).status, 400, "nothing selected");
    assert.equal((await del("bulk", [ids["bulk/a"], ids["other/z"]])).status, 404, "an id from another work refuses the whole call");
    assert.equal((await w.db.prepare(`SELECT COUNT(*) AS n FROM chapters`).first()).n, 5, "a refused call deletes nothing");

    const res = await del("bulk", [ids["bulk/a"], ids["bulk/c"], ids["bulk/a"]]);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).deleted, 2);
    const left = (await w.db.prepare(
      `SELECT slug, chapter_number FROM chapters WHERE work_id = (SELECT id FROM works WHERE slug = 'bulk') ORDER BY chapter_number`,
    ).all()).results.map((r) => [r.slug, r.chapter_number]);
    assert.deepEqual(left, [["b", 1], ["d", 2]]);
  } finally {
    await w.dispose();
  }
});
