import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest } from "./harness.mjs";

const json = (res) => res.json();

/** Create a work with one chapter, a bookmark, and reading progress through the API. */
async function populate(w, title = "Sync Novel") {
  const created = await json(
    await jsonRequest(w.fetch, "/api/works", {
      method: "POST",
      body: {
        title,
        author: "A. Writer",
        chapter: { title: "Opening", body: "# Opening\n\nFirst paragraph for sync.\n\nSecond paragraph." },
      },
    }),
  );
  assert.equal(created.work.id > 0, true);
  const workId = created.work.id;

  const chapters = await json(await w.fetch(`/api/works/${encodeURIComponent(created.work.slug)}`));
  const chapter = chapters.chapters[0];
  const detail = await json(
    await w.fetch(
      `/api/works/${encodeURIComponent(created.work.slug)}/chapters/${encodeURIComponent(chapter.slug)}`,
    ),
  );
  const versionId = detail.version.id;

  const bookmarkRes = await json(
    await jsonRequest(w.fetch, "/api/bookmarks", {
      method: "POST",
      body: {
        workId,
        chapterId: chapter.id,
        versionId,
        kind: "place",
        paragraphIndex: 1,
        charOffset: 0,
        scrollRatio: 0.2,
      },
    }),
  );
  assert.equal(bookmarkRes.id > 0, true);

  const progressRes = await json(
    await jsonRequest(w.fetch, `/api/progress/${workId}`, {
      method: "PUT",
      body: { chapterId: chapter.id, paragraphIndex: 1, scrollRatio: 0.3 },
    }),
  );
  assert.equal(progressRes.ok, true);

  return { slug: created.work.slug, workId, chapterId: chapter.id, versionId, bookmarkId: bookmarkRes.id };
}

test("every worker-created row gets a unique non-null sync_uid", async () => {
  const w = await createWorker();
  try {
    const a = await populate(w, "First Sync Novel");
    const b = await populate(w, "Second Sync Novel");

    for (const table of ["works", "chapters", "chapter_versions", "bookmarks", "reading_progress"]) {
      const { results } = await w.db.prepare(`SELECT sync_uid FROM ${table}`).all();
      assert.equal(results.length >= 2, true, `${table} has rows`);
      for (const row of results) {
        assert.equal(typeof row.sync_uid, "string", `${table}.sync_uid is set`);
        assert.ok(row.sync_uid.length > 0, `${table}.sync_uid is non-empty`);
      }
      assert.equal(new Set(results.map((row) => row.sync_uid)).size, results.length, `${table} uids are unique`);
    }

    const workRow = await w.db
      .prepare(`SELECT sync_uid FROM works WHERE slug IN (?, ?) ORDER BY id`)
      .bind(a.slug, b.slug)
      .all();
    assert.equal(workRow.results.length, 2);
    assert.notEqual(workRow.results[0].sync_uid, workRow.results[1].sync_uid);
  } finally {
    await w.dispose();
  }
});

test("partial unique indexes reject duplicate uids but allow many NULLs", async () => {
  const w = await createWorker();
  try {
    const now = new Date().toISOString();
    await w.db
      .prepare(
        `INSERT INTO works (slug, title, created_at, updated_at, sync_uid)
         VALUES ('null-one', 'Null One', ?, ?, NULL), ('null-two', 'Null Two', ?, ?, NULL)`,
      )
      .bind(now, now, now, now)
      .run();

    await w.db
      .prepare(
        `INSERT INTO works (slug, title, created_at, updated_at, sync_uid)
         VALUES ('dup-one', 'Dup One', ?, ?, ?)`,
      )
      .bind(now, now, "duplicate-sync-uid")
      .run();

    await assert.rejects(
      w.db
        .prepare(
          `INSERT INTO works (slug, title, created_at, updated_at, sync_uid)
           VALUES ('dup-two', 'Dup Two', ?, ?, ?)`,
        )
        .bind(now, now, "duplicate-sync-uid")
        .run(),
      /UNIQUE|unique|constraint/i,
    );

    const row = await w.db.prepare(`SELECT sync_uid FROM works WHERE slug = 'dup-one'`).first();
    assert.equal(row.sync_uid, "duplicate-sync-uid");
  } finally {
    await w.dispose();
  }
});

