import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, seedBookmark, seedWork } from "./harness.mjs";
import { accessPayload, jwksResponse, makeKeypair, signJwt } from "./jwt.mjs";

const TEAM = "test-team.cloudflareaccess.com";

async function withWorker(fn, opts = {}) {
  const w = await createWorker(opts);
  try {
    await fn(w);
  } finally {
    await w.dispose();
  }
}

const CH1 = "# First\n\nHello world. The distinctive phrase lives in paragraph one.\n\nSecond paragraph here.";
const CH2 = "# Second\n\nAnother chapter. The distinctive phrase repeats here too.\n\nLast paragraph.";

test("catalog: filters, tags, progress, and keyset pagination", async () => {
  await withWorker(async (w) => {
    const a = await seedWork(w.db, {
      slug: "alpha",
      title: "Alpha Novel",
      kind: "novel",
      tags: ["fantasy"],
      collections: ["series-a"],
      progress: { chapterIndex: 0, paragraphIndex: 1, scrollRatio: 0.4 },
      chapters: [{ slug: "001-a", title: "A", body: CH1 }],
    });
    await seedWork(w.db, {
      slug: "beta-article",
      title: "Beta Article",
      kind: "article",
      status: "oneshot",
      tags: ["science"],
      chapters: [{ slug: "001-b", title: "B", body: CH2 }],
    });
    await seedWork(w.db, {
      slug: "gamma-note",
      title: "Gamma Note",
      kind: "note",
      status: "oneshot",
      tags: ["science"],
      chapters: [{ slug: "001-c", title: "C", body: "A note." }],
    });
    void a;

    const all = await (await w.fetch("/api/works?limit=2&sort=id")).json();
    assert.equal(all.items.length, 2);
    assert.ok(all.nextCursor, "expected a next cursor");
    assert.equal(all.items[0].slug, "alpha");
    assert.deepEqual(all.items[0].tags, ["fantasy"]);
    assert.equal(all.items[0].progress.chapterSlug, "001-a");
    assert.equal(all.items[0].progress.scrollRatio, 0.4);

    const page2 = await (await w.fetch(`/api/works?limit=2&sort=id&cursor=${encodeURIComponent(all.nextCursor)}`)).json();
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].slug, "gamma-note");
    assert.equal(page2.nextCursor, null);
    assert.equal(new Set([...all.items, ...page2.items].map((x) => x.slug)).size, 3);

    const novels = await (await w.fetch("/api/works?kind=novel")).json();
    assert.deepEqual(novels.items.map((x) => x.slug), ["alpha"]);
    const tag = await (await w.fetch("/api/works?tag=science")).json();
    assert.deepEqual(tag.items.map((x) => x.slug).sort(), ["beta-article", "gamma-note"]);
    const collection = await (await w.fetch("/api/works?collection=series-a")).json();
    assert.deepEqual(collection.items.map((x) => x.slug), ["alpha"]);
    const q = await (await w.fetch("/api/works?q=Gamma")).json();
    assert.deepEqual(q.items.map((x) => x.slug), ["gamma-note"]);
    const badCursor = await w.fetch("/api/works?cursor=not-a-cursor");
    assert.equal(badCursor.status, 400);
  });
});

