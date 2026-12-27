import test from "node:test";
import assert from "node:assert/strict";
import { createWorker, jsonRequest, seedWork } from "./harness.mjs";

const json = (res) => res.json();

async function markCliTag(db, workId, name) {
  await db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).bind(name).run();
  await db
    .prepare(`INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_cli) SELECT ?, id, 1 FROM tags WHERE name = ?`)
    .bind(workId, name)
    .run();
  await db.prepare(`UPDATE work_tags SET from_cli = 1 WHERE work_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)`)
    .bind(workId, name)
    .run();
}

async function rowFlags(db, name) {
  const row = await db
    .prepare(`SELECT from_cli, from_web FROM work_tags WHERE tag_id = (SELECT id FROM tags WHERE name = ?)`)
    .bind(name)
    .first();
  return row ? [Number(row.from_cli), Number(row.from_web)] : null;
}

/** What the API says one work carries, with both provenance flags. */
async function detailFlags(worker, slug, name) {
  const detail = await json(await worker.fetch(`/api/works/${slug}`));
  const hit = detail.tagDetails.find((tag) => tag.name === name);
  return hit ? [hit.fromCli, hit.fromWeb] : null;
}

/** Every `work_tags` row of a work, as `[tagName, fromCli, fromWeb]`. */
async function tagRows(db, workId) {
  const res = await db
    .prepare(
      `SELECT t.name AS name, wt.from_cli AS cli, wt.from_web AS web
         FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE wt.work_id = ? ORDER BY t.name`,
    )
    .bind(workId)
    .all();
  return (res.results ?? []).map((r) => [r.name, Number(r.cli), Number(r.web)]);
}

test("PUT tags replaces the browser set and never removes a CLI tag", async () => {
  const w = await createWorker();
  try {
    const { workId } = await seedWork(w.db);
    await markCliTag(w.db, workId, "declared");

    // "Browser" lowercases, "#with space" splits into two tags.
    const put = await jsonRequest(w.fetch, "/api/works/test-novel/tags", {
      method: "PUT",
      body: { tags: ["Browser", "#with space"] },
    });
    assert.equal(put.status, 200);
    assert.deepEqual((await json(put)).tags, ["browser", "declared", "space", "with"]);

    const detail = await json(await w.fetch("/api/works/test-novel"));
    assert.deepEqual(detail.tags, ["browser", "declared", "space", "with"]);
    assert.deepEqual(
      detail.tagDetails.map((tag) => [tag.name, tag.fromCli, tag.fromWeb]),
      [
        ["browser", false, true],
        ["declared", true, false],
        ["space", false, true],
        ["with", false, true],
      ],
    );

    // Removing a browser tag leaves the CLI row alone.
    const drop = await jsonRequest(w.fetch, "/api/works/test-novel/tags", { method: "PUT", body: { tags: ["browser"] } });
    assert.equal(drop.status, 200);
    assert.deepEqual((await json(drop)).tags, ["browser", "declared"]);
    assert.equal(await rowFlags(w.db, "with"), null);
    assert.equal(await rowFlags(w.db, "space"), null);
    assert.deepEqual(await rowFlags(w.db, "declared"), [1, 0]);

    // Removing a CLI tag from the browser only clears from_web; it survives.
    const keep = await jsonRequest(w.fetch, "/api/works/test-novel/tags", { method: "PUT", body: { tags: [] } });
    assert.equal(keep.status, 200);
    assert.deepEqual((await json(keep)).tags, ["declared"]);
  } finally {
    await w.dispose();
  }
});

test("a tag in both columns survives either side's edit", async () => {
  const w = await createWorker();
  try {
    const { workId } = await seedWork(w.db);
    await markCliTag(w.db, workId, "shared");
    await jsonRequest(w.fetch, "/api/works/test-novel/tags", { method: "PUT", body: { tags: ["shared"] } });
    assert.deepEqual(await rowFlags(w.db, "shared"), [1, 1]);

    // Browser removal: from_web -> 0, row kept because from_cli = 1.
    await jsonRequest(w.fetch, "/api/works/test-novel/tags", { method: "PUT", body: { tags: [] } });
    assert.deepEqual(await rowFlags(w.db, "shared"), [1, 0]);
  } finally {
    await w.dispose();
  }
});

