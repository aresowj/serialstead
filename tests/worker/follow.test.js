/**
 * Following ongoing works from the Worker (`src/worker/follow.ts`): the cron
 * entry, the manual check route, and the guarantees an unattended run needs.
 *
 * The suite is offline by construction. Discovery and appending run through an
 * injected `CrawlFetcher` stub against a real Miniflare D1 (so versions, FTS and
 * word counts are the production ones), and the *production* fetcher is
 * exercised only through Miniflare's `fetchMock`, exactly like
 * `fetchproxy.test.js`.
 *
 * The invariant that drives most of these tests: an unattended run must never
 * import a prefix of a chapter list. The CLI can warn a human and mark the work
 * ongoing; a cron has nobody to read the warning, so a shortfall refuses the
 * whole run and leaves the reason in `works.follow_error`. The guard with the
 * same purpose at chapter scale: a body far under the length the source declares
 * for that chapter is a paywall stub, and it is reported, not appended.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MockAgent } from "undici";

import { bundleModule, createWorker, jsonRequest, seedWork } from "./harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/crawl-cases.json"), "utf8"));

const { followWork, runFollow, createCrawlFetcher, MAX_NEW_CHAPTERS_PER_RUN, WORKER_ADAPTERS } =
  await bundleModule("src/worker/follow.ts");
const { sourceAdapterFor } = await bundleModule("src/worker/crawl.ts");

/** The Worker reads `env.DB` only here; R2 is not needed for these bodies. */
const envOf = (w) => ({ DB: w.db });

// ---- page builders ----------------------------------------------------------
const PROSE =
  "他推开门，屋子里的光线很暗，只有窗外的路灯把影子投在地板上。他站了很久，直到眼睛习惯了黑暗，才看见桌子上那封信。";

function chapterHtml(title, paragraphs = [PROSE]) {
  return [
    `<!doctype html><html lang="zh"><head><title>${title}</title></head><body>`,
    // Nav is page chrome: the body extractor must drop it, not import it.
    '<nav><a href="/book/1">目录</a><a href="/book/1">上一章</a><a href="/book/1">下一章</a></nav>',
    `<div id="content">${paragraphs.map((p) => `<p>${p}</p>`).join("")}</div>`,
    "</body></html>",
  ].join("");
}

/**
 * A chapter body of `count` distinct prose paragraphs (50 words + the index
 * each, so `count * 51` words after cleaning).
 */
function paragraphsHtml(title, count) {
  return chapterHtml(
    title,
    Array.from({ length: count }, (_unused, index) => `${PROSE}${index}`),
  );
}

/**
 * A body long enough to clear the declared-length guard.
 *
 * A long chapter body is useful when a test stub needs real prose rather than
 * a page shell. 34 paragraphs is ~1734 words.
 */
function fullChapterHtml(title) {
  return paragraphsHtml(title, 34);
}

/** A table-of-contents page whose anchors are the chapters. */
function tocHtml(links, { extra = "", total = null } = {}) {
  const anchors = links.map((href) => `<a href="${href}">第${href.match(/[0-9]+/)[0]}章</a>`).join("\n");
  return [
    '<!doctype html><html lang="zh"><head><title>一本书</title></head><body>',
    '<div class="toc">',
    anchors,
    extra,
    total === null ? "" : `<p>共${total}章</p>`,
    "</div></body></html>",
  ].join("");
}

/**
 * A stub transport: an exact URL table plus one fallback body for every other
 * URL (chapter pages are not worth listing one by one). A URL outside both is a
 * test bug, so it throws rather than silently serving prose.
 */
function stubFetcher(pages, log = [], body = null) {
  return {
    async get(url, headers) {
      log.push({ url, headers: headers ?? null });
      const page = pages[url];
      if (page) return { url: page.url ?? url, text: page.text };
      if (body === null) throw new Error(`the stub serves no page for ${url}`);
      return { url, text: body };
    },
  };
}

/** A generic table-of-contents page with three chapters. */
const GENERIC_URL = "https://novel.example/book/1";
const GENERIC_TARGETS = [1, 2, 3].map((n) => `${GENERIC_URL}/${n}.html`);
const GENERIC = {
  url: GENERIC_URL,
  pages: {
    [GENERIC_URL]: {
      url: GENERIC_URL,
      text: tocHtml(["/book/1/1.html", "/book/1/2.html", "/book/1/3.html"]),
    },
  },
};

// ---- DB helpers -------------------------------------------------------------
async function setSource(db, slug, { url, adapter = "generic", lastFollowAt = null }) {
  await db
    .prepare(`UPDATE works SET source_url = ?, source_adapter = ?, last_follow_at = ? WHERE slug = ?`)
    .bind(url, adapter, lastFollowAt, slug)
    .run();
}

async function followColumns(db, slug) {
  return db
    .prepare(`SELECT source_url, source_adapter, last_follow_at, follow_error FROM works WHERE slug = ?`)
    .bind(slug)
    .first();
}

async function chapterRows(db, slug) {
  const { results } = await db
    .prepare(
      `SELECT c.slug, c.title, c.chapter_number, c.source_url, cv.source_filename, cv.version_num,
              cv.content_hash, cv.word_count
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE w.slug = ? AND c.archived_at IS NULL
        ORDER BY c.volume_num, c.chapter_number, c.id`,
    )
    .bind(slug)
    .all();
  return results ?? [];
}