test("catalog can sort by most recently updated with keyset pagination", async () => {
  await withWorker(async (w) => {
    await seedWork(w.db, { slug: "old", title: "Old", chapters: [{ slug: "001-a", title: "A", body: "Body." }] });
    await seedWork(w.db, { slug: "new", title: "New", chapters: [{ slug: "001-a", title: "A", body: "Body." }] });
    await w.db.prepare(`UPDATE works SET updated_at = '2020-01-01T00:00:00.000Z' WHERE slug='old'`).run();
    await w.db.prepare(`UPDATE works SET updated_at = '2026-01-01T00:00:00.000Z' WHERE slug='new'`).run();
    const first = await (await w.fetch("/api/works?sort=updated&limit=1")).json();
    assert.equal(first.items[0].slug, "new");
    const second = await (await w.fetch(`/api/works?sort=updated&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
    assert.equal(second.items[0].slug, "old");
  });
});

test("work PATCH renames the slug: FTS follows, old slug 404s, collisions and empty slugs fail", async () => {
  await withWorker(async (w) => {
    await seedWork(w.db, {
      slug: "old-slug",
      title: "Old",
      chapters: [{ slug: "001-a", title: "A", body: "A body with uniquetoken in it." }],
    });
    await seedWork(w.db, { slug: "taken", title: "Taken", chapters: [{ slug: "001-a", title: "A", body: "Other." }] });

    const patch = (slug, body) =>
      w.fetch(`/api/works/${slug}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // A noisy typed slug is normalised server-side, like a derived one.
    const renamed = await patch("old-slug", { slug: "New Slug!" });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).slug, "new-slug");

    assert.equal((await w.fetch("/api/works/old-slug")).status, 404);
    const detail = await (await w.fetch("/api/works/new-slug")).json();
    assert.equal(detail.work.slug, "new-slug");

    // Search joins on the FTS row's work_slug, so a hit under the new slug
    // proves the denormalised rows moved with the rename.
    const hits = await (await w.fetch("/api/search?q=uniquetoken")).json();
    assert.equal(hits.items.length, 1);
    assert.equal(hits.items[0].workSlug, "new-slug");

    assert.equal((await patch("new-slug", { slug: "taken" })).status, 409);
    assert.equal((await patch("new-slug", { slug: "  " })).status, 400);

    // Renaming and retagging in one patch applies the tags under the new slug.
    const again = await patch("new-slug", { slug: "final-slug", tags: ["renamed"] });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).slug, "final-slug");
    const retagged = await (await w.fetch("/api/works/final-slug")).json();
    assert.deepEqual(retagged.tags, ["renamed"]);
  });
});

test("taxonomy returns tag and collection counts", async () => {
  await withWorker(async (w) => {
    await seedWork(w.db, {
      slug: "tax-a",
      title: "Tax A",
      tags: ["fantasy", "long"],
      collections: ["series-one"],
      chapters: [{ slug: "001-a", title: "A", body: "Body." }],
    });
    await seedWork(w.db, {
      slug: "tax-b",
      title: "Tax B",
      tags: ["fantasy"],
      chapters: [{ slug: "001-b", title: "B", body: "Body." }],
    });
    const data = await (await w.fetch("/api/taxonomy")).json();
    const fantasy = data.tags.find((t) => t.name === "fantasy");
    assert.equal(fantasy.count, 2);
    assert.equal(data.tags.find((t) => t.name === "long").count, 1);
    assert.equal(data.collections[0].slug, "series-one");
    assert.equal(data.collections[0].count, 1);
  });
});

test("catalog can sort by recent progress with keyset pagination", async () => {
  await withWorker(async (w) => {
    for (let i = 1; i <= 5; i++) {
      await seedWork(w.db, {
        slug: `w${i}`,
        title: `Work ${i}`,
        chapters: [{ slug: "001-a", title: "A", body: `Body ${i}.` }],
        progress: i === 2 ? { chapterIndex: 0, paragraphIndex: 0, scrollRatio: 0.1 } : null,
      });
    }
    // Make w2 the most recently read; then w4.
    await w.db.prepare(`UPDATE reading_progress SET updated_at = '2026-05-01T00:00:00.000Z' WHERE work_id = 2`).run();
    await w.db.prepare(
      `INSERT INTO reading_progress (work_id, chapter_id, paragraph_index, scroll_ratio, updated_at)
       SELECT 4, id, 0, 0.3, '2026-06-01T00:00:00.000Z' FROM chapters WHERE work_id = 4 LIMIT 1`,
    ).run();

    const res = await (await w.fetch("/api/works?sort=progress&limit=1")).json();
    assert.equal(res.items[0].slug, "w4");
    assert.ok(res.nextCursor);
    const res2 = await (await w.fetch(`/api/works?sort=progress&limit=1&cursor=${encodeURIComponent(res.nextCursor)}`)).json();
    assert.equal(res2.items[0].slug, "w2");
    const seen = new Set([res.items[0].slug, res2.items[0].slug]);
    assert.equal(seen.size, 2);
  });
});

