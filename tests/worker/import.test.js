import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedWork } from "./harness.mjs";

const json = (res) => res.json();

function importBody(overrides = {}) {
  return {
    mode: "new",
    work: { title: "Imported Novel", kind: "novel", lang: "zh-Hans", tags: ["web"] },
    chapters: [
      { title: "第一章 开始", body: "第一段，含有独特词语。" },
      { title: "第二章 继续", body: "第二段内容。" },
      { title: "第三章 结束", body: "第三段内容。" },
    ],
    ...overrides,
  };
}

test("import a new work: numbering, slugs, source marker, FTS", async () => {
  const w = await createWorker();
  try {
    const res = await jsonRequest(w.fetch, "/api/import", { method: "POST", body: importBody() });
    assert.equal(res.status, 201);
    const result = await json(res);
    assert.equal(result.work.slug, "imported-novel");
    assert.equal(result.chapters, 3);
    assert.equal(result.ftsIndexed, true);

    const detail = await json(await w.fetch("/api/works/imported-novel"));
    assert.equal(detail.work.origin, "web");
    assert.equal(detail.work.lang, "zh-Hans");
    assert.deepEqual(detail.tags, ["web"]);
    assert.deepEqual(
      detail.chapters.map((chapter) => [chapter.chapterNumber, chapter.slug]),
      [
        [1, "001-第一章-开始"],
        [2, "002-第二章-继续"],
        [3, "003-第三章-结束"],
      ],
    );
    assert.ok(detail.work.wordCountTotal > 0);

    const payload = await json(await w.fetch("/api/works/imported-novel/chapters/001-第一章-开始"));
    assert.equal(payload.version.sourceFilename, "web:import");
    assert.match(payload.body, /独特词语/);
    const hits = await json(await w.fetch("/api/search?q=" + encodeURIComponent("独特")));
    assert.equal(hits.items.length, 1);
  } finally {
    await w.dispose();
  }
});

test("import a work whose slug exceeds D1's 50-byte LIKE cap", async () => {
  const w = await createWorker();
  try {
    // A CJK title passes 50 bytes after ~16 characters; creating the work used
    // to probe uniqueness with `slug LIKE 'base%'` and fail with a D1 error.
    const title = "漫长的标题".repeat(16);
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({
        work: { title, kind: "novel" },
        chapters: [{ title: `${title}一`, body: "一段正文。" }],
      }),
    });
    assert.equal(res.status, 201);
    const result = await json(res);
    assert.ok(result.work.slug.length <= 72);
    assert.ok(result.work.slug.length > 50);
    assert.equal(result.chapters, 1);
  } finally {
    await w.dispose();
  }
});

test("append to an existing work keeps its chapters and appends after the last one", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      slug: "existing",
      title: "Existing",
      chapters: [
        { slug: "001-a", title: "A", number: 1, body: "One." },
        { slug: "002-b", title: "B", number: 2, body: "Two." },
      ],
    });
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({
        mode: "append",
        targetSlug: "existing",
        work: { title: "Existing Renamed", lang: "zh-Hant", tags: ["appended"] },
        chapters: [{ title: "Appended", body: "Three appended." }],
      }),
    });
    assert.equal(res.status, 201);
    const detail = await json(await w.fetch("/api/works/existing"));
    assert.equal(detail.work.title, "Existing Renamed");
    assert.equal(detail.work.lang, "zh-Hant");
    assert.deepEqual(detail.tags, ["appended"]);
    assert.deepEqual(
      detail.chapters.map((chapter) => [chapter.chapterNumber, chapter.title]),
      [[1, "A"], [2, "B"], [3, "Appended"]],
    );
    assert.equal(detail.work.origin, "cli", "append does not turn a CLI work into web-origin");

    const missing = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ mode: "append", targetSlug: "nope" }),
    });
    assert.equal(missing.status, 404);
    const noTarget = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ mode: "append" }),
    });
    assert.equal(noTarget.status, 400);
  } finally {
    await w.dispose();
  }
});

test("import renumbers: client numbering is only a hint", async () => {
  const w = await createWorker();
  try {
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({
        chapters: [
          { title: "Chapter 9", body: "Nine-ish." },
          { title: "Chapter 9", body: "Another nine-ish." },
        ],
      }),
    });
    assert.equal(res.status, 201);
    const detail = await json(await w.fetch("/api/works/imported-novel"));
    assert.deepEqual(detail.chapters.map((chapter) => chapter.chapterNumber), [1, 2]);
    assert.deepEqual(detail.chapters.map((chapter) => chapter.slug), ["001-chapter-9", "002-chapter-9"]);
  } finally {
    await w.dispose();
  }
});