test("deleting a bookmark records a tombstone for its sync_uid", async () => {
  const w = await createWorker();
  try {
    const p = await populate(w, "Bookmark Tombstone");
    const before = await w.db.prepare(`SELECT sync_uid FROM bookmarks WHERE id = ?`).bind(p.bookmarkId).first();

    const res = await w.fetch(`/api/bookmarks/${p.bookmarkId}`, { method: "DELETE" });
    assert.equal(res.status, 200);

    const tombstone = await w.db
      .prepare(`SELECT sync_uid, table_name, deleted_at FROM sync_tombstones WHERE sync_uid = ?`)
      .bind(before.sync_uid)
      .first();
    assert.ok(tombstone, "tombstone exists for deleted bookmark");
    assert.equal(tombstone.table_name, "bookmarks");
    assert.ok(tombstone.deleted_at);
    assert.equal(await w.db.prepare(`SELECT id FROM bookmarks WHERE id = ?`).bind(p.bookmarkId).first(), null);
  } finally {
    await w.dispose();
  }
});

test("deleting a chapter and a work tombstones every syncable row they remove", async () => {
  const w = await createWorker();
  try {
    const p = await populate(w, "Cascade Tombstone");
    const expected = await w.db
      .prepare(
        `SELECT 'works' AS table_name, sync_uid FROM works WHERE id = ?
         UNION ALL SELECT 'chapters', sync_uid FROM chapters WHERE work_id = ?
         UNION ALL SELECT 'chapter_versions', sync_uid FROM chapter_versions
                     WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)
         UNION ALL SELECT 'bookmarks', sync_uid FROM bookmarks WHERE work_id = ?
         UNION ALL SELECT 'reading_progress', sync_uid FROM reading_progress WHERE work_id = ?`,
      )
      .bind(p.workId, p.workId, p.workId, p.workId, p.workId)
      .all();
    assert.ok(expected.results.length >= 5);
    assert.ok(expected.results.every((row) => typeof row.sync_uid === "string"));

    const res = await w.fetch(`/api/works/${encodeURIComponent(p.slug)}`, { method: "DELETE" });
    assert.equal(res.status, 200);

    const tombstones = await w.db
      .prepare(`SELECT sync_uid, table_name FROM sync_tombstones ORDER BY table_name`)
      .all();
    const recorded = new Set(tombstones.results.map((row) => `${row.table_name}:${row.sync_uid}`));
    for (const row of expected.results) {
      assert.ok(recorded.has(`${row.table_name}:${row.sync_uid}`), `${row.table_name} tombstone recorded`);
    }
  } finally {
    await w.dispose();
  }
});