test("work detail returns ordered TOC without body text", async () => {
  await withWorker(async (w) => {
    await seedWork(w.db, {
      slug: "multi",
      title: "Multi",
      chapters: [
        { slug: "002-second", title: "Second", number: 2, body: CH2 },
        { slug: "001-first", title: "First", number: 1, body: CH1 },
        { slug: "003-third", title: "Third", number: 3, body: "Third body." },
      ],
    });
    const res = await w.fetch("/api/works/multi");
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.chapters.map((c) => c.slug), ["001-first", "002-second", "003-third"]);
    assert.ok(!JSON.stringify(data).includes("distinctive phrase"));
    assert.equal(data.work.title, "Multi");

    const missing = await w.fetch("/api/works/nope");
    assert.equal(missing.status, 404);
  });
});

// ---- The new-chapters badge -------------------------------------------------
//
// `newChapters` is a timestamp comparison, so these tests pin the clock instead
// of trusting the harness's `now`: ch1 landed on the 1st, ch2 on the 5th, and
// the reader stopped on the 3rd — exactly one chapter is new.

const LANDED_FIRST = "2026-01-01T00:00:00.000Z";
const LANDED_LATER = "2026-01-05T00:00:00.000Z";
const READ_BETWEEN = "2026-01-03T00:00:00.000Z";

/** A two-chapter work whose first versions landed a LANDED_* apart. */
async function seedSerialWork(db, slug) {
  const seeded = await seedWork(db, {
    slug,
    title: `Serial ${slug}`,
    chapters: [
      { slug: "001-one", title: "One", body: "First chapter body." },
      { slug: "002-two", title: "Two", number: 2, body: "Second chapter body." },
    ],
  });
  await db
    .prepare(`UPDATE chapter_versions SET created_at = ? WHERE chapter_id = ?`)
    .bind(LANDED_FIRST, seeded.chapters[0].id)
    .run();
  await db
    .prepare(`UPDATE chapter_versions SET created_at = ? WHERE chapter_id = ?`)
    .bind(LANDED_LATER, seeded.chapters[1].id)
    .run();
  return seeded;
}

async function setReadAt(db, workId, chapterId, updatedAt) {
  await db
    .prepare(
      `INSERT INTO reading_progress (work_id, chapter_id, paragraph_index, scroll_ratio, updated_at)
       VALUES (?, ?, 2, 0.5, ?)
       ON CONFLICT(work_id) DO UPDATE SET chapter_id = excluded.chapter_id, updated_at = excluded.updated_at`,
    )
    .bind(workId, chapterId, updatedAt)
    .run();
}

/** Appends a chapter whose first version landed at `createdAt`. */
async function addChapter(db, workId, { slug, number, createdAt }) {
  const chapter = await db
    .prepare(
      `INSERT INTO chapters (work_id, volume_num, chapter_number, slug, title, updated_at)
       VALUES (?, 1, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(workId, number, slug, `Chapter ${number}`, createdAt)
    .first();
  await db
    .prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, word_count, source_filename, created_at)
       VALUES (?, 1, ?, 'inline', ?, 2, ?, ?)`,
    )
    .bind(chapter.id, `badge-${slug}`, `Body of ${slug}.`, `${slug}.md`, createdAt)
    .run();
  return chapter.id;
}