test("caps are enforced server-side with the CLI hint and nothing is written", async () => {
  const w = await createWorker();
  try {
    const tooMany = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({
        chapters: Array.from({ length: 201 }, (_, i) => ({ title: `C${i}`, body: `Body ${i}.` })),
      }),
    });
    assert.equal(tooMany.status, 413);
    assert.match((await json(tooMany)).error.message, /library_cli\.py bootstrap/);

    const tooBig = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ chapters: [{ title: "Huge", body: "x".repeat(1_600_000) }] }),
    });
    assert.equal(tooBig.status, 413);
    assert.match((await json(tooBig)).error.message, /library_cli\.py bootstrap/);

    const works = await json(await w.fetch("/api/works"));
    assert.equal(works.items.length, 0, "a rejected import writes nothing");
  } finally {
    await w.dispose();
  }
});

test("validation failures leave the library untouched (including append)", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      slug: "existing",
      title: "Existing",
      chapters: [{ slug: "001-a", title: "A", number: 1, body: "One." }],
    });

    const empty = await jsonRequest(w.fetch, "/api/import", { method: "POST", body: importBody({ chapters: [] }) });
    assert.equal(empty.status, 400);

    const badLang = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ work: { title: "Nope", lang: "ko" } }),
    });
    assert.equal(badLang.status, 400);

    const badTag = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ work: { title: "Nope", tags: ["z".repeat(65)] } }),
    });
    assert.equal(badTag.status, 400);
    assert.equal((await json(await w.fetch("/api/works"))).items.length, 1, "no work leaked");

    const appendBadTag = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({
        mode: "append",
        targetSlug: "existing",
        work: { tags: ["z".repeat(65)] },
        chapters: [{ title: "New", body: "New body." }],
      }),
    });
    assert.equal(appendBadTag.status, 400);
    const detail = await json(await w.fetch("/api/works/existing"));
    assert.equal(detail.chapters.length, 1, "append failure leaves the original TOC alone");
    assert.equal(detail.work.title, "Existing");
  } finally {
    await w.dispose();
  }
});

test("50-chapter bulk import: ordering, slugs, FTS and response shape", async () => {
  const w = await createWorker();
  try {
    const chapters = Array.from({ length: 50 }, (_, i) => ({
      title: `第${i + 1}章 测试`,
      body: i === 49 ? "正文内容，结尾独特标记。" : `正文内容${i + 1}。`,
    }));
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ work: { title: "Bulk Novel", kind: "novel", lang: "zh-Hans", tags: [] }, chapters }),
    });
    assert.equal(res.status, 201);
    const result = await json(res);
    assert.deepEqual(Object.keys(result).sort(), ["chapters", "cover", "ftsIndexed", "ok", "work"]);
    assert.deepEqual(Object.keys(result.work).sort(), ["id", "slug", "title"]);
    assert.equal(result.chapters, 50);
    assert.equal(result.ftsIndexed, true);
    assert.equal(result.cover, true, "a new work should arrive with a generated cover");
    assert.equal(result.work.slug, "bulk-novel");

    const detail = await json(await w.fetch("/api/works/bulk-novel"));
    assert.deepEqual(
      detail.chapters.map((chapter) => chapter.chapterNumber),
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    assert.deepEqual(
      [detail.chapters[0].slug, detail.chapters[49].slug],
      ["001-第1章-测试", "050-第50章-测试"],
    );

    const hits = await json(await w.fetch("/api/search?q=" + encodeURIComponent("结尾独特标记")));
    assert.equal(hits.items.length, 1);
    assert.equal(hits.items[0].chapterTitle, "第50章 测试");
  } finally {
    await w.dispose();
  }
});

test("append bulk failure leaves the work untouched (no orphan chapters/fts rows)", async () => {
  const w = await createWorker({ noR2: true });
  try {
    await seedWork(w.db, {
      slug: "existing",
      title: "Existing",
      chapters: [{ slug: "001-a", title: "A", number: 1, body: "One." }],
    });
    const huge = "x".repeat(90_000); // > 80 KB inline limit with no R2 configured
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({
        mode: "append",
        targetSlug: "existing",
        chapters: [{ title: "Big 1", body: huge }, { title: "Big 2", body: huge }],
      }),
    });
    assert.equal(res.status, 413);
    assert.match((await json(res)).error.message, /not configured/);

    const detail = await json(await w.fetch("/api/works/existing"));
    assert.equal(detail.chapters.length, 1, "no partial chapters landed");
    const fts = await w.db.prepare(`SELECT COUNT(*) AS n FROM chapters_fts WHERE work_slug = 'existing'`).first();
    assert.equal(fts.n, 1, "no orphan FTS rows");
    const versions = await w.db.prepare(`SELECT COUNT(*) AS n FROM chapter_versions`).first();
    assert.equal(versions.n, 1, "no orphan versions");
  } finally {
    await w.dispose();
  }
});

test("new-mode bulk failure removes the work it created", async () => {
  const w = await createWorker({ noR2: true });
  try {
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: importBody({ chapters: [{ title: "Big", body: "y".repeat(90_000) }] }),
    });
    assert.equal(res.status, 413);
    const works = await json(await w.fetch("/api/works"));
    assert.equal(works.items.length, 0, "the half-created work was rolled back");
    const fts = await w.db.prepare(`SELECT COUNT(*) AS n FROM chapters_fts`).first();
    assert.equal(fts.n, 0);
  } finally {
    await w.dispose();
  }
});