// ---- followWork: appending --------------------------------------------------
test("followWork appends only URLs the work does not already have, through addChapter", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, {
      slug: "followed",
      title: "Followed",
      status: "ongoing",
      chapters: [
        { slug: "001-one", title: "One", body: "第一章的正文，已经在这里了。" },
        { slug: "002-two", title: "Two", body: "第二章的正文，来自同一页。" },
      ],
    });
    await setSource(w.db, "followed", { url: GENERIC_URL, adapter: "generic" });
    // Chapter 2 is already this source's /read/112: the URL, not the title, is
    // what says "we have this one".
    await w.db
      .prepare(`UPDATE chapters SET source_url = ? WHERE slug = ?`)
      .bind(GENERIC_TARGETS[1], "002-two")
      .run();

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "followed", sourceUrl: GENERIC_URL, sourceAdapter: "generic" },
      stubFetcher(GENERIC.pages, log, fullChapterHtml("新章")),
    );

    assert.equal(result.error, null, JSON.stringify(result));
    assert.equal(result.added, GENERIC_TARGETS.length - 1);
    assert.deepEqual(
      result.failed,
      [],
      "a chapter page the stub answers cannot fail",
    );
    // No row is locked, so nothing is skipped.
    assert.equal(result.skipped, 0);
    assert.equal(result.remaining, 0);

    const fetched = log.map((call) => call.url);
    assert.ok(fetched.includes(GENERIC_URL), "discovery revisited the recorded page");
    for (const url of GENERIC_TARGETS) {
      if (url === GENERIC_TARGETS[1]) continue;
      assert.ok(fetched.includes(url), `${url} is new and should have been read`);
    }

    const rows = await chapterRows(w.db, "followed");
    assert.equal(rows.length, 2 + GENERIC_TARGETS.length - 1);
    assert.equal(rows.filter((row) => row.source_url).length, 1 + GENERIC_TARGETS.length - 1);
    const appended = rows.filter((row) => GENERIC_TARGETS.includes(row.source_url) && row.slug !== "002-two");
    assert.equal(appended.length, GENERIC_TARGETS.length - 1);
    // `addChapter` owns the rest of the row: numbering continues, one version,
    // a real hash, and the crawl's own provenance tag.
    for (const row of appended) {
      assert.equal(row.version_num, 1);
      assert.match(row.content_hash, /^[0-9a-f]{64}$/, "a real sha256, not a seed placeholder");
      assert.equal(row.source_filename, "crawl:generic");
      assert.ok(row.word_count > 0);
    }
    assert.deepEqual(
      rows.map((row) => row.chapter_number),
      rows.map((_, index) => index + 1),
      "chapter numbers stay dense from 1",
    );

    // FTS is indexed for the appended text: search finds it like any other chapter.
    const hit = await w.db
      .prepare(
        `SELECT chapter_slug FROM chapters_fts WHERE chapters_fts MATCH ? AND work_slug = ?`,
      )
      .bind('"路灯把影子"', "followed")
      .all();
    assert.ok(hit.results.length >= GENERIC_TARGETS.length - 1, "the appended chapters are searchable");
    const total = await w.db.prepare(`SELECT word_count_total FROM works WHERE slug = ?`).bind("followed").first();
    assert.ok(Number(total.word_count_total) > 0, "the work's word count was recomputed");

    const columns = await followColumns(w.db, "followed");
    assert.ok(columns.last_follow_at, "a clean run still stamps the check");
    assert.equal(columns.follow_error, null);
    assert.equal(columns.source_url, GENERIC_URL, "a check never rewrites the provenance it read");

    // A check is not an edit: the reader's own metadata survives a run.
    const meta = await w.db.prepare(`SELECT title, status, summary, origin FROM works WHERE slug = ?`).bind("followed").first();
    assert.deepEqual(meta, { title: "Followed", status: "ongoing", summary: null, origin: "cli" });
  } finally {
    await w.dispose();
  }
});