/** Appends one immutable version to an existing chapter at a fixed time. */
async function appendVersion(w, chapterId, versionNum, hash, body, createdAt) {
  await w.db
    .prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, word_count, source_filename, created_at)
       VALUES (?, ?, ?, 'inline', ?, 3, ?, ?)`,
    )
    .bind(chapterId, versionNum, hash, body, `${hash}.md`, createdAt)
    .run();
}

/** What the two read endpoints report for one work's badge. */
async function badgeCounts(fetchFn, slug) {
  const list = await (await fetchFn("/api/works?limit=50")).json();
  const detail = await (await fetchFn(`/api/works/${slug}`)).json();
  const item = list.items.find((entry) => entry.slug === slug);
  assert.ok(item, `the catalog still returns ${slug}`);
  return { list: item.newChapters, detail: detail.newChapters };
}

test("new-chapters badge counts the chapters that first landed after the last read", async () => {
  await withWorker(async (w) => {
    const { workId, chapters } = await seedSerialWork(w.db, "badge");

    // Unread: nothing is "new", because there is no last read to be newer than.
    assert.deepEqual(await badgeCounts(w.fetch, "badge"), { list: 0, detail: 0 }, "an unread work shows no badge");

    await setReadAt(w.db, workId, chapters[0].id, READ_BETWEEN);
    assert.deepEqual(await badgeCounts(w.fetch, "badge"), { list: 1, detail: 1 }, "ch2 arrived after the last read");

    // Strictly after: reading up to the newest chapter leaves nothing new, so
    // the comparison is not `>=`.
    await setReadAt(w.db, workId, chapters[1].id, LANDED_LATER);
    assert.deepEqual(await badgeCounts(w.fetch, "badge"), { list: 0, detail: 0 }, "the last read minute is not new");

    // The rule keys on a chapter's FIRST version: an edit to an already-read
    // chapter is not news, or every touched chapter would come back as new.
    await setReadAt(w.db, workId, chapters[0].id, READ_BETWEEN);
    await appendVersion(w, chapters[0].id, 2, "badge-edit", "Edited body.", LANDED_LATER);
    assert.deepEqual(await badgeCounts(w.fetch, "badge"), { list: 1, detail: 1 }, "an edited old chapter is not a new chapter");

    // Several arrivals stack, and both endpoints agree on the number.
    await addChapter(w.db, workId, { slug: "003-three", number: 3, createdAt: "2026-01-06T00:00:00.000Z" });
    await addChapter(w.db, workId, { slug: "004-four", number: 4, createdAt: "2026-01-07T00:00:00.000Z" });
    assert.deepEqual(await badgeCounts(w.fetch, "badge"), { list: 3, detail: 3 });

    // The badge is additive: the fields the cards already used are untouched.
    const detail = await (await w.fetch("/api/works/badge")).json();
    assert.equal(detail.progress.chapterSlug, "001-one");
    assert.equal(detail.work.title, "Serial badge");
  });
});

test("an archived chapter is not counted as new", async () => {
  await withWorker(async (w) => {
    const { workId, chapters } = await seedSerialWork(w.db, "arch");
    await setReadAt(w.db, workId, chapters[0].id, READ_BETWEEN);
    assert.deepEqual(await badgeCounts(w.fetch, "arch"), { list: 1, detail: 1 });

    await w.db
      .prepare(`UPDATE chapters SET archived_at = ? WHERE work_id = ? AND slug = '002-two'`)
      .bind(new Date().toISOString(), workId)
      .run();
    assert.deepEqual(await badgeCounts(w.fetch, "arch"), { list: 0, detail: 0 }, "a hidden chapter is not news");

    const list = await (await w.fetch("/api/works")).json();
    assert.equal(list.items[0].chapterCount, 1, "the badge honours the same archived filter as the count");
    const detail = await (await w.fetch("/api/works/arch")).json();
    assert.deepEqual(detail.chapters.map((c) => c.slug), ["001-one"]);
  });
});

test("the new-chapters badge does not reorder the catalog or move the cursor", async () => {
  await withWorker(async (w) => {
    const seeded = [];
    for (let i = 1; i <= 5; i++) {
      const work = await seedSerialWork(w.db, `p${i}`);
      // Reads on the same day, hours apart, all between the two landings, so
      // every work carries a badge of 1 and the progress order is unambiguous.
      await setReadAt(w.db, work.workId, work.chapters[0].id, `2026-01-02T0${i}:00:00.000Z`);
      seeded.push(work);
    }
    // p3 is the noisy one: four unread chapters — the biggest badge in the set —
    // while its last read is the third newest. A JOIN here instead of a scalar
    // subquery would fan its row out into four and wreck the page.
    for (const [number, hour] of [[3, 6], [4, 7], [5, 8]]) {
      await addChapter(w.db, seeded[2].workId, {
        slug: `00${number}-extra`,
        number,
        createdAt: `2026-01-06T0${hour}:00:00.000Z`,
      });
    }

    const pages = [];
    let cursor = null;
    for (let guard = 0; guard < 10 && (guard === 0 || cursor); guard++) {
      const query = `/api/works?sort=progress&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await (await w.fetch(query)).json();
      pages.push(page.items.map((item) => [item.slug, item.newChapters]));
      cursor = page.nextCursor;
    }

    const flat = pages.flat();
    assert.deepEqual(
      flat.map(([slug]) => slug),
      ["p5", "p4", "p3", "p2", "p1"],
      "still ordered by the last read, not by how much is new",
    );
    assert.deepEqual(flat.map(([, count]) => count), [1, 1, 4, 1, 1]);
    assert.deepEqual(pages.map((page) => page.length), [2, 2, 1], "no extra rows behind the badged work");
    assert.equal(new Set(flat.map(([slug]) => slug)).size, 5, "no work duplicated or skipped across pages");
  });
});