test("tag validation and work scoping", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db);
    const bad = await jsonRequest(w.fetch, "/api/works/test-novel/tags", {
      method: "PUT",
      body: { tags: ["x".repeat(65)] },
    });
    assert.equal(bad.status, 400);
    const tooMany = await jsonRequest(w.fetch, "/api/works/test-novel/tags", {
      method: "PUT",
      body: { tags: Array.from({ length: 25 }, (_, i) => `t${i}`) },
    });
    assert.equal(tooMany.status, 400);
    const missing = await jsonRequest(w.fetch, "/api/works/nope/tags", { method: "PUT", body: { tags: ["a"] } });
    assert.equal(missing.status, 404);
  } finally {
    await w.dispose();
  }
});

test("create, rename, merge and delete tags", async () => {
  const w = await createWorker();
  try {
    const a = await seedWork(w.db, { slug: "work-a", title: "A", chapters: [{ slug: "001-a", title: "A", body: "One." }] });
    const b = await seedWork(w.db, { slug: "work-b", title: "B", chapters: [{ slug: "001-b", title: "B", body: "Two." }] });

    // Names are stored canonical, whatever the caller typed.
    const created = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: " #Chronicle " } });
    assert.equal(created.status, 201);
    assert.deepEqual(await json(created), { ok: true, name: "chronicle", category: "general" });
    const again = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "Chronicle" } });
    assert.equal(again.status, 201, "idempotent");
    assert.equal((await json(again)).name, "chronicle");
    const traditional = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "歷史" } });
    assert.equal((await json(traditional)).name, "历史");
    const split = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "sci fi" } });
    assert.equal(split.status, 400, "one tag per name");

    await markCliTag(w.db, a.workId, "chronicle");
    await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["chronicle"] } });
    await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["chronicle", "Saga"] } });

    // Rename onto the other tag merges: both works carry the target, and the
    // work that had both ends up with one.
    const merged = await jsonRequest(w.fetch, "/api/tags", { method: "PATCH", body: { from: "CHRONICLE", to: "Saga" } });
    assert.equal(merged.status, 200);
    const mergeResult = await json(merged);
    assert.equal(mergeResult.merged, true);
    assert.equal(mergeResult.moves, 2, "both works moved");
    assert.equal(mergeResult.name, "saga");

    const taxonomy = await json(await w.fetch("/api/taxonomy"));
    const tag = taxonomy.tags.find((entry) => entry.name === "saga");
    assert.equal(tag.count, 2);
    assert.equal(taxonomy.tags.some((entry) => entry.name === "chronicle"), false);

    const detailB = await json(await w.fetch("/api/works/work-b"));
    assert.deepEqual(detailB.tags, ["saga"]);

    // Rename with no collision renames in place, and folds the new name too.
    const renamed = await json(await jsonRequest(w.fetch, "/api/tags", { method: "PATCH", body: { from: "saga", to: "戰國" } }));
    assert.equal(renamed.merged, false);
    assert.equal(renamed.name, "战国");

    // Deleting a tag in use is a 409 with a usage count unless forced.
    const blocked = await w.fetch("/api/tags?name=战国", { method: "DELETE" });
    assert.equal(blocked.status, 409);
    assert.equal((await json(blocked)).usage, 2);
    // `chronicle` is gone as a tag, but the merge above left it as an alias of
    // 战国: deleting by the alias resolves to that tag and is blocked the same way.
    const byAlias = await w.fetch("/api/tags?name=chronicle", { method: "DELETE" });
    assert.equal(byAlias.status, 409);
    assert.equal((await json(byAlias)).usage, 2);

    const forced = await w.fetch("/api/tags?name=战国&force=1", { method: "DELETE" });
    assert.equal(forced.status, 200);
    assert.equal((await json(forced)).usage, 2);
    const after = await json(await w.fetch("/api/taxonomy"));
    assert.equal(after.tags.some((entry) => entry.name === "战国"), false);

    const unused = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "unused" } });
    assert.equal(unused.status, 201);
    assert.equal((await w.fetch("/api/tags?name=unused", { method: "DELETE" })).status, 200);
    assert.equal((await w.fetch("/api/tags?name=unused", { method: "DELETE" })).status, 404);
  } finally {
    await w.dispose();
  }
});

