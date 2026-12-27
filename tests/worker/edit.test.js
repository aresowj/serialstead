import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, seedBookmark, seedWork } from "./harness.mjs";

const BODY = "# One\n\nFirst paragraph here.\n\nSecond paragraph here.\n\nThird paragraph.";

test("edit: appends a version on top, activates it, and reindexes search", async () => {
  const w = await createWorker();
  try {
    const { chapters } = await seedWork(w.db, {
      chapters: [{ slug: "001-a", title: "A", body: BODY }],
    });
    const chapter = chapters[0];
    const base = chapter.versions[0].id;

    const res = await w.fetch(`/api/works/test-novel/chapters/${chapter.id}/versions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        body: "# One\n\nEdited paragraph lives here.\n\nSecond kept.",
        baseVersionId: base,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.versionNum, 2);
    assert.ok(data.versionId > 0);
    assert.equal(data.ftsIndexed, true);

    const payload = await (await w.fetch("/api/works/test-novel/chapters/001-a")).json();
    assert.equal(payload.version.versionNum, 2);
    assert.equal(payload.chapter.activeVersionId, data.versionId);
    assert.match(payload.body, /Edited paragraph/);
    assert.equal(payload.version.sourceFilename, "web:edit");

    const versions = await (await w.fetch(`/api/works/test-novel/chapters/${chapter.id}/versions`)).json();
    assert.deepEqual(versions.versions.map((v) => v.versionNum), [2, 1]);

    const hit = await (await w.fetch("/api/search?q=Edited")).json();
    assert.equal(hit.items.length, 1);
    assert.equal(hit.items[0].chapterSlug, "001-a");
    const stale = await (await w.fetch("/api/search?q=First")).json();
    assert.equal(stale.items.length, 0);
  } finally {
    await w.dispose();
  }
});

test("edit: refuses a stale base version, an empty body, and a missing chapter", async () => {
  const w = await createWorker();
  try {
    const { chapters } = await seedWork(w.db, {
      chapters: [{ slug: "001-a", title: "A", body: BODY }],
    });
    const chapter = chapters[0];
    const base = chapter.versions[0].id;
    const edit = (payload, id = chapter.id) =>
      w.fetch(`/api/works/test-novel/chapters/${id}/versions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

    const stale = await edit({ body: "new", baseVersionId: base + 999 });
    assert.equal(stale.status, 409);

    const empty = await edit({ body: "   ", baseVersionId: base });
    assert.equal(empty.status, 400);

    const missing = await edit({ body: "new", baseVersionId: base }, 999999);
    assert.equal(missing.status, 404);

    const noBase = await edit({ body: "new" });
    assert.equal(noBase.status, 400);
  } finally {
    await w.dispose();
  }
});

test("split: cuts the chapter, inserts a new one, and renumbers the rest", async () => {
  const w = await createWorker();
  try {
    const seeded = await seedWork(w.db, {
      chapters: [
        { slug: "001-a", title: "First", number: 1, body: BODY },
        { slug: "002-b", title: "Second", number: 2, body: "# Two\n\nLater chapter." },
        { slug: "003-c", title: "Book Two One", number: 1, volume: 2, body: "# Vol2\n\nOther volume." },
      ],
    });
    const chapter = seeded.chapters[0];
    const base = chapter.versions[0].id;
    const bm = await seedBookmark(w.db, {
      workId: seeded.workId,
      chapterId: chapter.id,
      versionId: base,
      paragraphIndex: 3,
      label: "third",
    });

    const res = await w.fetch(`/api/works/test-novel/chapters/${chapter.id}/split`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        atOffset: BODY.indexOf("Second paragraph here."),
        atParagraph: 2,
        title: "Part Two",
        baseVersionId: base,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.created.title, "Part Two");
    assert.equal(data.created.chapterNumber, 2);
    assert.equal(data.created.slug, "part-two");
    assert.equal(data.movedBookmarks, 1);

    // Parent keeps the first half as a new version.
    const parent = await (await w.fetch("/api/works/test-novel/chapters/001-a")).json();
    assert.equal(parent.version.versionNum, 2);
    assert.equal(parent.version.sourceFilename, "web:split");
    assert.equal(parent.body, "# One\n\nFirst paragraph here.");
    assert.equal(parent.next.slug, "part-two");

    // New chapter carries the second half.
    const child = await (await w.fetch("/api/works/test-novel/chapters/part-two")).json();
    assert.equal(child.body, "Second paragraph here.\n\nThird paragraph.");
    assert.equal(child.chapter.chapterNumber, 2);
    assert.equal(child.prev.slug, "001-a");
    assert.equal(child.next.slug, "002-b");

    // Later chapters shifted down one number (only inside volume 1; volume 2
    // restarts at 1 and must not move).
    const work = await (await w.fetch("/api/works/test-novel")).json();
    assert.deepEqual(
      work.chapters.map((c) => [c.slug, c.chapterNumber]),
      [["001-a", 1], ["part-two", 2], ["002-b", 3], ["003-c", 1]],
    );

    // The bookmark moved with the text it pointed at.
    const moved = await (await w.fetch(`/api/works/test-novel/chapters/${data.created.id}/bookmarks`)).json();
    assert.equal(moved.items.length, 1);
    assert.equal(moved.items[0].id, bm.id);
    assert.equal(moved.items[0].paragraph_index, 1);

    // Search sees two independent chapters.
    const parentHit = await (await w.fetch("/api/search?q=First")).json();
    assert.deepEqual(parentHit.items.map((h) => h.chapterSlug), ["001-a"]);
    const childHit = await (await w.fetch("/api/search?q=Third")).json();
    assert.deepEqual(childHit.items.map((h) => h.chapterSlug), ["part-two"]);
  } finally {
    await w.dispose();
  }
});

test("split: rejects a stale base, an out-of-range offset, and empty halves", async () => {
  const w = await createWorker();
  try {
    const { chapters } = await seedWork(w.db, {
      chapters: [{ slug: "001-a", title: "A", body: BODY }],
    });
    const chapter = chapters[0];
    const base = chapter.versions[0].id;
    const split = (payload) =>
      w.fetch(`/api/works/test-novel/chapters/${chapter.id}/split`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

    const stale = await split({ atOffset: 10, atParagraph: 2, baseVersionId: base + 7 });
    assert.equal(stale.status, 409);

    const past = await split({ atOffset: BODY.length + 5, atParagraph: 2, baseVersionId: base });
    assert.equal(past.status, 400);

    const start = await split({ atOffset: 0, atParagraph: 0, baseVersionId: base });
    assert.equal(start.status, 400);
  } finally {
    await w.dispose();
  }
});