test("a chapter whose URL the work already has is not re-fetched or re-added", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "up-to-date", title: "Up To Date", status: "ongoing", chapters: [] });
    await setSource(w.db, "up-to-date", { url: GENERIC_URL, adapter: "generic" });
    // Insert the four known rows directly: they are the library's copy of the
    // same chapters, whatever their titles say.
    const workId = (await w.db.prepare(`SELECT id FROM works WHERE slug = ?`).bind("up-to-date").first()).id;
    for (const [index, url] of GENERIC_TARGETS.entries()) {
      const chapter = await w.db
        .prepare(
          `INSERT INTO chapters (work_id, volume_num, chapter_number, slug, title, updated_at, source_url)
           VALUES (?, 1, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .bind(workId, index + 1, `00${index + 1}-c`, `Chapter ${index + 1}`, new Date().toISOString(), url)
        .first();
      const version = await w.db
        .prepare(
          `INSERT INTO chapter_versions (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)
           VALUES (?, 1, 'x', 'inline', '已有正文已有正文。', NULL, 4, 'crawl:generic', ?) RETURNING id`,
        )
        .bind(chapter.id, new Date().toISOString())
        .first();
      await w.db.prepare(`UPDATE chapters SET active_version_id = ? WHERE id = ?`).bind(version.id, chapter.id).run();
    }

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "up-to-date", sourceUrl: GENERIC_URL, sourceAdapter: "generic" },
      stubFetcher(GENERIC.pages, log, chapterHtml("新章")),
    );

    assert.deepEqual(
      { added: result.added, skipped: result.skipped, remaining: result.remaining, error: result.error },
      { added: 0, skipped: 0, remaining: 0, error: null },
    );
    const fetched = log.map((call) => call.url);
    assert.ok(!fetched.some((url) => GENERIC_TARGETS.includes(url)), "no known chapter was read again");
    assert.equal((await chapterRows(w.db, "up-to-date")).length, GENERIC_TARGETS.length);
  } finally {
    await w.dispose();
  }
});

test("an archived chapter and a stored URL with an anchor both count as already had", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "edge-urls", title: "Edge Urls", status: "ongoing", chapters: [] });
    await setSource(w.db, "edge-urls", { url: GENERIC_URL, adapter: "generic" });
    const workId = (await w.db.prepare(`SELECT id FROM works WHERE slug = ?`).bind("edge-urls").first()).id;
    for (const [index, url] of GENERIC_TARGETS.entries()) {
      const stored = index === 0 ? `${url}#page-2` : url;
      const chapter = await w.db
        .prepare(
          `INSERT INTO chapters (work_id, volume_num, chapter_number, slug, title, updated_at, source_url, archived_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .bind(
          workId,
          index + 1,
          `00${index + 1}-c`,
          `Chapter ${index + 1}`,
          new Date().toISOString(),
          stored,
          // The CLI's `--prune` archives rather than deletes: still had it.
          index === 1 ? new Date().toISOString() : null,
        )
        .first();
      const version = await w.db
        .prepare(
          `INSERT INTO chapter_versions (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)
           VALUES (?, 1, 'x', 'inline', '已有正文已有正文。', NULL, 4, 'crawl:generic', ?) RETURNING id`,
        )
        .bind(chapter.id, new Date().toISOString())
        .first();
      await w.db.prepare(`UPDATE chapters SET active_version_id = ? WHERE id = ?`).bind(version.id, chapter.id).run();
    }

    const before = await w.db
      .prepare(`SELECT COUNT(*) AS n FROM chapters c JOIN works w ON w.id = c.work_id WHERE w.slug = ?`)
      .bind("edge-urls")
      .first();

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "edge-urls", sourceUrl: GENERIC_URL, sourceAdapter: "generic" },
      stubFetcher(GENERIC.pages, log, chapterHtml("新章")),
    );

    assert.equal(result.added, 0, JSON.stringify(result));
    const count = await w.db
      .prepare(`SELECT COUNT(*) AS n FROM chapters c JOIN works w ON w.id = c.work_id WHERE w.slug = ?`)
      .bind("edge-urls")
      .first();
    assert.equal(Number(count.n), Number(before.n), "no fifth chapter over an archived or anchored row");
    assert.deepEqual(log.map((call) => call.url).filter((url) => GENERIC_TARGETS.includes(url)), []);
  } finally {
    await w.dispose();
  }
});

// ---- followWork: the completeness guard ------------------------------------
test("a shortfall against the source's announced total appends nothing and says why", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const links = Array.from({ length: 10 }, (_unused, index) => `/book/1/${index + 1}.html`);
    const pages = { [url]: { url, text: tocHtml(links, { total: 261 }) } };
    await seedWork(w.db, { slug: "long-book", title: "Long Book", status: "ongoing", chapters: [] });
    await setSource(w.db, "long-book", { url, adapter: "generic" });

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "long-book", sourceUrl: url, sourceAdapter: "generic" },
      stubFetcher(pages, log, chapterHtml("第1章 标题1")),
    );

    assert.equal(result.added, 0, "ten of 261 is not a delivery");
    assert.equal(
      result.error,
      "source announced 261 chapters, discovery found 10",
      "the numbers the reader has to compare with the site",
    );
    assert.equal((await chapterRows(w.db, "long-book")).length, 0);
    // Refusing early also means the body pages were never touched.
    assert.deepEqual(log.map((call) => call.url), [url]);
    const columns = await followColumns(w.db, "long-book");
    assert.equal(columns.follow_error, result.error);
    assert.ok(columns.last_follow_at, "a refusal is still a check");
  } finally {
    await w.dispose();
  }
});

test("a generic list with a load-more control and no announced total is refused too", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    // 展开全部 is exactly how a 261-chapter book smuggles 10 chapters past a crawl.
    const pages = { [url]: { url, text: tocHtml(["/book/1/1.html", "/book/1/2.html"], { extra: '<button>展开全部</button>' }) } };
    await seedWork(w.db, { slug: "capped-list", title: "Capped List", status: "ongoing", chapters: [] });
    await setSource(w.db, "capped-list", { url, adapter: "generic" });

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "capped-list", sourceUrl: url, sourceAdapter: "generic" },
      stubFetcher(pages, log, chapterHtml("第一章")),
    );

    assert.equal(result.added, 0);
    assert.match(result.error, /truncated/, result.error ?? "no error");
    assert.equal((await chapterRows(w.db, "capped-list")).length, 0);
    assert.deepEqual(log.map((call) => call.url), [url], "the refusal happens before any body page");
    assert.equal((await followColumns(w.db, "capped-list")).follow_error, result.error);
  } finally {
    await w.dispose();
  }
});

test("a complete generic list is appended — the guard refuses shortfalls, not lists", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const pages = { [url]: { url, text: tocHtml(["/book/1/1.html", "/book/1/2.html"]) } };
    await seedWork(w.db, { slug: "clean-list", title: "Clean List", status: "ongoing", chapters: [] });
    await setSource(w.db, "clean-list", { url, adapter: "generic" });

    const result = await followWork(
      envOf(w),
      { slug: "clean-list", sourceUrl: url, sourceAdapter: "generic" },
      stubFetcher(pages, [], chapterHtml("章")),
    );
    assert.equal(result.error, null, JSON.stringify(result));
    assert.equal(result.added, 2);
    assert.match((await chapterRows(w.db, "clean-list"))[0].source_filename, /^crawl:generic$/);
  } finally {
    await w.dispose();
  }
});

// ---- followWork: per-chapter failures --------------------------------------
test("an empty body or a script-painted page fails that chapter only", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const good = `${url}/1.html`;
    const empty = `${url}/2.html`;
    const painted = `${url}/3.html`;
    const pages = {
      [url]: { url, text: tocHtml(["/book/1/1.html", "/book/1/2.html", "/book/1/3.html"]) },
      [good]: { url: good, text: chapterHtml("第一章") },
      // Site chrome and nothing else: `chapterBody` cleans it down to nothing.
      [empty]: { url: empty, text: '<html><body><div id="content"><p>上一章 目录 下一章</p></div></body></html>' },
      // Two JS-rendering markers mean the text is painted by a script.
      [painted]: {
        url: painted,
        text: '<html><body><div id="content_loading"></div><canvas id="string"></canvas></body></html>',
      },
    };
    await seedWork(w.db, { slug: "shaky", title: "Shaky", status: "ongoing", chapters: [] });
    await setSource(w.db, "shaky", { url, adapter: "generic" });

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "shaky", sourceUrl: url, sourceAdapter: "generic" },
      stubFetcher(pages, log),
    );

    assert.equal(result.added, 1, "the good chapter still lands");
    assert.equal(result.failed.length, 2);
    const byUrl = Object.fromEntries(result.failed.map((row) => [row.url, row.reason]));
    assert.match(byUrl[empty], /no chapter text found on the page \(\d+ characters\)/, byUrl[empty]);
    assert.match(byUrl[painted], /paints the chapter text from a script/, byUrl[painted]);
    assert.match(byUrl[painted], /CLI crawler or paste the chapter/, byUrl[painted]);
    assert.equal(
      result.error,
      `2 of 3 new chapter(s) failed: ${result.failed[0].reason}`,
      "a run with holes is not reported as clean",
    );
    const columns = await followColumns(w.db, "shaky");
    assert.equal(columns.follow_error, result.error);
    assert.ok(columns.last_follow_at);
    assert.equal((await chapterRows(w.db, "shaky")).length, 1);
  } finally {
    await w.dispose();
  }
});

// ---- followWork: per-chapter fetch failures -------------------------------
test("a fetch that throws costs one chapter, not the run", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const good = `${url}/1.html`;
    const pages = {
      [url]: { url, text: tocHtml(["/book/1/1.html", "/book/1/2.html"]) },
      [good]: { url: good, text: chapterHtml("第一章") },
    };
    await seedWork(w.db, { slug: "half-up", title: "Half Up", status: "ongoing", chapters: [] });
    await setSource(w.db, "half-up", { url, adapter: "generic" });

    const log = [];
    const flaky = {
      async get(target, headers) {
        log.push({ url: target, headers: headers ?? null });
        const page = pages[target];
        if (page) return { url: target, text: page.text };
        throw new Error(`connect ECONNREFUSED ${new URL(target).host}`);
      },
    };
    const result = await followWork(envOf(w), { slug: "half-up", sourceUrl: url, sourceAdapter: "generic" }, flaky);

    assert.equal(result.added, 1);
    assert.equal(result.failed.length, 1);
    assert.match(result.failed[0].reason, /ECONNREFUSED/);
    assert.match(result.error, /1 of 2 new chapter\(s\) failed/);
  } finally {
    await w.dispose();
  }
});

// ---- followWork: the per-run cap -------------------------------------------
test("twenty chapters per run, the rest wait for the next tick", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const count = MAX_NEW_CHAPTERS_PER_RUN + 5;
    const links = Array.from({ length: count }, (_unused, index) => `/book/1/${index + 1}.html`);
    const pages = { [url]: { url, text: tocHtml(links) } };
    await seedWork(w.db, { slug: "big-drop", title: "Big Drop", status: "ongoing", chapters: [] });
    await setSource(w.db, "big-drop", { url, adapter: "generic" });

    const log = [];
    const first = await followWork(
      envOf(w),
      { slug: "big-drop", sourceUrl: url, sourceAdapter: "generic" },
      stubFetcher(pages, log, chapterHtml("章")),
    );
    assert.equal(first.added, MAX_NEW_CHAPTERS_PER_RUN, "the cap is a cap");
    assert.equal(first.remaining, 5, "and says how many are left");
    assert.equal(first.error, null);
    assert.equal((await chapterRows(w.db, "big-drop")).length, MAX_NEW_CHAPTERS_PER_RUN);

    // The next run picks up exactly what this one left, with no duplicates.
    const second = await followWork(
      envOf(w),
      { slug: "big-drop", sourceUrl: url, sourceAdapter: "generic" },
      stubFetcher(pages, [], chapterHtml("章")),
    );
    assert.equal(second.added, 5);
    assert.equal(second.remaining, 0);
    const rows = await chapterRows(w.db, "big-drop");
    assert.equal(rows.length, count);
    assert.deepEqual(new Set(rows.map((row) => row.source_url)).size, count, "no chapter twice");
    assert.deepEqual(
      rows.map((row) => row.chapter_number),
      Array.from({ length: count }, (_unused, index) => index + 1),
    );
  } finally {
    await w.dispose();
  }
});

test("a failure at discovery still stamps the work and leaves the chapters alone", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "gone", title: "Gone", status: "ongoing", chapters: [{ slug: "001-a", title: "A", body: "已有正文。" }] });
    await setSource(w.db, "gone", { url: "https://novel.example/book/1", adapter: "generic", lastFollowAt: "2001-01-01T00:00:00.000Z" });

    const log = [];
    const result = await followWork(
      envOf(w),
      { slug: "gone", sourceUrl: "https://novel.example/book/1", sourceAdapter: "generic" },
      stubFetcher({}, log), // the stub has no page at all: discovery throws
    );

    assert.ok(result.error, "the reader gets a reason");
    assert.equal(result.added, 0);
    const columns = await followColumns(w.db, "gone");
    assert.equal(columns.follow_error, result.error);
    assert.notEqual(columns.last_follow_at, "2001-01-01T00:00:00.000Z", "the stamp moved to now");
    assert.equal((await chapterRows(w.db, "gone")).length, 1, "the work is otherwise untouched");
  } finally {
    await w.dispose();
  }
});

test("a work with no source URL reports it instead of guessing one", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "imported", title: "Imported", status: "ongoing", chapters: [] });
    const result = await followWork(envOf(w), { slug: "imported", sourceUrl: "", sourceAdapter: null }, stubFetcher({}));
    assert.equal(result.added, 0);
    assert.match(result.error, /no source URL/);
    assert.ok((await followColumns(w.db, "imported")).last_follow_at);
  } finally {
    await w.dispose();
  }
});

// ---- runFollow --------------------------------------------------------------
test("runFollow picks ongoing, source-backed, Worker-readable works — oldest check first", async () => {
  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const pages = { [url]: { url, text: tocHtml(["/book/1/1.html", "/book/1/2.html"]) } };

    // Six candidates; only four of them are followable, and only three per run.
    await seedWork(w.db, { slug: "never-checked", title: "Never Checked", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "long-ago", title: "Long Ago", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "yesterday", title: "Yesterday", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "today", title: "Today", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "completed", title: "Completed", status: "completed", chapters: [] });
    await seedWork(w.db, { slug: "no-source", title: "No Source", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "cli-only", title: "Cli Only", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "archived", title: "Archived", status: "ongoing", chapters: [] });

    await setSource(w.db, "never-checked", { url, adapter: "generic" });
    await setSource(w.db, "long-ago", { url, adapter: "generic", lastFollowAt: "2020-01-01T00:00:00.000Z" });
    await setSource(w.db, "yesterday", { url, adapter: "generic", lastFollowAt: "2024-01-01T00:00:00.000Z" });
    await setSource(w.db, "today", { url, adapter: "generic", lastFollowAt: "2026-01-01T00:00:00.000Z" });
    await setSource(w.db, "completed", { url, adapter: "generic" });
    await setSource(w.db, "cli-only", { url, adapter: "cli-only.example" });
    await setSource(w.db, "archived", { url, adapter: "generic" });
    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE slug = 'archived'`).bind(new Date().toISOString()).run();

    const log = [];
    const result = await runFollow(envOf(w), stubFetcher(pages, log, chapterHtml("章")));

    assert.deepEqual(
      result.checked.map((row) => row.slug),
      ["never-checked", "long-ago", "yesterday"],
      "NULL last_follow_at first, then ascending, three at most",
    );
    assert.equal(result.checked.length, 3);
    assert.equal(result.added, 6, "two chapters per work");
    for (const row of result.checked) {
      assert.equal(row.added, 2);
      assert.equal(row.error, null);
    }
    // The ones that were not eligible stay exactly as they were.
    for (const slug of ["today", "completed", "no-source", "cli-only", "archived"]) {
      const columns = await followColumns(w.db, slug);
      assert.equal(columns.last_follow_at, slug === "today" ? "2026-01-01T00:00:00.000Z" : null, `${slug} was not touched`);
    }
    assert.equal((await chapterRows(w.db, "today")).length, 0);
    assert.ok(log.length >= 9, "the run made its requests through one polite fetcher");
  } finally {
    await w.dispose();
  }
});