test("POST /api/tags/merge folds several tags into one and unions provenance", async () => {
  const w = await createWorker();
  try {
    const a = await seedWork(w.db, { slug: "work-a", title: "A" });
    const b = await seedWork(w.db, { slug: "work-b", title: "B" });
    await seedWork(w.db, { slug: "work-c", title: "C" });

    // The target already exists, with a category of its own.
    const made = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "chronicle", category: "mood" } });
    assert.equal(made.status, 201);

    // a: noir from the CLI, Chronicle + urban from the browser.
    await markCliTag(w.db, a.workId, "noir");
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["urban", "chronicle"] } });
    // b: Neo Noir from the CLI, noir from the browser — b holds two of the sources.
    await markCliTag(w.db, b.workId, "Neo Noir");
    await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["noir"] } });
    // c: urban only, from the browser.
    await jsonRequest(w.fetch, "/api/works/work-c/tags", { method: "PUT", body: { tags: ["urban"] } });

    const res = await jsonRequest(w.fetch, "/api/tags/merge", {
      method: "POST",
      body: { from: ["noir", "Neo Noir", "urban"], to: "chronicle" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, name: "chronicle", sources: 3, moves: 5 });

    // One row per work, no duplicates, and the sources are gone entirely.
    assert.deepEqual(await tagRows(w.db, a.workId), [["chronicle", 1, 1]], "a's CLI noir rides along");
    assert.deepEqual(await tagRows(w.db, b.workId), [["chronicle", 1, 1]], "b's two sources both ride along");
    const cRow = await w.db.prepare(`SELECT id FROM works WHERE slug = 'work-c'`).first();
    assert.deepEqual(await tagRows(w.db, Number(cRow.id)), [["chronicle", 0, 1]]);
    assert.equal(await rowFlags(w.db, "noir"), null);
    assert.equal(await rowFlags(w.db, "Neo Noir"), null);
    assert.equal(await rowFlags(w.db, "urban"), null);

    for (const slug of ["work-a", "work-b", "work-c"]) {
      const detail = await json(await w.fetch(`/api/works/${slug}`));
      assert.deepEqual(detail.tags, ["chronicle"], `${slug} is re-attributed to the survivor`);
    }
    assert.deepEqual(await detailFlags(w, "work-a", "chronicle"), [true, true]);
    assert.deepEqual(await detailFlags(w, "work-b", "chronicle"), [true, true]);
    assert.deepEqual(await detailFlags(w, "work-c", "chronicle"), [false, true]);

    const taxonomy = await json(await w.fetch("/api/taxonomy"));
    assert.equal(taxonomy.tags.find((entry) => entry.name === "chronicle").count, 3, "the counts add up");
    assert.equal(taxonomy.tags.length, 1, "and nothing else is left");
    const kept = await w.db.prepare(`SELECT category FROM tags WHERE name = 'chronicle'`).first();
    assert.equal(kept.category, "mood", "an existing target keeps its category");
  } finally {
    await w.dispose();
  }
});

test("merging into a name nobody uses yet creates it as a general tag", async () => {
  const w = await createWorker();
  try {
    const a = await seedWork(w.db, { slug: "work-a", title: "A" });
    const b = await seedWork(w.db, { slug: "work-b", title: "B" });
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["alpha"] } });
    await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["beta"] } });

    // Sources deduplicate and the target is normalised like every other name.
    const res = await jsonRequest(w.fetch, "/api/tags/merge", {
      method: "POST",
      body: { from: ["alpha", " #alpha ", "beta"], to: " #New-Saga " },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, name: "new-saga", sources: 2, moves: 2 });

    const target = await w.db.prepare(`SELECT name, category FROM tags WHERE name = 'new-saga'`).first();
    assert.deepEqual([target.name, target.category], ["new-saga", "general"]);
    assert.deepEqual(await tagRows(w.db, a.workId), [["new-saga", 0, 1]]);
    assert.deepEqual(await tagRows(w.db, b.workId), [["new-saga", 0, 1]]);
    const left = await w.db.prepare(`SELECT name FROM tags ORDER BY name`).all();
    assert.deepEqual(left.results.map((r) => r.name), ["new-saga"]);
  } finally {
    await w.dispose();
  }
});

test("listing the target among the sources is a no-op, and the others still merge", async () => {
  const w = await createWorker();
  try {
    const a = await seedWork(w.db, { slug: "work-a", title: "A" });
    const b = await seedWork(w.db, { slug: "work-b", title: "B" });
    await markCliTag(w.db, a.workId, "chronicle");
    await markCliTag(w.db, b.workId, "noir");
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["noir"] } });

    const res = await jsonRequest(w.fetch, "/api/tags/merge", {
      method: "POST",
      body: { from: ["#chronicle", "noir"], to: "chronicle" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, name: "chronicle", sources: 1, moves: 2 });

    // a's own Chronicle row (CLI) is untouched by folding `noir` onto it.
    assert.deepEqual(await tagRows(w.db, a.workId), [["chronicle", 1, 1]]);
    assert.deepEqual(await tagRows(w.db, b.workId), [["chronicle", 1, 0]]);
    assert.equal(await rowFlags(w.db, "noir"), null);
  } finally {
    await w.dispose();
  }
});