test("PATCH and progress writes advance updated_at", async () => {
  const w = await createWorker();
  try {
    const p = await populate(w, "Advancing Clock");
    const old = "2020-01-01T00:00:00.000Z";

    await w.db.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(old, p.workId).run();
    const workPatch = await jsonRequest(w.fetch, `/api/works/${encodeURIComponent(p.slug)}`, {
      method: "PATCH",
      body: { title: "Advancing Clock Renamed" },
    });
    assert.equal(workPatch.status, 200);
    const workRow = await w.db.prepare(`SELECT updated_at FROM works WHERE id = ?`).bind(p.workId).first();
    assert.ok(workRow.updated_at > old, "works.updated_at advances on PATCH");

    await w.db.prepare(`UPDATE chapters SET updated_at = ? WHERE id = ?`).bind(old, p.chapterId).run();
    const chapterPatch = await jsonRequest(
      w.fetch,
      `/api/works/${encodeURIComponent(p.slug)}/chapters/${p.chapterId}`,
      { method: "PATCH", body: { title: "Renamed Chapter" } },
    );
    assert.equal(chapterPatch.status, 200);
    const chapterRow = await w.db.prepare(`SELECT updated_at FROM chapters WHERE id = ?`).bind(p.chapterId).first();
    assert.ok(chapterRow.updated_at > old, "chapters.updated_at advances on PATCH");

    await w.db.prepare(`UPDATE bookmarks SET updated_at = ? WHERE id = ?`).bind(old, p.bookmarkId).run();
    const bookmarkPatch = await jsonRequest(w.fetch, `/api/bookmarks/${p.bookmarkId}`, {
      method: "PATCH",
      body: { note: "updated note" },
    });
    assert.equal(bookmarkPatch.status, 200);
    const bookmarkRow = await w.db.prepare(`SELECT updated_at FROM bookmarks WHERE id = ?`).bind(p.bookmarkId).first();
    assert.ok(bookmarkRow.updated_at > old, "bookmarks.updated_at advances on PATCH");

    await w.db.prepare(`UPDATE reading_progress SET updated_at = ? WHERE work_id = ?`).bind(old, p.workId).run();
    const progressPut = await jsonRequest(w.fetch, `/api/progress/${p.workId}`, {
      method: "PUT",
      body: { chapterId: p.chapterId, paragraphIndex: 0, scrollRatio: 0.5 },
    });
    assert.equal(progressPut.status, 200);
    const progressRow = await w.db
      .prepare(`SELECT updated_at FROM reading_progress WHERE work_id = ?`)
      .bind(p.workId)
      .first();
    assert.ok(progressRow.updated_at > old, "reading_progress.updated_at advances on PUT");
  } finally {
    await w.dispose();
  }
});

test("combine tombstones the absorbed chapters, versions, bookmarks and progress", async () => {
  const w = await createWorker();
  try {
    const created = await json(
      await jsonRequest(w.fetch, "/api/works", {
        method: "POST",
        body: {
          title: "Combine Tombstone",
          chapter: { title: "One", body: "First chapter body." },
        },
      }),
    );
    const slug = created.work.slug;
    const workId = created.work.id;
    const two = await json(
      await jsonRequest(w.fetch, `/api/works/${encodeURIComponent(slug)}/chapters`, {
        method: "POST",
        body: { title: "Two", body: "Second chapter body." },
      }),
    );
    const detail = await json(await w.fetch(`/api/works/${encodeURIComponent(slug)}`));
    const first = detail.chapters[0];
    const second = detail.chapters[1];

    await jsonRequest(w.fetch, "/api/bookmarks", {
      method: "POST",
      body: {
        workId,
        chapterId: second.id,
        versionId: two.version.id,
        kind: "place",
        paragraphIndex: 0,
        charOffset: 0,
        scrollRatio: 0,
      },
    });
    await jsonRequest(w.fetch, `/api/progress/${workId}`, {
      method: "PUT",
      body: { chapterId: second.id, paragraphIndex: 0, scrollRatio: 0.1 },
    });

    const before = await w.db
      .prepare(
        `SELECT 'chapters' AS table_name, sync_uid FROM chapters WHERE id = ?
         UNION ALL SELECT 'chapter_versions', sync_uid FROM chapter_versions WHERE chapter_id = ?
         UNION ALL SELECT 'bookmarks', sync_uid FROM bookmarks WHERE chapter_id = ?
         UNION ALL SELECT 'reading_progress', sync_uid FROM reading_progress WHERE chapter_id = ?`,
      )
      .bind(second.id, second.id, second.id, second.id)
      .all();
    assert.equal(before.results.length, 4);

    const combined = await jsonRequest(w.fetch, `/api/works/${encodeURIComponent(slug)}/chapters/combine`, {
      method: "POST",
      body: { ids: [first.id, second.id] },
    });
    assert.equal(combined.status, 200);

    const tombstones = await w.db.prepare(`SELECT sync_uid, table_name FROM sync_tombstones`).all();
    const recorded = new Set(tombstones.results.map((row) => `${row.table_name}:${row.sync_uid}`));
    for (const row of before.results) {
      assert.ok(recorded.has(`${row.table_name}:${row.sync_uid}`), `${row.table_name} tombstone recorded`);
    }
  } finally {
    await w.dispose();
  }
});