test("runFollow: one work's failure never stops the works after it", async () => {
  const w = await createWorker();
  try {
    const good = "https://novel.example/book/1";
    const broken = "https://novel.example/book/2";
    const pages = {
      [good]: { url: good, text: tocHtml(["/book/1/1.html", "/book/1/2.html"]) },
      // The page is there but has no chapter links: discovery refuses it.
      [broken]: { url: broken, text: '<html><body><p>nothing to see</p></body></html>' },
    };
    await seedWork(w.db, { slug: "b-broken", title: "B Broken", status: "ongoing", chapters: [] });
    await seedWork(w.db, { slug: "a-good", title: "A Good", status: "ongoing", chapters: [] });
    await setSource(w.db, "b-broken", { url: broken, adapter: "generic", lastFollowAt: "2020-01-01T00:00:00.000Z" });
    await setSource(w.db, "a-good", { url: good, adapter: "generic", lastFollowAt: "2021-01-01T00:00:00.000Z" });

    const result = await runFollow(envOf(w), stubFetcher(pages, [], chapterHtml("章")));

    assert.equal(result.checked.length, 2);
    const brokenRow = result.checked.find((row) => row.slug === "b-broken");
    const goodRow = result.checked.find((row) => row.slug === "a-good");
    assert.ok(brokenRow.error, "the failure is reported");
    assert.equal(brokenRow.added, 0);
    assert.equal(goodRow.added, 2, "and the next work is still read");
    assert.equal((await chapterRows(w.db, "a-good")).length, 2);
    assert.ok((await followColumns(w.db, "b-broken")).follow_error, "the failing work keeps its reason");
  } finally {
    await w.dispose();
  }
});