test("a merge with a missing source answers 404 and writes nothing", async () => {
  const w = await createWorker();
  try {
    const a = await seedWork(w.db, { slug: "work-a", title: "A" });
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["noir", "urban"] } });

    const res = await jsonRequest(w.fetch, "/api/tags/merge", {
      method: "POST",
      body: { from: ["noir", "ghost", "urban"], to: "chronicle" },
    });
    assert.equal(res.status, 404);
    const payload = await json(res);
    assert.match(payload.error.message, /ghost/, "the message names the tag that is not there");
    assert.equal(payload.error.code, "tag_merge_failed");

    // Nothing moved: no target row, both sources still on the work.
    assert.deepEqual(await tagRows(w.db, a.workId), [["noir", 0, 1], ["urban", 0, 1]]);
    assert.equal(await w.db.prepare(`SELECT id FROM tags WHERE name = 'chronicle'`).first(), null);
  } finally {
    await w.dispose();
  }
});

test("merge validation: names, count and array shape", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "work-a", title: "A" });
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["noir", "urban"] } });
    const merge = (body) => jsonRequest(w.fetch, "/api/tags/merge", { method: "POST", body });

    const badTarget = await merge({ from: ["noir", "urban"], to: "   " });
    assert.equal(badTarget.status, 400);
    assert.match((await json(badTarget)).error.message, /tag name must be/);

    const longTarget = await merge({ from: ["noir", "urban"], to: "x".repeat(65) });
    assert.equal(longTarget.status, 400);

    const notArray = await merge({ from: "noir", to: "chronicle" });
    assert.equal(notArray.status, 400);
    assert.equal((await json(notArray)).error.code, "bad_body");

    const oneEntry = await merge({ from: ["noir"], to: "chronicle" });
    assert.equal(oneEntry.status, 400);
    assert.match((await json(oneEntry)).error.message, /2-24/);

    const tooMany = await merge({ from: Array.from({ length: 25 }, (_, i) => `t${i}`), to: "chronicle" });
    assert.equal(tooMany.status, 400);

    const blankEntry = await merge({ from: ["noir", "   "], to: "chronicle" });
    assert.equal(blankEntry.status, 400);

    const nonStringEntry = await merge({ from: ["noir", 7], to: "chronicle" });
    assert.equal(nonStringEntry.status, 400);

    // Every entry is the target: nothing is left to fold.
    const onlySelf = await merge({ from: ["chronicle", "#chronicle"], to: "chronicle" });
    assert.equal(onlySelf.status, 400);
    assert.match((await json(onlySelf)).error.message, /Select at least one other tag to merge/);

    // And a missing target name is not created by an invalid request.
    assert.equal(await w.db.prepare(`SELECT COUNT(*) AS n FROM tags WHERE name = 'chronicle'`).first().then((r) => Number(r.n)), 0);
    assert.deepEqual((await w.db.prepare(`SELECT name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id`).all()).results.map((r) => r.name).sort(), ["noir", "urban"]);
  } finally {
    await w.dispose();
  }
});

test("a tag stored before the canonical shape stays addressable by its old name", async () => {
  const w = await createWorker();
  try {
    const { workId } = await seedWork(w.db);
    await markCliTag(w.db, workId, "Chronicle of 歷史");

    // The taxonomy still lists it, and the UI hands that exact name back.
    const listed = await json(await w.fetch("/api/taxonomy"));
    assert.ok(listed.tags.some((entry) => entry.name === "Chronicle of 歷史"));

    const dropped = await w.fetch(`/api/tags?name=${encodeURIComponent("Chronicle of 歷史")}&force=1`, { method: "DELETE" });
    assert.equal(dropped.status, 200);
    assert.equal((await json(dropped)).usage, 1);
  } finally {
    await w.dispose();
  }
});

