/**
 * App-mode local SQLite backend tests.
 *
 * Drives src/ui/lib/data/local-api.js against a mock bridge backed by Node's
 * built-in node:sqlite, exercising the same promise contract as the native
 * LibrarySQLitePlugin. Skips cleanly on Node builds without node:sqlite.
 */

import test from "node:test";
import assert from "node:assert/strict";

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  DatabaseSync = null;
}
const skip = DatabaseSync ? false : "node:sqlite is not available in this Node build";

const { createLocalBackend } = await import("../../src/ui/lib/data/local-api.js");
const { ApiError } = await import("../../src/ui/lib/data/worker-api.js");
const worker = await import("../../src/ui/lib/data/worker-api.js");
const queue = await import("../../src/ui/lib/queue.js");

class MockSQLiteBridge {
  constructor() {
    this.db = null;
    this.openCount = 0;
  }

  async open() {
    this.openCount += 1;
    if (!this.db) {
      this.db = new DatabaseSync(":memory:");
    }
    return { path: ":memory:" };
  }

  async close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    return { ok: true };
  }

  #bind(values) {
    return (values ?? []).map((v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === "string") return v;
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (Array.isArray(v)) return Uint8Array.from(v);
      throw new Error(`unsupported bind value: ${typeof v}`);
    });
  }

  async execute({ sql, values = [] }) {
    if (!this.db) throw new Error("not_open");
    const args = this.#bind(values);
    const stmt = this.db.prepare(sql);
    const info = args.length ? stmt.run(...args) : stmt.run();
    return {
      changes: Number(info.changes ?? 0),
      lastInsertId: Number(info.lastInsertRowid ?? 0),
    };
  }

  async query({ sql, values = [] }) {
    if (!this.db) throw new Error("not_open");
    const args = this.#bind(values);
    const stmt = this.db.prepare(sql);
    const rows = args.length ? stmt.all(...args) : stmt.all();
    return { rows: rows.map((row) => ({ ...row })) };
  }

  async batch({ statements }) {
    if (!this.db) throw new Error("not_open");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results = [];
      for (const statement of statements) results.push(await this.execute(statement));
      this.db.exec("COMMIT");
      return { results };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }
}

function setup() {
  const bridge = new MockSQLiteBridge();
  return { bridge, backend: createLocalBackend(bridge) };
}

async function count(bridge, sql, ...values) {
  const { rows } = await bridge.query({ sql, values });
  return Number(Object.values(rows[0])[0]);
}

async function createDemo(backend, overrides = {}) {
  return backend.request("POST", "/api/works", {
    title: "Demo Novel",
    author: "A. Writer",
    tags: ["Sci-Fi", "history"],
    chapter: {
      title: "Opening",
      body: "# Opening\n\nFirst paragraph for local.\n\nSecond paragraph.",
    },
    ...overrides,
  });
}

test("local backend: lazily initializes the schema and serves health/taxonomy", { skip }, async () => {
  const { bridge, backend } = setup();
  assert.equal(bridge.openCount, 0, "schema is not touched until first request");
  const health = await backend.request("GET", "/api/health");
  assert.equal(health.ok, true);
  assert.equal(health.r2, false);
  assert.equal(bridge.openCount, 1);
  const taxonomy = await backend.request("GET", "/api/taxonomy");
  assert.deepEqual(taxonomy, { tags: [], collections: [] });

  const tables = await bridge.query({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  });
  const names = new Set(tables.rows.map((row) => row.name));
  for (const table of [
    "works",
    "chapters",
    "chapter_versions",
    "reading_progress",
    "bookmarks",
    "tags",
    "work_tags",
    "tag_aliases",
    "collections",
    "collection_works",
    "work_covers",
    "paragraph_illustrations",
    "sync_tombstones",
  ]) {
    assert.ok(names.has(table), `${table} table exists`);
  }
  assert.equal(names.has("chapters_fts"), false, "FTS5 is optional and not created locally");
});