test("chapter endpoint: body, prev/next, bookmarks, and R2-backed versions", async () => {
  await withWorker(async (w) => {
    const seeded = await seedWork(w.db, {
      slug: "nav",
      title: "Nav",
      chapters: [
        { slug: "001-one", title: "One", number: 1, body: CH1 },
        { slug: "002-two", title: "Two", number: 2, body: CH2 },
        { slug: "003-three", title: "Three", number: 3, body: "Three body." },
      ],
    });
    const mid = await (await w.fetch("/api/works/nav/chapters/002-two")).json();
    assert.equal(mid.prev.slug, "001-one");
    assert.equal(mid.next.slug, "003-three");
    assert.match(mid.body, /distinctive phrase/);
    assert.equal(mid.version.versionNum, 1);

    const first = await (await w.fetch("/api/works/nav/chapters/001-one")).json();
    assert.equal(first.prev, null);
    assert.equal(first.next.slug, "002-two");

    // R2 spillover chapter
    const chapterId = seeded.chapters[2].id;
    const version = await w.db
      .prepare(`SELECT id FROM chapter_versions WHERE chapter_id = ? AND version_num = 1`)
      .bind(chapterId)
      .first();
    await w.db
      .prepare(`UPDATE chapter_versions SET storage_mode='r2', body_text=NULL, r2_key=? WHERE id = ?`)
      .bind("chapters/nav/003-three.md", version.id)
      .run();
    await w.r2.put("chapters/nav/003-three.md", "Body from R2 with a unique r2phrase.");
    const r2Chapter = await (await w.fetch("/api/works/nav/chapters/003-three")).json();
    assert.match(r2Chapter.body, /r2phrase/);
    assert.equal(r2Chapter.version.storageMode, "r2");

    // Missing object -> 500, no crash
    await w.r2.delete("chapters/nav/003-three.md");
    const broken = await w.fetch("/api/works/nav/chapters/003-three");
    assert.equal(broken.status, 500);
  });
});

test("version history and rollback resync the active-only FTS index", async () => {
  await withWorker(async (w) => {
    const seeded = await seedWork(w.db, {
      slug: "versions",
      title: "Versions",
      chapters: [
        {
          slug: "001-ch",
          title: "Chapter",
          body: "The original text with oldtoken here.",
          versions: ["The original text with oldtoken here.", "The revised text with newtoken here."],
          activeVersion: 2,
        },
      ],
    });
    const chapterId = seeded.chapters[0].id;

    const list = await (await w.fetch(`/api/works/versions/chapters/${chapterId}/versions`)).json();
    assert.equal(list.versions.length, 2);
    assert.equal(list.versions[0].versionNum, 2);
    assert.equal(list.versions[0].isActive, true);

    const snapshot = await (await w.fetch(`/api/works/versions/chapters/${chapterId}/versions/1`)).json();
    assert.match(snapshot.body, /oldtoken/);
    assert.equal(snapshot.version.isActive, false);

    const oldSearch = await (await w.fetch("/api/search?q=oldtoken")).json();
    assert.equal(oldSearch.items.length, 0, "inactive version must not be searchable");
    const newSearch = await (await w.fetch("/api/search?q=newtoken")).json();
    assert.equal(newSearch.items.length, 1);

    const rollback = await w.fetch(`/api/works/versions/chapters/${chapterId}/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ versionNum: 1 }),
    });
    assert.equal(rollback.status, 200);
    const rollbackBody = await rollback.json();
    assert.equal(rollbackBody.versionNum, 1);
    assert.equal(rollbackBody.ftsIndexed, true);

    const afterOld = await (await w.fetch("/api/search?q=oldtoken")).json();
    assert.equal(afterOld.items.length, 1, "restored version should be searchable");
    const afterNew = await (await w.fetch("/api/search?q=newtoken")).json();
    assert.equal(afterNew.items.length, 0, "rolled-back text must disappear from FTS");

    const active = await (await w.fetch("/api/works/versions/chapters/001-ch")).json();
    assert.equal(active.version.versionNum, 1);
    assert.match(active.body, /oldtoken/);

    const bad = await w.fetch(`/api/works/versions/chapters/${chapterId}/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ versionNum: 99 }),
    });
    assert.equal(bad.status, 404);
  });
});