test("tag aliases resolve on assignment, creation and filtering", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "work-a", title: "A" });
    await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "saga" } });
    await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "other" } });

    const made = await jsonRequest(w.fetch, "/api/tags/aliases", {
      method: "POST",
      body: { alias: " #Old-Saga ", tag: "Saga" },
    });
    assert.equal(made.status, 201);
    assert.deepEqual(await json(made), { ok: true, alias: "old-saga", tag: "saga" });

    // Assigning by alias assigns the canonical tag and creates no second tag.
    const put = await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["old-saga"] } });
    assert.equal(put.status, 200);
    assert.deepEqual((await json(put)).tags, ["saga"]);
    assert.equal(await w.db.prepare(`SELECT id FROM tags WHERE name = 'old-saga'`).first(), null);

    // The taxonomy lists the alias under its tag, and the filter resolves it.
    const taxonomy = await json(await w.fetch("/api/taxonomy"));
    assert.deepEqual(taxonomy.tags.find((t) => t.name === "saga").aliases, ["old-saga"]);
    const filtered = await json(await w.fetch("/api/works?tag=old-saga"));
    assert.deepEqual(filtered.items.map((item) => item.slug), ["work-a"]);
    const filteredCanonical = await json(await w.fetch("/api/works?tag=saga"));
    assert.deepEqual(filteredCanonical.items.map((item) => item.slug), ["work-a"]);

    // Creating a tag by its alias name returns the canonical tag, creates nothing.
    const created = await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "old-saga" } });
    assert.equal(created.status, 201);
    assert.equal((await json(created)).name, "saga");
    assert.equal(await w.db.prepare(`SELECT id FROM tags WHERE name = 'old-saga'`).first(), null);

    // Validation: an alias may not shadow a tag, name its own tag, or point nowhere.
    const shadow = await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "other", tag: "saga" } });
    assert.equal(shadow.status, 409);
    const selfAlias = await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "saga", tag: "saga" } });
    assert.equal(selfAlias.status, 400);
    const nowhere = await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "x1", tag: "ghost" } });
    assert.equal(nowhere.status, 404);

    // Repointing an alias moves it; removing it frees the name for a real tag.
    const moved = await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "old-saga", tag: "other" } });
    assert.equal(moved.status, 201);
    const repointed = await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["old-saga"] } });
    assert.deepEqual((await json(repointed)).tags, ["other"]);

    const removed = await w.fetch("/api/tags/aliases?alias=old-saga", { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal((await w.fetch("/api/tags/aliases?alias=old-saga", { method: "DELETE" })).status, 404);
    const freed = await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["old-saga"] } });
    assert.deepEqual((await json(freed)).tags, ["old-saga"], "the freed name is a tag again");
  } finally {
    await w.dispose();
  }
});

test("merging keeps the old name working as an alias; aliases follow a rename", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "work-a", title: "A" });
    await seedWork(w.db, { slug: "work-b", title: "B" });
    await seedWork(w.db, { slug: "work-c", title: "C" });
    await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "saga" } });
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["chronicle"] } });

    // Rename onto an existing tag merges, and the source name becomes its alias.
    const merged = await jsonRequest(w.fetch, "/api/tags", { method: "PATCH", body: { from: "chronicle", to: "saga" } });
    assert.equal((await json(merged)).merged, true);
    let taxonomy = await json(await w.fetch("/api/taxonomy"));
    assert.deepEqual(taxonomy.tags.find((t) => t.name === "saga").aliases, ["chronicle"]);
    const viaOldName = await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["chronicle"] } });
    assert.deepEqual((await json(viaOldName)).tags, ["saga"]);

    // An explicit alias, then a rename with no collision: both aliases follow.
    await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "saga-alias", tag: "saga" } });
    const renamed = await jsonRequest(w.fetch, "/api/tags", { method: "PATCH", body: { from: "saga", to: "epic" } });
    assert.equal((await json(renamed)).merged, false);
    const viaExplicit = await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["saga-alias"] } });
    assert.deepEqual((await json(viaExplicit)).tags, ["epic"]);
    const viaMergeAlias = await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["chronicle"] } });
    assert.deepEqual((await json(viaMergeAlias)).tags, ["epic"]);

    // Renaming *to* an alias merges into the tag it names.
    await jsonRequest(w.fetch, "/api/tags", { method: "POST", body: { name: "novel" } });
    await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "fiction", tag: "novel" } });
    await jsonRequest(w.fetch, "/api/works/work-c/tags", { method: "PUT", body: { tags: ["novel"] } });
    const ontoAlias = await jsonRequest(w.fetch, "/api/tags", { method: "PATCH", body: { from: "epic", to: "fiction" } });
    const ontoResult = await json(ontoAlias);
    assert.equal(ontoResult.merged, true);
    assert.equal(ontoResult.name, "novel");
    taxonomy = await json(await w.fetch("/api/taxonomy"));
    const novel = taxonomy.tags.find((t) => t.name === "novel");
    assert.equal(novel.count, 3);
    assert.deepEqual([...novel.aliases].sort(), ["chronicle", "epic", "fiction", "saga-alias"]);

    // Deleting by an alias deletes the tag it names, aliases included.
    const dropped = await w.fetch("/api/tags?name=fiction&force=1", { method: "DELETE" });
    assert.equal(dropped.status, 200);
    assert.equal((await json(dropped)).name, "novel");
    taxonomy = await json(await w.fetch("/api/taxonomy"));
    assert.equal(taxonomy.tags.some((t) => t.name === "novel"), false);
    assert.equal(await w.db.prepare(`SELECT alias FROM tag_aliases WHERE alias = 'fiction'`).first(), null);
  } finally {
    await w.dispose();
  }
});