test("local backend: work, chapter, progress, bookmark and version flow", { skip }, async () => {
  const { bridge, backend } = setup();
  const created = await createDemo(backend);
  assert.equal(created.work.slug, "demo-novel");
  assert.equal(created.work.title, "Demo Novel");
  assert.ok(created.chapter.id > 0);
  assert.equal(created.chapter.slug, "001-opening");
  const { workId, slug } = { workId: created.work.id, slug: created.work.slug };

  const list = await backend.request("GET", "/api/works?limit=10");
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.equal(item.slug, slug);
  assert.equal(item.coverUrl, null);
  assert.equal(item.favorite, false);
  assert.equal(item.chapterCount, 1);
  assert.ok(item.wordCountTotal > 0);
  assert.deepEqual(item.tags, ["history", "sci-fi"]);
  assert.equal(item.progress, null);
  assert.equal(item.newChapters, 0);

  const detail = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(detail.work.id, workId);
  assert.equal(detail.work.favorite, false);
  assert.deepEqual(detail.tags, ["history", "sci-fi"]);
  assert.deepEqual(detail.tagDetails, [
    { name: "history", fromCli: false, fromWeb: true },
    { name: "sci-fi", fromCli: false, fromWeb: true },
  ]);
  assert.equal(detail.chapters.length, 1);
  assert.equal(detail.chapters[0].slug, "001-opening");
  assert.equal(detail.progress, null);
  assert.equal(detail.bookmarkCount, 0);

  const chapter = await backend.request("GET", `/api/works/${slug}/chapters/${detail.chapters[0].slug}`);
  assert.equal(chapter.chapter.id, detail.chapters[0].id);
  assert.equal(chapter.version.versionNum, 1);
  assert.equal(chapter.version.sourceFilename, "web:chapter");
  assert.match(chapter.body, /First paragraph/);
  assert.equal(chapter.prev, null);
  assert.equal(chapter.next, null);
  assert.deepEqual(chapter.bookmarks, []);
  assert.deepEqual(chapter.illustrations, []);

  // Favorite toggles without bumping updated_at.
  const beforeFavorite = detail.work.updatedAt;
  const fav = await backend.request("PUT", `/api/works/${slug}/favorite`, { favorite: true });
  assert.deepEqual(fav, { ok: true, slug, favorite: true });
  const afterFavorite = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(afterFavorite.work.favorite, true);
  assert.equal(afterFavorite.work.updatedAt, beforeFavorite);
  const favList = await backend.request("GET", "/api/works?favorite=1");
  assert.equal(favList.items.length, 1);

  // Progress upsert and catalog/detail projections.
  const progress = await backend.request("PUT", `/api/progress/${workId}`, {
    chapterId: chapter.chapter.id,
    paragraphIndex: 1,
    scrollRatio: 0.4,
  });
  assert.equal(progress.ok, true);
  assert.ok(progress.updatedAt);
  const detailProgress = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(detailProgress.progress.chapterId, chapter.chapter.id);
  assert.equal(detailProgress.progress.chapterSlug, "001-opening");
  assert.equal(detailProgress.progress.paragraphIndex, 1);
  assert.equal(detailProgress.progress.scrollRatio, 0.4);
  const listProgress = await backend.request("GET", "/api/works?sort=progress");
  assert.equal(listProgress.items[0].progress.workId, workId);
  assert.equal(listProgress.items[0].progress.chapterSlug, "001-opening");

  // Bookmark create/list/update/delete + tombstones.
  const bookmark = await backend.request("POST", "/api/bookmarks", {
    workId,
    chapterId: chapter.chapter.id,
    versionId: chapter.version.id,
    kind: "place",
    paragraphIndex: 1,
    charOffset: 2,
    scrollRatio: 0.25,
    note: "keep this",
    label: "harbor",
  });
  assert.ok(bookmark.id > 0);
  assert.equal(bookmark.work_id, workId);
  assert.equal(bookmark.chapter_id, chapter.chapter.id);
  assert.equal(bookmark.kind, "place");
  assert.equal(bookmark.note, "keep this");
  assert.equal(bookmark.color, "amber");
  const chapterBookmarks = await backend.request(
    "GET",
    `/api/works/${slug}/chapters/${chapter.chapter.id}/bookmarks`,
  );
  assert.equal(chapterBookmarks.items.length, 1);
  assert.equal(chapterBookmarks.items[0].version_num, 1);
  const workBookmarks = await backend.request("GET", `/api/works/${slug}/bookmarks`);
  assert.equal(workBookmarks.items.length, 1);
  assert.equal(workBookmarks.items[0].chapterSlug, "001-opening");
  assert.equal(workBookmarks.items[0].versionNum, 1);
  const feed = await backend.request("GET", "/api/bookmarks?kind=place&q=harbor&limit=10");
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].workSlug, slug);
  assert.equal(feed.items[0].chapterTitle, "Opening");
  const highlights = await backend.request("GET", "/api/bookmarks?kind=highlight");
  assert.equal(highlights.items.length, 0);

  const patched = await backend.request("PATCH", `/api/bookmarks/${bookmark.id}`, {
    note: "updated note",
    label: "new-label",
  });
  assert.equal(patched.note, "updated note");
  assert.equal(patched.label, "new-label");

  await backend.request("DELETE", `/api/bookmarks/${bookmark.id}`);
  assert.equal(await backend.request("GET", `/api/works/${slug}/bookmarks`).then((r) => r.items.length), 0);
  const tombstones = await bridge.query({
    sql: "SELECT table_name FROM sync_tombstones WHERE table_name = 'bookmarks'",
  });
  assert.equal(tombstones.rows.length, 1);

  // Version append, conflict detection, history snapshot and rollback.
  await assert.rejects(
    () => backend.request("POST", `/api/works/${slug}/chapters/${chapter.chapter.id}/versions`, {
      body: "Edited body.",
      baseVersionId: 999999,
    }),
    (err) => err instanceof ApiError && err.status === 409 && err.code === "version_failed",
  );
  const editedBody = "Edited body.\n\nWith two paragraphs.";
  const version2 = await backend.request(
    "POST",
    `/api/works/${slug}/chapters/${chapter.chapter.id}/versions`,
    { body: editedBody, baseVersionId: chapter.version.id },
  );
  assert.equal(version2.ok, true);
  assert.equal(version2.versionNum, 2);
  assert.equal(version2.storageMode, "inline");
  const versions = await backend.request(
    "GET",
    `/api/works/${slug}/chapters/${chapter.chapter.id}/versions`,
  );
  assert.deepEqual(versions.versions.map((v) => v.versionNum), [2, 1]);
  assert.equal(versions.versions[0].isActive, true);
  assert.equal(versions.versions[1].isActive, false);
  const snapshot = await backend.request(
    "GET",
    `/api/works/${slug}/chapters/${chapter.chapter.id}/versions/1`,
  );
  assert.equal(snapshot.body, chapter.body);
  assert.equal(snapshot.version.isActive, false);
  const editedChapter = await backend.request("GET", `/api/works/${slug}/chapters/001-opening`);
  assert.equal(editedChapter.body, editedBody);
  assert.equal(editedChapter.version.versionNum, 2);

  const rolled = await backend.request(
    "POST",
    `/api/works/${slug}/chapters/${chapter.chapter.id}/rollback`,
    { versionNum: 1 },
  );
  assert.equal(rolled.ok, true);
  assert.equal(rolled.versionNum, 1);
  const rolledChapter = await backend.request("GET", `/api/works/${slug}/chapters/001-opening`);
  assert.equal(rolledChapter.body, chapter.body);
  assert.equal(rolledChapter.version.versionNum, 1);

  // PATCH work and chapter metadata.
  const renamed = await backend.request("PATCH", `/api/works/${slug}`, {
    title: "Renamed Novel",
    summary: "A summary",
  });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.slug, slug);
  const renamedDetail = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(renamedDetail.work.title, "Renamed Novel");
  assert.equal(renamedDetail.work.summary, "A summary");
  const chapterPatch = await backend.request(
    "PATCH",
    `/api/works/${slug}/chapters/${chapter.chapter.id}`,
    { title: "Renamed Opening" },
  );
  assert.equal(chapterPatch.ok, true);
  const newChapterSlug = chapterPatch.chapter.slug;
  assert.notEqual(newChapterSlug, "001-opening");
  const afterChapter = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(afterChapter.chapters[0].title, "Renamed Opening");
  assert.equal(afterChapter.chapters[0].slug, newChapterSlug);

  // Errors: 404 work/chapter/bookmark, 400 validation, 501 server-only.
  await assert.rejects(
    () => backend.request("GET", "/api/works/nope"),
    (err) => err instanceof ApiError && err.status === 404 && err.code === "not_found",
  );
  await assert.rejects(
    () => backend.request("POST", "/api/bookmarks", {
      workId,
      chapterId: chapter.chapter.id,
      kind: "highlight",
      paragraphIndex: 0,
    }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "bad_body",
  );
  await assert.rejects(
    () => backend.request("DELETE", "/api/bookmarks/999999"),
    (err) => err instanceof ApiError && err.status === 404 && err.code === "not_found",
  );
  for (const [method, path] of [
    ["POST", `/api/works/${slug}/cover`],
    ["POST", `/api/works/${slug}/ai/suggest`],
    ["GET", "/api/ai/covers/missing"],
    ["POST", `/api/works/${slug}/follow`],
    ["POST", "/api/import/url"],
    ["POST", "/api/import/toc"],
    ["POST", `/api/works/${slug}/chapters/${chapter.chapter.id}/illustrations`],
  ]) {
    await assert.rejects(
      () => backend.request(method, path, {}),
      (err) =>
        err instanceof ApiError && err.status === 501 && err.code === "unsupported_in_app" && /connected server/.test(err.message),
      `${method} ${path} is server-only`,
    );
  }

  // Deleting the work cascades rows and records tombstones before hard delete.
  await backend.request("DELETE", `/api/works/${slug}`);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM works"), 0);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM chapters"), 0);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM chapter_versions"), 0);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM reading_progress"), 0);
  const workTombstones = await bridge.query({
    sql: "SELECT DISTINCT table_name FROM sync_tombstones ORDER BY table_name",
  });
  const names = workTombstones.rows.map((r) => r.table_name);
  for (const table of ["works", "chapters", "chapter_versions", "reading_progress"]) {
    assert.ok(names.includes(table), `${table} tombstone recorded`);
  }
});