// ---- the scheduled entry ----------------------------------------------------
test("the cron entry runs the follow in waitUntil", async () => {
  const worker = await bundleModule("src/worker/index.ts");
  assert.equal(typeof worker.default.scheduled, "function", "a scheduled handler is exported");
  assert.equal(typeof worker.default.fetch, "function", "the fetch handler is the same app as before");

  const w = await createWorker();
  try {
    const url = "https://novel.example/book/1";
    const pages = { [url]: { url, text: tocHtml(["/book/1/1.html", "/book/1/2.html"]) } };
    await seedWork(w.db, { slug: "cron-work", title: "Cron Work", status: "ongoing", chapters: [] });
    await setSource(w.db, "cron-work", { url, adapter: "generic" });

    const awaited = [];
    const ctx = { waitUntil: (promise) => awaited.push(promise), passThroughOnException() {} };
    worker.default.scheduled({ cron: "0 */6 * * *", scheduledTime: Date.now() }, envOf(w), ctx, stubFetcher(pages, [], chapterHtml("章")));
    assert.equal(awaited.length, 1, "the run is handed to waitUntil, not awaited inline");
    const [result] = await Promise.all(awaited);

    assert.equal(result.added, 2);
    assert.deepEqual(result.checked.map((row) => row.slug), ["cron-work"]);
    assert.ok((await followColumns(w.db, "cron-work")).last_follow_at);
    assert.equal((await chapterRows(w.db, "cron-work")).length, 2);
  } finally {
    await w.dispose();
  }
});