test("DELETE /api/tags/works removes every work under a tag and keeps the tag", async () => {
  const w = await createWorker();
  try {
    const a = await seedWork(w.db, { slug: "work-a", title: "A" });
    const b = await seedWork(w.db, { slug: "work-b", title: "B" });
    await seedWork(w.db, { slug: "work-c", title: "C" });
    await jsonRequest(w.fetch, "/api/works/work-a/tags", { method: "PUT", body: { tags: ["doomed"] } });
    await jsonRequest(w.fetch, "/api/works/work-b/tags", { method: "PUT", body: { tags: ["doomed", "shared"] } });
    await jsonRequest(w.fetch, "/api/works/work-c/tags", { method: "PUT", body: { tags: ["keep"] } });

    // A cover object to prove the R2 sweep, as deleteWork does it.
    if (w.r2) {
      await w.r2.put("covers/work-a.svg", "<svg/>", { httpMetadata: { contentType: "image/svg+xml" } });
      await w.db.prepare(`UPDATE works SET cover_r2_key = 'covers/work-a.svg' WHERE id = ?`).bind(a.workId).run();
    }

    assert.equal((await w.fetch("/api/tags/works?name=ghost", { method: "DELETE" })).status, 404);

    const res = await w.fetch("/api/tags/works?name=doomed", { method: "DELETE" });
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, name: "doomed", deleted: 2, slugs: ["work-a", "work-b"] });

    assert.equal((await w.fetch("/api/works/work-a")).status, 404);
    assert.equal((await w.fetch("/api/works/work-b")).status, 404);
    assert.equal((await w.fetch("/api/works/work-c")).status, 200);
    assert.equal(await w.db.prepare(`SELECT id FROM chapters WHERE work_id IN (?, ?)`).bind(a.workId, b.workId).first(), null);
    if (w.r2) assert.equal(await w.r2.get("covers/work-a.svg"), null, "the cover object goes with the work");

    // The tag survives on zero works; sweeping again deletes nothing.
    const taxonomy = await json(await w.fetch("/api/taxonomy"));
    assert.equal(taxonomy.tags.find((t) => t.name === "doomed").count, 0);
    const again = await json(await w.fetch("/api/tags/works?name=doomed", { method: "DELETE" }));
    assert.equal(again.deleted, 0);

    // By alias: the canonical name answers, and work-c goes too.
    await jsonRequest(w.fetch, "/api/tags/aliases", { method: "POST", body: { alias: "doom", tag: "doomed" } });
    await jsonRequest(w.fetch, "/api/works/work-c/tags", { method: "PUT", body: { tags: ["doom", "keep"] } });
    const byAlias = await json(await w.fetch("/api/tags/works?name=doom", { method: "DELETE" }));
    assert.deepEqual(byAlias, { ok: true, name: "doomed", deleted: 1, slugs: ["work-c"] });
    assert.equal((await w.fetch("/api/works/work-c")).status, 404);
  } finally {
    await w.dispose();
  }
});

test("tag search survives a work edit (union semantics filter)", async () => {
  const w = await createWorker();
  try {
    const { workId } = await seedWork(w.db);
    await markCliTag(w.db, workId, "kept");
    await jsonRequest(w.fetch, "/api/works/test-novel", { method: "PATCH", body: { title: "Retitled" } });
    await jsonRequest(w.fetch, "/api/works/test-novel/tags", { method: "PUT", body: { tags: ["extra"] } });
    const list = await json(await w.fetch("/api/works?tag=kept"));
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].title, "Retitled");
    const other = await json(await w.fetch("/api/works?tag=extra"));
    assert.equal(other.items.length, 1);
  } finally {
    await w.dispose();
  }
});
