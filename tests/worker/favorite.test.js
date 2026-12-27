/**
 * Favorites: the star is a reader-side annotation, so it must survive and
 * reflect itself everywhere the catalog is read — and must never masquerade as
 * an edit to the work itself.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedWork } from "./harness.mjs";

const json = (res) => res.json();

const star = (w, slug, favorite) =>
  jsonRequest(w.fetch, `/api/works/${slug}/favorite`, { method: "PUT", body: { favorite } });

test("starring is a set, visible on the card, the detail page and the filter", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "best-one", title: "Best One" });
    await seedWork(w.db, { slug: "filler", title: "Filler" });

    assert.equal((await json(await w.fetch("/api/works/best-one"))).work.favorite, false);

    const on = await star(w, "best-one", true);
    assert.equal(on.status, 200);
    assert.deepEqual(await json(on), { ok: true, slug: "best-one", favorite: true });
    assert.equal((await json(await w.fetch("/api/works/best-one"))).work.favorite, true);

    // A set, not a toggle: the cards already know the state, so a double tap
    // cannot race itself into the wrong answer.
    await json(await star(w, "best-one", true));
    assert.equal((await json(await w.fetch("/api/works/best-one"))).work.favorite, true);

    const starred = await json(await w.fetch("/api/works?favorite=1"));
    assert.deepEqual(starred.items.map((x) => x.slug), ["best-one"]);
    assert.equal(starred.items[0].favorite, true);

    const everything = await json(await w.fetch("/api/works"));
    assert.equal(everything.items.length, 2);
    assert.deepEqual(everything.items.filter((x) => x.favorite).map((x) => x.slug), ["best-one"]);

    await json(await star(w, "best-one", false));
    assert.deepEqual((await json(await w.fetch("/api/works?favorite=1"))).items, []);
  } finally {
    await w.dispose();
  }
});

test("the favorite filter composes with kind, tag and search", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "novel-star", title: "Starred Novel", kind: "novel", tags: ["favourite"] });
    await seedWork(w.db, { slug: "novel-plain", title: "Plain Novel", kind: "novel" });
    await seedWork(w.db, { slug: "note-star", title: "Starred Note", kind: "note", tags: ["favourite"] });
    await json(await star(w, "novel-star", true));
    await json(await star(w, "note-star", true));

    assert.deepEqual(
      (await json(await w.fetch("/api/works?favorite=1&kind=note"))).items.map((x) => x.slug),
      ["note-star"],
    );
    assert.deepEqual(
      (await json(await w.fetch("/api/works?favorite=1&tag=favourite"))).items.map((x) => x.slug).sort(),
      ["note-star", "novel-star"],
    );
    assert.deepEqual(
      (await json(await w.fetch("/api/works?favorite=1&q=Plain"))).items.map((x) => x.slug),
      [],
    );
    // Anything that is not an affirmative value leaves the filter off.
    assert.equal((await json(await w.fetch("/api/works?favorite=0"))).items.length, 3);
  } finally {
    await w.dispose();
  }
});

test("starring never touches updated_at, so the shelf order does not move", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "old-favourite", title: "Old Favourite" });
    await seedWork(w.db, { slug: "newer", title: "Newer" });
    await w.db
      .prepare(`UPDATE works SET updated_at = '2001-01-01T00:00:00.000Z' WHERE slug = 'old-favourite'`)
      .run();

    const before = (await json(await w.fetch("/api/works?sort=updated"))).items.map((x) => x.slug);
    assert.deepEqual(before, ["newer", "old-favourite"]);

    await json(await star(w, "old-favourite", true));

    const row = await w.db.prepare(`SELECT updated_at FROM works WHERE slug = ?`).bind("old-favourite").first();
    assert.equal(row.updated_at, "2001-01-01T00:00:00.000Z", "a star is not an edit to the work");
    assert.deepEqual((await json(await w.fetch("/api/works?sort=updated"))).items.map((x) => x.slug), before);
  } finally {
    await w.dispose();
  }
});

test("the chapter payload carries the flag so the reader can star in place", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "read-me", title: "Read Me", chapters: [{ slug: "001-a", title: "A", body: "Text." }] });
    const path = "/api/works/read-me/chapters/001-a";
    assert.equal((await json(await w.fetch(path))).work.favorite, false);

    await json(await star(w, "read-me", true));
    assert.equal((await json(await w.fetch(path))).work.favorite, true);
  } finally {
    await w.dispose();
  }
});

test("the endpoint validates its body and refuses works that are not there", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "present", title: "Present" });

    const missing = await star(w, "absent", true);
    assert.equal(missing.status, 404);

    const archived = await json(await w.fetch("/api/works/present"));
    assert.equal(archived.work.favorite, false);
    await w.db
      .prepare(`UPDATE works SET archived_at = ? WHERE slug = 'present'`)
      .bind(new Date().toISOString())
      .run();
    assert.equal((await star(w, "present", true)).status, 404);
    await w.db.prepare(`UPDATE works SET archived_at = NULL WHERE slug = 'present'`).run();

    for (const favorite of ["yes", 1, null, undefined]) {
      const bad = await jsonRequest(w.fetch, "/api/works/present/favorite", { method: "PUT", body: { favorite } });
      assert.equal(bad.status, 400, `favorite=${JSON.stringify(favorite)}`);
      assert.equal((await json(bad)).error.code, "bad_favorite");
    }
    assert.equal((await jsonRequest(w.fetch, "/api/works/present/favorite", { method: "PUT" })).status, 400);
    assert.equal((await w.fetch("/api/works/present/favorite", { method: "PUT" })).status, 400);
  } finally {
    await w.dispose();
  }
});