// ---- the production fetcher -------------------------------------------------
test("createCrawlFetcher: browser headers, the page cap, and one retry", async () => {
  const seen = [];
  const responses = [
    new Response("gateway", { status: 503 }),
    new Response("<html><body><p>第一章 正文。</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
  ];
  const fetcher = createCrawlFetcher({
    delayMs: 0,
    retryBackoffMs: 0,
    sleep: async () => {},
    fetch: async (url, init) => {
      seen.push({ url, headers: init?.headers ?? {}, signal: init?.signal });
      return responses[seen.length - 1];
    },
  });

  const page = await fetcher.get("https://novel.example/book/1");
  assert.equal(seen.length, 2, "a 5xx is retried exactly once");
  assert.equal(page.url, "https://novel.example/book/1");
  assert.match(page.text, /第一章 正文/);
  assert.match(seen[0].headers["User-Agent"], /^Mozilla\/5\.0/);
  assert.match(seen[0].headers["Accept-Language"], /^zh-CN/);
  assert.ok(seen[0].headers.Accept.includes("text/html"));
  assert.ok(seen[0].signal, "every request carries a timeout signal");

  // A host that never answers is reported, not retried forever.
  let attempts = 0;
  const down = createCrawlFetcher({
    delayMs: 0,
    retryBackoffMs: 0,
    sleep: async () => {},
    fetch: async () => {
      attempts += 1;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(() => down.get("https://novel.example/book/2"), (error) => {
    assert.equal(error.name, "CrawlError");
    assert.match(error.message, /Could not fetch/);
    return true;
  }, "the retry is finite, then it reports");
  assert.equal(attempts, 2, "a connection failure is retried once as well");
});

test("createCrawlFetcher: a 404 is a CrawlError, never a silent empty page", async () => {
  const fetcher = createCrawlFetcher({
    delayMs: 0,
    retryBackoffMs: 0,
    sleep: async () => {},
    fetch: async () => new Response("nope", { status: 404 }),
  });
  await assert.rejects(() => fetcher.get("https://novel.example/book/1"), (error) => {
    assert.equal(error.name, "CrawlError");
    assert.match(error.message, /Fetch failed \(404\)/);
    assert.match(error.hint, /removed or renamed/);
    return true;
  });
});

test("createCrawlFetcher: a declared size over the cap never reads the body", async () => {
  let requests = 0;
  const fetcher = createCrawlFetcher({
    delayMs: 0,
    maxBytes: 1000,
    // A response with a declared length and no body at all: the guard must
    // answer from the header alone. (Node's `Response` starts flowing a given
    // stream eagerly, so a counting stream could not prove the point.)
    fetch: async () => {
      requests += 1;
      return new Response(null, { status: 200, headers: { "content-length": "2048" } });
    },
  });
  await assert.rejects(() => fetcher.get("https://novel.example/big"), (error) => {
    assert.equal(error.name, "CrawlError");
    assert.match(error.message, /over the 1000 byte page limit/, "the declared-size guard answered");
    return true;
  });
  assert.equal(requests, 1, "an oversized page is refused, not retried");
});

test("createCrawlFetcher: a lying content-length is caught by the stream count", async () => {
  const fetcher = createCrawlFetcher({
    delayMs: 0,
    maxBytes: 1000,
    fetch: async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-length": "600" } });
    },
  });
  await assert.rejects(() => fetcher.get("https://novel.example/liar"), (error) => {
    assert.match(error.message, /larger than the 1000 byte page limit/);
    return true;
  });
});

test("createCrawlFetcher: only http and https, and the spacing is real", async () => {
  const waits = [];
  const fetcher = createCrawlFetcher({
    delayMs: 40,
    sleep: async (ms) => {
      waits.push(ms);
    },
    fetch: async (url) => new Response(`<p>${url}</p>`, { headers: { "content-type": "text/html" } }),
  });
  await assert.rejects(() => fetcher.get("ftp://novel.example/book"), (error) => {
    assert.equal(error.name, "CrawlError");
    assert.match(error.message, /non-HTTP/);
    return true;
  });
  await assert.rejects(() => fetcher.get("javascript:alert(1)"), /CrawlError|Not a valid/, "no scheme tricks");

  await fetcher.get("http://novel.example/a");
  await fetcher.get("http://novel.example/b");
  assert.equal(waits.length, 1, "the second request waits once");
  assert.ok(waits[0] > 0 && waits[0] <= 40, `two requests are never issued back to back (waited ${waits[0]}ms)`);
});

test("createCrawlFetcher: the charset is honoured, not assumed UTF-8", async () => {
  const fetcher = createCrawlFetcher({
    delayMs: 0,
    fetch: async () => new Response("<p>正文</p>", { headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  assert.equal((await fetcher.get("https://novel.example/1")).text, "<p>正文</p>");

  // A GBK body: those four bytes are not valid UTF-8, so `response.text()`
  // would have produced replacement characters. This host family is the reason
  // the fetcher decodes with the declared label, like the CLI's `_decode`.
  const gbkBytes = new Uint8Array([0x3c, 0x70, 0x3e, 0xd5, 0xc2, 0xb3, 0xcc, 0x3c, 0x2f, 0x70, 0x3e]);
  const legacy = createCrawlFetcher({
    delayMs: 0,
    fetch: async () => new Response(gbkBytes, { headers: { "content-type": "text/html; charset=gbk" } }),
  });
  assert.equal((await legacy.get("https://novel.example/2")).text, "<p>章程</p>");

  // No header label: the `<meta charset>` sniff carries it.
  const sniffed = new TextEncoder().encode('<html><head><meta charset="gbk"></head><body><p>x</p></body></html>');
  const sniffFetcher = createCrawlFetcher({
    delayMs: 0,
    fetch: async () => new Response(sniffed, { headers: { "content-type": "text/html" } }),
  });
  assert.match((await sniffFetcher.get("https://novel.example/3")).text, /meta charset="gbk"/);
});

// ---- the route --------------------------------------------------------------
const followRoute = (w, slug) => jsonRequest(w.fetch, `/api/works/${slug}/follow`, { method: "POST" });

test("POST /api/works/:slug/follow needs a write-authorized caller", async () => {
  const w = await createWorker({ devBypass: false });
  try {
    await seedWork(w.db, { slug: "locked-route", title: "Locked Route", status: "ongoing", chapters: [] });
    await setSource(w.db, "locked-route", { url: "https://novel.example/book/1", adapter: "generic" });
    const res = await followRoute(w, "locked-route");
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "unauthorized");
  } finally {
    await w.dispose();
  }
});

test("POST /api/works/:slug/follow answers 404 for a missing or archived work", async () => {
  const w = await createWorker();
  try {
    assert.equal((await followRoute(w, "nope")).status, 404);

    await seedWork(w.db, { slug: "archived-route", title: "Archived Route", chapters: [] });
    await setSource(w.db, "archived-route", { url: "https://novel.example/book/1", adapter: "generic" });
    await w.db.prepare(`UPDATE works SET archived_at = ? WHERE slug = 'archived-route'`).bind(new Date().toISOString()).run();
    assert.equal((await followRoute(w, "archived-route")).status, 404);
  } finally {
    await w.dispose();
  }
});

test("POST /api/works/:slug/follow answers 409 when there is no source to follow", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "local-copy", title: "Local Copy", status: "ongoing", chapters: [] });
    const res = await followRoute(w, "local-copy");
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error.code, "no_source_url");
    assert.match(body.error.message, /source URL/);
    // Nothing was checked, so nothing was stamped.
    assert.equal((await followColumns(w.db, "local-copy")).last_follow_at, null);
  } finally {
    await w.dispose();
  }
});

test("the manual route runs the same follow as the cron, through the real fetcher", async () => {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const w = await createWorker({ fetchMock: mock });
  try {
    const url = "https://novel.example/book/1";
    mock.get("https://novel.example").intercept({ path: "/book/1", method: "GET" }).reply(
      200,
      tocHtml(["/book/1/1.html", "/book/1/2.html"]),
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
    for (const [index, chapter] of ["1", "2"].entries()) {
      mock.get("https://novel.example")
        .intercept({ path: `/book/1/${chapter}.html`, method: "GET" })
        .reply(200, chapterHtml(`第${index + 1}章`), { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    await seedWork(w.db, { slug: "manual", title: "Manual", status: "ongoing", chapters: [] });
    await setSource(w.db, "manual", { url, adapter: "generic" });

    const res = await followRoute(w, "manual");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.slug, "manual");
    assert.equal(body.added, 2, "the production fetcher reached the mocked host");
    assert.equal(body.error, null);
    assert.deepEqual(body.failed, []);
    assert.equal(body.remaining, 0);

    const rows = await chapterRows(w.db, "manual");
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.source_url), [`${url}/1.html`, `${url}/2.html`]);
    const detail = await (await w.fetch("/api/works/manual")).json();
    assert.equal(detail.work.sourceUrl, url);
    assert.ok(detail.work.lastFollowAt);
    assert.equal(detail.work.followError, null);
  } finally {
    await w.dispose();
    await mock.close();
  }
});

// ---- the metadata half ------------------------------------------------------
const patchWork = (w, slug, payload) => jsonRequest(w.fetch, `/api/works/${slug}`, { method: "PATCH", body: payload });

test("a saved source URL carries the adapter the cron selects on", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "typed-source", title: "Typed Source", status: "ongoing", chapters: [] });

    const known = await patchWork(w, "typed-source", { sourceUrl: "https://novel.example/book/1" });
    assert.equal(known.status, 200);
    let detail = await (await w.fetch("/api/works/typed-source")).json();
    assert.equal(detail.work.sourceAdapter, "generic", "the same token `ingest` writes from .source.json");
    assert.ok(WORKER_ADAPTERS.includes(detail.work.sourceAdapter), "so the cron can select this work");
    assert.equal(detail.work.sourceUrl, "https://novel.example/book/1");

    const plain = await patchWork(w, "typed-source", { sourceUrl: "https://other.example/book/2" });
    assert.equal(plain.status, 200);
    detail = await (await w.fetch("/api/works/typed-source")).json();
    assert.equal(detail.work.sourceAdapter, "generic");

    const cleared = await patchWork(w, "typed-source", { sourceUrl: "" });
    assert.equal(cleared.status, 200);
    const columns = await followColumns(w.db, "typed-source");
    assert.equal(columns.source_url, null);
    assert.equal(columns.source_adapter, null, "no adapter without a source");

    for (const bad of ["not a url", "ftp://novel.example/x", "javascript:alert(1)"]) {
      const res = await patchWork(w, "typed-source", { sourceUrl: bad });
      assert.equal(res.status, 400, `${bad} must not be stored`);
    }
  } finally {
    await w.dispose();
  }
});

test("the adapter token agrees with what discovery reports", () => {
  let pinned = 0;
  for (const entry of FIXTURE.discovery) {
    const expected = entry.expected;
    if (!expected || !expected.source) continue;
    if (entry.options && entry.options.adapter) continue;
    assert.equal(
      sourceAdapterFor(entry.url),
      expected.source,
      `${entry.name}: works.source_adapter must equal Discovery.source`,
    );
    pinned += 1;
  }
  assert.ok(pinned >= 4, "the fixture must keep pinning this agreement");
  assert.equal(sourceAdapterFor("https://novel.example/book/1"), "generic");
});

test("getWorkDetail exposes the provenance columns for a work that has none", async () => {
  const w = await createWorker();
  try {
    await seedWork(w.db, { slug: "plain", title: "Plain", chapters: [] });
    const detail = await (await w.fetch("/api/works/plain")).json();
    assert.deepEqual(
      {
        sourceUrl: detail.work.sourceUrl,
        sourceAdapter: detail.work.sourceAdapter,
        lastFollowAt: detail.work.lastFollowAt,
        followError: detail.work.followError,
      },
      { sourceUrl: null, sourceAdapter: null, lastFollowAt: null, followError: null },
    );
  } finally {
    await w.dispose();
  }
});