test("reading progress upsert validates ownership and clamps values", async () => {
  await withWorker(async (w) => {
    const { workId, chapters } = await seedWork(w.db, {
      slug: "progress",
      title: "Progress",
      chapters: [{ slug: "001-a", title: "A", body: CH1 }],
    });
    const res = await w.fetch(`/api/progress/${workId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chapterId: chapters[0].id, paragraphIndex: 3, scrollRatio: 1.7 }),
    });
    assert.equal(res.status, 200);
    const row = await w.db.prepare(`SELECT * FROM reading_progress WHERE work_id = ?`).bind(workId).first();
    assert.equal(row.paragraph_index, 3);
    assert.equal(row.scroll_ratio, 1);

    // second write updates in place
    const res2 = await w.fetch(`/api/progress/${workId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chapterId: chapters[0].id, paragraphIndex: 1, scrollRatio: 0.2 }),
    });
    assert.equal(res2.status, 200);
    const rows = await w.db.prepare(`SELECT COUNT(*) AS n FROM reading_progress WHERE work_id = ?`).bind(workId).first();
    assert.equal(rows.n, 1);

    const wrong = await w.fetch(`/api/progress/${workId + 100}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chapterId: chapters[0].id, paragraphIndex: 0, scrollRatio: 0 }),
    });
    assert.equal(wrong.status, 404);
  });
});

test("bookmarks: create, list, patch, re-anchor, feed pagination, delete", async () => {
  await withWorker(async (w) => {
    const { workId, chapters } = await seedWork(w.db, {
      slug: "marks",
      title: "Marks",
      chapters: [
        { slug: "001-a", title: "A", body: CH1 },
        { slug: "002-b", title: "B", number: 2, body: CH2 },
      ],
    });
    const chapterId = chapters[0].id;
    const activeVersionId = chapters[0].versions[0].id;

    const created = await w.fetch("/api/bookmarks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workId,
        chapterId,
        versionId: activeVersionId,
        kind: "highlight",
        paragraphIndex: 1,
        charOffset: 4,
        scrollRatio: 0.2,
        quoteExact: "distinctive phrase",
        quotePrefix: "world. The ",
        quoteSuffix: " lives",
        color: "rose",
        note: "important",
        label: "Key line",
      }),
    });
    assert.equal(created.status, 201);
    const bm = await created.json();
    assert.equal(bm.kind, "highlight");
    assert.equal(bm.color, "rose");

    // place bookmark in chapter 2
    const second = await (
      await w.fetch("/api/bookmarks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workId,
          chapterId: chapters[1].id,
          kind: "place",
          paragraphIndex: 0,
          charOffset: 0,
          scrollRatio: 0.5,
        }),
      })
    ).json();

    const chapterMarks = await (await w.fetch(`/api/works/marks/chapters/${chapterId}/bookmarks`)).json();
    assert.equal(chapterMarks.items.length, 1);
    assert.equal(chapterMarks.items[0].id, bm.id);

    const workMarks = await (await w.fetch("/api/works/marks/bookmarks")).json();
    assert.equal(workMarks.items.length, 2);
    assert.deepEqual(workMarks.items.map((x) => x.chapterSlug), ["001-a", "002-b"]);

    const byLabel = await (await w.fetch("/api/bookmarks?q=KEY%20LINE")).json();
    assert.deepEqual(byLabel.items.map((x) => x.id), [bm.id]);

    // patch re-anchor coordinates + note
    const patched = await w.fetch(`/api/bookmarks/${bm.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        versionId: activeVersionId,
        paragraphIndex: 2,
        charOffset: 1,
        note: "updated",
        label: null,
      }),
    });
    assert.equal(patched.status, 200);
    const patchedBody = await patched.json();
    assert.equal(patchedBody.paragraph_index, 2);
    assert.equal(patchedBody.note, "updated");
    assert.equal(patchedBody.label, null);

    // feed keyset pagination
    const feed1 = await (await w.fetch("/api/bookmarks?limit=1")).json();
    assert.equal(feed1.items.length, 1);
    assert.ok(feed1.nextCursor);
    const feed2 = await (await w.fetch(`/api/bookmarks?limit=1&cursor=${encodeURIComponent(feed1.nextCursor)}`)).json();
    assert.equal(feed2.items.length, 1);
    assert.notEqual(feed2.items[0].id, feed1.items[0].id);

    const highlights = await (await w.fetch("/api/bookmarks?kind=highlight")).json();
    assert.equal(highlights.items.length, 1);

    const filtered = await (await w.fetch("/api/bookmarks?kind=place")).json();
    assert.equal(filtered.items[0].id, second.id);

    // q matches note and quote_exact case-insensitively, while blank q is
    // ignored and q combines with the kind filter.
    const byQuote = await (await w.fetch("/api/bookmarks?q=DISTINCTIVE")).json();
    const byNote = await (await w.fetch("/api/bookmarks?q=UPDATED")).json();
    assert.deepEqual(byQuote.items.map((x) => x.id), [bm.id]);
    assert.deepEqual(byNote.items.map((x) => x.id), [bm.id]);
    const byKindAndQ = await (await w.fetch("/api/bookmarks?kind=place&q=updated")).json();
    assert.equal(byKindAndQ.items.length, 0);
    const noMatch = await (await w.fetch("/api/bookmarks?q=nothing-matches")).json();
    assert.equal(noMatch.items.length, 0);
    const blankQ = await (await w.fetch("/api/bookmarks?q=%20%20")).json();
    assert.equal(blankQ.items.length, 2);
    const longQ = await (await w.fetch(`/api/bookmarks?q=${"a".repeat(250)}`)).json();
    assert.equal(longQ.items.length, 0);

    const del = await w.fetch(`/api/bookmarks/${bm.id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    const after = await (await w.fetch(`/api/works/marks/chapters/${chapterId}/bookmarks`)).json();
    assert.equal(after.items.length, 0);

    const invalid = await w.fetch("/api/bookmarks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workId, chapterId: 99999, kind: "place", paragraphIndex: 0 }),
    });
    assert.equal(invalid.status, 404);

    const badHighlight = await w.fetch("/api/bookmarks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workId, chapterId, kind: "highlight" }),
    });
    assert.equal(badHighlight.status, 400);

    const badVersion = await w.fetch("/api/bookmarks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workId, chapterId, versionId: 999999, kind: "place" }),
    });
    assert.equal(badVersion.status, 400);
  });
});

test("search: active-only, snippets, CJK/short queries, pagination", async () => {
  await withWorker(async (w) => {
    await seedWork(w.db, {
      slug: "search-a",
      title: "Search A",
      chapters: [
        { slug: "001-a", title: "Alpha", body: "A sentence containing searchabletoken and more words." },
        { slug: "002-b", title: "Beta", body: "Another with searchabletoken as well." },
        { slug: "003-c", title: "Gamma", body: "第三章 这是中文内容，里面有独特词汇。\n\n第二段继续。" },
      ],
    });
    const res = await w.fetch("/api/search?q=searchabletoken");
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.items.length, 2);
    assert.match(data.items[0].snippet, /<mark>searchabletoken<\/mark>/);
    assert.equal(data.items[0].workSlug, "search-a");

    const page1 = await (await w.fetch("/api/search?q=searchabletoken&limit=1")).json();
    assert.equal(page1.items.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = await (await w.fetch(`/api/search?q=searchabletoken&limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`)).json();
    assert.equal(page2.items.length, 1);
    assert.notEqual(page1.items[0].chapterSlug, page2.items[0].chapterSlug);

    const cjk = await (await w.fetch(`/api/search?q=${encodeURIComponent("独特词汇")}`)).json();
    assert.equal(cjk.items.length, 1);
    assert.match(cjk.items[0].snippet, /<mark>独特词汇<\/mark>/);

    // Two-character CJK query uses the LIKE fallback (trigram needs 3+).
    const shortCjk = await (await w.fetch(`/api/search?q=${encodeURIComponent("中文")}`)).json();
    assert.equal(shortCjk.items.length, 1);

    const none = await (await w.fetch("/api/search?q=zzzznotfound")).json();
    assert.equal(none.items.length, 0);
  });
});

test("optional CLI token authorizes writes without an Access JWT", async () => {
  const { keypair, publicJwk } = await makeKeypair();
  await withWorker(
    async (w) => {
      const { workId, chapters } = await seedWork(w.db, {
        slug: "cli",
        title: "CLI",
        chapters: [{ slug: "001-a", title: "A", body: CH1 }],
      });
      const payload = {
        workId,
        chapterId: chapters[0].id,
        kind: "place",
        paragraphIndex: 0,
        scrollRatio: 0,
      };
      const denied = await w.fetch("/api/bookmarks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(denied.status, 401);

      const allowed = await w.fetch("/api/bookmarks", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Library-CLI-Token": "s3cret" },
        body: JSON.stringify(payload),
      });
      assert.equal(allowed.status, 201);

      // The token also authorizes reads for CLI export.
      const readAllowed = await w.fetch("/api/works", { headers: { "X-Library-CLI-Token": "s3cret" } });
      assert.equal(readAllowed.status, 200);
      const wrongToken = await w.fetch("/api/works", { headers: { "X-Library-CLI-Token": "wrong" } });
      assert.equal(wrongToken.status, 401);

      // A valid JWT also works for writes.
      const token = await signJwt(accessPayload({ team: TEAM, aud: "test-aud" }), {
        privateKey: keypair.privateKey,
      });
      const viaJwt = await w.fetch("/api/bookmarks", {
        method: "POST",
        headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": token },
        body: JSON.stringify(payload),
      });
      assert.equal(viaJwt.status, 201);
    },
    {
      accessTeam: TEAM,
      cliToken: "s3cret",
      jwksHandler: () => jwksResponse([publicJwk]),
    },
  );
});

test("archived works and chapters are hidden from catalog and search", async () => {
  await withWorker(async (w) => {
    const { workId } = await seedWork(w.db, {
      slug: "archived",
      title: "Archived",
      chapters: [
        { slug: "001-a", title: "A", body: "Visible archivedtoken content." },
        { slug: "002-b", title: "B", number: 2, body: "Another archivedtoken." },
      ],
    });
    await w.db.prepare(`UPDATE chapters SET archived_at = ? WHERE work_id = ? AND slug = '002-b'`).bind(new Date().toISOString(), workId).run();
    await w.db.prepare(`DELETE FROM chapters_fts WHERE chapter_slug = '002-b'`).run();

    const detail = await (await w.fetch("/api/works/archived")).json();
    assert.deepEqual(detail.chapters.map((c) => c.slug), ["001-a"]);
    const search = await (await w.fetch("/api/search?q=archivedtoken")).json();
    assert.equal(search.items.length, 1);

    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE id = ?`).bind(new Date().toISOString(), workId).run();
    const list = await (await w.fetch("/api/works")).json();
    assert.equal(list.items.length, 0);
    const work = await w.fetch("/api/works/archived");
    assert.equal(work.status, 404);
  });
});

test("SPA shell routes render and unknown API routes 404 as JSON", async () => {
  await withWorker(async (w) => {
    // `/import` is listed too: it is the Web Share Target action, so the OS
    // share sheet must land on the shell, query string and all.
    for (const path of ["/", "/library", "/search", "/bookmarks", "/import", "/w/anything", "/w/anything/001"]) {
      const res = await w.fetch(path, { headers: { accept: "text/html" } });
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("Content-Type"), /text\/html/);
    }
    const shared = await w.fetch("/import?title=Book&text=Body&url=https%3A%2F%2Fexample.com%2Fch-1", {
      headers: { accept: "text/html" },
    });
    assert.equal(shared.status, 200, "a share hand-off is a plain shell load");
    assert.match(await shared.text(), /id="app"/);

    const api = await w.fetch("/api/nope");
    assert.equal(api.status, 404);
    assert.equal((await api.json()).error.code, "not_found");
    const missingPage = await w.fetch("/no-such-page");
    assert.equal(missingPage.status, 404);
  });
});