test("local backend: tags, aliases, merge, delete works by tag and taxonomy", { skip }, async () => {
  const { backend } = setup();
  const a = await createDemo(backend, { title: "Tag Nova", tags: ["alpha", "beta"], chapter: undefined });
  const b = await createDemo(backend, { title: "Tag Orbit", tags: ["beta"], chapter: undefined });
  const slugA = a.work.slug;
  const slugB = b.work.slug;

  const createdTag = await backend.request("POST", "/api/tags", { name: "Gamma", category: "genre" });
  assert.deepEqual(createdTag, { ok: true, name: "gamma", category: "genre" });

  const renamedTag = await backend.request("PATCH", "/api/tags", { from: "alpha", to: "delta" });
  assert.deepEqual(renamedTag, { ok: true, name: "delta", merged: false, moves: 0 });
  let detailA = await backend.request("GET", `/api/works/${slugA}`);
  assert.deepEqual(detailA.tags, ["beta", "delta"]);

  const alias = await backend.request("POST", "/api/tags/aliases", { alias: "old-beta", tag: "beta" });
  assert.deepEqual(alias, { ok: true, alias: "old-beta", tag: "beta" });
  const setTags = await backend.request("PUT", `/api/works/${slugA}/tags`, { tags: ["old-beta"] });
  assert.deepEqual(setTags, { ok: true, tags: ["beta"] });
  detailA = await backend.request("GET", `/api/works/${slugA}`);
  assert.deepEqual(detailA.tags, ["beta"]);

  const merged = await backend.request("POST", "/api/tags/merge", {
    from: ["beta", "gamma"],
    to: "combined",
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.name, "combined");
  assert.equal(merged.sources, 2);
  const taxonomy = await backend.request("GET", "/api/taxonomy");
  const combined = taxonomy.tags.find((tag) => tag.name === "combined");
  assert.ok(combined);
  assert.equal(combined.count, 2);
  assert.ok(combined.aliases.includes("beta"));
  assert.ok(combined.aliases.includes("gamma"));

  const removedAlias = await backend.request("DELETE", "/api/tags/aliases?alias=beta");
  assert.deepEqual(removedAlias, { ok: true, alias: "beta" });

  await assert.rejects(
    () => backend.request("DELETE", "/api/tags?name=combined"),
    (err) => err instanceof ApiError && err.status === 409 && err.code === "tag_in_use",
  );
  const forced = await backend.request("DELETE", "/api/tags?name=combined&force=1");
  assert.equal(forced.ok, true);
  assert.equal(forced.name, "combined");
  assert.equal(forced.usage, 2);

  const doomed = await createDemo(backend, { title: "Doomed One", tags: ["doomed"], chapter: undefined });
  const sweep = await backend.request("DELETE", "/api/tags/works?name=doomed");
  assert.deepEqual(sweep, { ok: true, name: "doomed", deleted: 1, slugs: [doomed.work.slug] });
  await assert.rejects(
    () => backend.request("GET", `/api/works/${doomed.work.slug}`),
    (err) => err instanceof ApiError && err.status === 404,
  );
  detailA = await backend.request("GET", `/api/works/${slugA}`);
  assert.ok(detailA.work.id > 0);
  assert.ok(slugB);
});

test("local backend: import, search fallback with pagination, short chapters", { skip }, async () => {
  const { bridge, backend } = setup();
  const imported = await backend.request("POST", "/api/import", {
    mode: "new",
    work: { title: "Imported Book", author: "Importer", kind: "novel", status: "ongoing", tags: ["saga"] },
    chapters: [
      { title: "One", body: "A needle appears in the first chapter." },
      { title: "Two", body: "Another needle hides in the second chapter." },
    ],
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.chapters, 2);
  assert.equal(imported.cover, false);
  assert.equal(imported.work.slug, "imported-book");
  const slug = imported.work.slug;
  const detail = await backend.request("GET", `/api/works/${slug}`);
  assert.deepEqual(detail.chapters.map((c) => c.title), ["One", "Two"]);
  assert.deepEqual(detail.tags, ["saga"]);

  const appended = await backend.request("POST", "/api/import", {
    mode: "append",
    targetSlug: slug,
    chapters: [{ title: "Three", body: "The third needle arrives." }],
  });
  assert.equal(appended.ok, true);
  assert.equal(appended.chapters, 1);
  const afterAppend = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(afterAppend.chapters.length, 3);
  assert.equal(afterAppend.chapters[2].chapterNumber, 3);

  await assert.rejects(
    () => backend.request("POST", "/api/import", { mode: "new", work: { title: "Empty" }, chapters: [] }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "import_failed",
  );
  await assert.rejects(
    () => backend.request("POST", "/api/import", { mode: "append", chapters: [{ body: "x" }] }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "import_failed",
  );
  const tooMany = Array.from({ length: 201 }, (_, i) => ({ title: `C${i + 1}`, body: "some text" }));
  await assert.rejects(
    () => backend.request("POST", "/api/import", { mode: "new", work: { title: "Too Many" }, chapters: tooMany }),
    (err) => err instanceof ApiError && err.status === 413 && err.code === "import_failed",
  );
  await assert.rejects(
    () => backend.request("POST", "/api/import", {
      mode: "new",
      work: { title: "Too Large" },
      chapters: [{ title: "Big", body: "a".repeat(1_500_001) }],
    }),
    (err) => err instanceof ApiError && err.status === 413 && err.code === "import_failed",
  );

  // Search uses the LIKE fallback (no FTS table) and paginates with a cursor.
  const page1 = await backend.request("GET", "/api/search?q=needle&limit=2");
  assert.equal(page1.query, "needle");
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);
  for (const hit of page1.items) {
    assert.equal(hit.workSlug, slug);
    assert.equal(hit.workTitle, "Imported Book");
    assert.match(hit.snippet, /<mark>needle<\/mark>/);
    assert.ok(hit.chapterId > 0);
    assert.ok(hit.versionId > 0);
  }
  const page2 = await backend.request(
    "GET",
    `/api/search?q=needle&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
  );
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextCursor, null);
  await assert.rejects(
    () => backend.request("GET", "/api/search?q=needle&cursor=bogus"),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "bad_cursor",
  );
  const shortQuery = await backend.request("GET", "/api/search?q=ne");
  assert.equal(shortQuery.items.length, 3);
  const quoteOnly = await backend.request("GET", "/api/search?q=%22");
  assert.equal(quoteOnly.items.length, 0);
  assert.deepEqual(await backend.request("GET", "/api/search?q="), {
    items: [],
    nextCursor: null,
    total: 0,
  });
  await assert.rejects(
    () => backend.request("GET", `/api/search?q=${"x".repeat(201)}`),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "query_too_long",
  );

  const short = await backend.request("GET", "/api/chapters/short?min=10000&limit=10");
  assert.equal(short.totalChapters, 3);
  assert.equal(short.works.length, 1);
  assert.equal(short.works[0].chapters.length, 3);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM chapters WHERE active_version_id IS NOT NULL"), 3);
});

test("local backend: split, combine, reorder and bulk chapter delete", { skip }, async () => {
  const { bridge, backend } = setup();
  const created = await backend.request("POST", "/api/works", {
    title: "Edit Novel",
    chapter: { title: "One", body: "First part.\n\nSecond part.\n\nThird part." },
  });
  const slug = created.work.slug;
  const workId = created.work.id;
  let detail = await backend.request("GET", `/api/works/${slug}`);
  const first = detail.chapters[0];
  const firstChapter = await backend.request("GET", `/api/works/${slug}/chapters/${first.slug}`);

  // Split at the start of the second paragraph.
  const offset = firstChapter.body.indexOf("Second part.");
  const split = await backend.request(
    "POST",
    `/api/works/${slug}/chapters/${first.id}/split`,
    {
      atOffset: offset,
      atParagraph: 1,
      title: "Part Two",
      baseVersionId: firstChapter.version.id,
    },
  );
  assert.equal(split.ok, true);
  assert.equal(split.chapter.id, first.id);
  assert.equal(split.created.title, "Part Two");
  detail = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(detail.chapters.length, 2);
  const firstHalf = await backend.request("GET", `/api/works/${slug}/chapters/${first.slug}`);
  const secondHalf = await backend.request("GET", `/api/works/${slug}/chapters/${split.created.slug}`);
  assert.equal(firstHalf.body, "First part.");
  assert.equal(secondHalf.body, "Second part.\n\nThird part.");
  assert.equal(firstHalf.next.slug, split.created.slug);
  assert.equal(secondHalf.prev.slug, first.slug);

  // Reorder: put the new chapter first.
  const reordered = await backend.request("POST", `/api/works/${slug}/chapters/reorder`, {
    chapters: [
      { id: split.created.id, volumeNum: 1 },
      { id: first.id, volumeNum: 1 },
    ],
  });
  assert.equal(reordered.ok, true);
  assert.deepEqual(reordered.chapters.map((c) => c.id), [split.created.id, first.id]);
  assert.deepEqual(reordered.chapters.map((c) => c.chapterNumber), [1, 2]);
  detail = await backend.request("GET", `/api/works/${slug}`);
  assert.deepEqual(detail.chapters.map((c) => c.id), [split.created.id, first.id]);

  // Combine back into the earliest chapter of the volume.
  const combine = await backend.request("POST", `/api/works/${slug}/chapters/combine`, {
    ids: [first.id, split.created.id],
  });
  assert.equal(combine.ok, true);
  assert.equal(combine.combined, 2);
  assert.equal(combine.chapter.id, split.created.id);
  assert.deepEqual(combine.removed, [first.id]);
  detail = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(detail.chapters.length, 1);
  assert.equal(detail.chapters[0].id, split.created.id);
  const combined = await backend.request("GET", `/api/works/${slug}/chapters/${split.created.slug}`);
  assert.match(combined.body, /Second part\./);
  assert.match(combined.body, /First part\./);
  assert.equal(combined.version.sourceFilename, "web:combine");
  assert.equal(combined.version.versionNum, 2);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM chapters WHERE id = ?", first.id), 0);
  const combineTombstone = await bridge.query({
    sql: "SELECT table_name FROM sync_tombstones WHERE table_name = 'chapters'",
  });
  assert.ok(combineTombstone.rows.length >= 1);

  // Add two chapters, reorder rejected on partial list, bulk delete.
  const added1 = await backend.request("POST", `/api/works/${slug}/chapters`, {
    title: "Four",
    body: "Fourth chapter.",
  });
  const added2 = await backend.request("POST", `/api/works/${slug}/chapters`, {
    title: "Five",
    body: "Fifth chapter.",
  });
  assert.equal(added1.ok, true);
  assert.equal(added2.chapter.chapterNumber, 3);
  await assert.rejects(
    () => backend.request("POST", `/api/works/${slug}/chapters/reorder`, {
      chapters: [{ id: split.created.id, volumeNum: 1 }],
    }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "chapter_reorder_failed",
  );
  const deleted = await backend.request("POST", `/api/works/${slug}/chapters/delete`, {
    ids: [added1.chapter.id, added2.chapter.id],
  });
  assert.deepEqual(deleted, { ok: true, deleted: 2 });
  detail = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(detail.chapters.length, 1);
  assert.ok(detail.chapters[0].id === split.created.id);
  assert.equal(await count(bridge, "SELECT COUNT(*) FROM chapter_versions WHERE chapter_id = ?", added1.chapter.id), 0);
  await assert.rejects(
    () => backend.request("POST", `/api/works/${slug}/chapters/delete`, { ids: [] }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "chapter_delete_failed",
  );
  await assert.rejects(
    () => backend.request("POST", `/api/works/${slug}/chapters/delete`, { ids: [999999] }),
    (err) => err instanceof ApiError && err.status === 404 && err.code === "chapter_delete_failed",
  );
  assert.ok(workId > 0);
});

test("local backend: transport replays queue entries without fetch", { skip }, async () => {
  const { backend } = setup();
  const created = await createDemo(backend);
  const slug = created.work.slug;
  const detail = await backend.request("GET", `/api/works/${slug}`);
  const chapterId = detail.chapters[0].id;
  const workId = created.work.id;

  const okRes = await backend.transport(`/api/progress/${workId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chapterId, paragraphIndex: 2, scrollRatio: 0.75 }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.ok, true);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  const after = await backend.request("GET", `/api/works/${slug}`);
  assert.equal(after.progress.paragraphIndex, 2);
  assert.equal(after.progress.scrollRatio, 0.75);

  const missing = await backend.transport("/api/bookmarks/999999", {
    method: "PATCH",
    body: JSON.stringify({ note: "n" }),
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.ok, false);
  const missingBody = await missing.json();
  assert.equal(missingBody.error.message, "Bookmark not found");

  const badJson = await backend.transport("/api/progress/1", {
    method: "PUT",
    body: "{not json",
  });
  assert.equal(badJson.status, 400);

  // Through queue.js itself: one accepted progress write, one 404 dropped.
  const memory = new Map();
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  };
  try {
    queue.setTransport(backend.transport);
    queue.enqueue("PATCH", "/api/bookmarks/424242", { note: "gone" });
    queue.enqueue("PUT", `/api/progress/${workId}`, {
      chapterId,
      paragraphIndex: 0,
      scrollRatio: 0.1,
    });
    const sent = await queue.flushQueue();
    assert.equal(sent, 1, "the 404 entry is dropped and the progress entry succeeds");
    assert.equal(queue.getQueue().length, 0);
    const replayed = await backend.request("GET", `/api/works/${slug}`);
    assert.equal(replayed.progress.scrollRatio, 0.1);
  } finally {
    delete globalThis.localStorage;
  }
});

test("data seam: app-mode selects the local backend only when a bridge exists", { skip }, async () => {
  const hadApp = Object.prototype.hasOwnProperty.call(globalThis, "LIBRARY_APP");
  const oldApp = globalThis.LIBRARY_APP;
  const hadBridge = Object.prototype.hasOwnProperty.call(globalThis, "LIBRARY_SQLITE_BRIDGE");
  const oldBridge = globalThis.LIBRARY_SQLITE_BRIDGE;
  try {
    globalThis.LIBRARY_APP = true;
    const bridge = new MockSQLiteBridge();
    globalThis.LIBRARY_SQLITE_BRIDGE = bridge;
    const localSeam = await import(`../../src/ui/lib/data/index.js?app-local=${Date.now()}`);
    const local = localSeam.getDataSource();
    assert.notEqual(local, worker.workerBackend);
    assert.equal(typeof local.transport, "function");
    const health = await local.request("GET", "/api/health");
    assert.equal(health.ok, true);
    assert.equal(bridge.openCount, 1);

    delete globalThis.LIBRARY_SQLITE_BRIDGE;
    const workerSeam = await import(`../../src/ui/lib/data/index.js?app-no-bridge=${Date.now()}`);
    assert.equal(workerSeam.getDataSource(), worker.workerBackend);
  } finally {
    if (hadApp) globalThis.LIBRARY_APP = oldApp;
    else delete globalThis.LIBRARY_APP;
    if (hadBridge) globalThis.LIBRARY_SQLITE_BRIDGE = oldBridge;
    else delete globalThis.LIBRARY_SQLITE_BRIDGE;
  }
});
