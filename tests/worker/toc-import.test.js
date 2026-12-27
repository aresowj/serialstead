/**
 * Direct table-of-contents import: `POST /api/import/toc` discovers the chapter
 * links, `POST /api/import/toc/chapters` fetches one batch, and the ordinary
 * `POST /api/import` commits the reviewed result with its `sourceUrl`.
 *
 * The Worker side is exercised through Miniflare + an undici MockAgent, so the
 * production fetcher, host guard and HTML extraction all run. The two halves
 * are also tested directly through `bundleModule`, which keeps the rules
 * (all-or-nothing batches, truncated-body refusal, no partial lists) cheap to
 * assert.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { MockAgent } from "undici";

import { bundleModule, createWorker, jsonRequest, seedWork } from "./harness.mjs";

const { discoverToc, fetchTocChapters, MAX_TOC_BATCH } = await bundleModule("src/worker/tocimport.ts");
const json = (res) => res.json();

const PROSE =
  "他推开门，屋子里的光线很暗，只有窗外的路灯把影子投在地板上。他站了很久，直到眼睛习惯了黑暗，才看见桌子上那封信。";
const BASE = "https://novel.example";

function chapterHtml(title) {
  return [
    `<!doctype html><html lang="zh"><head><title>${title}</title></head><body>`,
    `<nav><a href="/book/1">目录</a></nav>`,
    `<article><h1>${title}</h1><p>${PROSE}</p><p>${PROSE}</p></article>`,
    "</body></html>",
  ].join("");
}

function tocHtml(count = 3, extra = "", book = "1") {
  const anchors = Array.from({ length: count }, (_unused, index) =>
    `<a href="/book/${book}/${index + 1}.html">第${index + 1}章</a>`).join("\n");
  return [
    '<!doctype html><html lang="zh"><head><title>目录之书 - 示例站</title></head><body>',
    `<div class="toc">${anchors}</div>`,
    extra,
    "</body></html>",
  ].join("");
}

function stubFetcher(pages) {
  return {
    async get(url) {
      const page = pages[url];
      if (page === undefined) throw new Error(`no stub for ${url}`);
      return { url, text: page };
    },
  };
}

async function withMock(fn) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const w = await createWorker({ fetchMock: mock });
  try {
    return await fn(w, mock);
  } finally {
    await w.dispose();
    await mock.close();
  }
}

const discoverRoute = (w, body) =>
  jsonRequest(w.fetch, "/api/import/toc", { method: "POST", body });

const fetchRoute = (w, body) =>
  jsonRequest(w.fetch, "/api/import/toc/chapters", { method: "POST", body });

test("discovery returns the chapter links and metadata, writing nothing", () =>
  withMock(async (w, mock) => {
    mock.get(BASE).intercept({ path: "/book/1", method: "GET" })
      .reply(200, tocHtml(3), { headers: { "content-type": "text/html; charset=utf-8" } });

    const res = await discoverRoute(w, { url: `${BASE}/book/1` });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.equal(body.sourceUrl, `${BASE}/book/1`);
    assert.equal(body.sourceAdapter, "generic");
    assert.match(body.title, /目录之书/);
    assert.equal(body.chapters.length, 3);
    assert.deepEqual(
      body.chapters.map((chapter) => chapter.url),
      [1, 2, 3].map((n) => `${BASE}/book/1/${n}.html`),
    );
    assert.deepEqual(body.chapters.map((chapter) => chapter.title), ["第1章", "第2章", "第3章"]);
    assert.equal(body.batchSize, MAX_TOC_BATCH);
    assert.equal(body.maxChapters, 200);
    assert.equal(body.blocked, 0);

    const count = await w.db.prepare(`SELECT COUNT(*) AS n FROM works`).first();
    assert.equal(Number(count.n), 0, "discovery never creates a work");
  }));

test("a TOC that advertises a load-more control is refused rather than imported in part", () =>
  withMock(async (w, mock) => {
    mock.get(BASE).intercept({ path: "/book/2", method: "GET" })
      .reply(200, tocHtml(2, "<button>展开全部</button>"), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const res = await discoverRoute(w, { url: `${BASE}/book/2` });
    assert.equal(res.status, 409);
    const body = await json(res);
    assert.equal(body.error.code, "incomplete_toc");
    assert.match(body.error.message, /load-more|truncated/);
  }));

test("a chapter batch keeps document order and cleans the page to its prose", () =>
  withMock(async (w, mock) => {
    for (const n of [1, 2]) {
      mock.get(BASE).intercept({ path: `/book/1/${n}.html`, method: "GET" })
        .reply(200, chapterHtml(`第${n}章`), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    const res = await fetchRoute(w, {
      chapters: [1, 2].map((n) => ({ url: `${BASE}/book/1/${n}.html` })),
    });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.deepEqual(body.chapters.map((chapter) => chapter.url), [
      `${BASE}/book/1/1.html`,
      `${BASE}/book/1/2.html`,
    ]);
    for (const chapter of body.chapters) {
      assert.match(chapter.body, /他推开门/);
      assert.doesNotMatch(chapter.body, /目录<\/a>|上一章|下一章/, "navigation is not prose");
    }
  }));

test("one bad page refuses the whole batch, so a book never imports with holes", async () => {
  const fetcher = stubFetcher({
    [`${BASE}/a`]: chapterHtml("A"),
    [`${BASE}/b`]: "<html><body><p>short</p></body></html>",
  });
  const result = await fetchTocChapters(
    [{ url: `${BASE}/a` }, { url: `${BASE}/b` }],
    { fetcher },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "chapter_fetch_failed");
  assert.match(result.message, /2 of 2|1 of 2/);
  assert.equal(result.failed.length, 1);
});

test("a body far under the source's declared length is a paywall stub, not a chapter", async () => {
  const fetcher = stubFetcher({ [`${BASE}/short`]: chapterHtml("Short") });
  const result = await fetchTocChapters(
    [{ url: `${BASE}/short`, wordCount: 5000 }],
    { fetcher },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /paywall|truncated/);
});

test("batches are capped, and a URL outside https/public hosts is rejected", async () => {
  const tooMany = await fetchTocChapters(
    Array.from({ length: MAX_TOC_BATCH + 1 }, (_unused, index) => ({ url: `${BASE}/${index}` })),
    { fetcher: stubFetcher({}) },
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.status, 400);

  for (const url of ["http://novel.example/a", "https://127.0.0.1/a", "https://localhost/a", "not a url"]) {
    const result = await fetchTocChapters([{ url }], { fetcher: stubFetcher({}) });
    assert.equal(result.ok, false, url);
    if (!result.ok) assert.equal(result.status, 502);
  }
});

test("discovery runs the same host guard before any request", async () => {
  for (const url of ["http://novel.example/book/1", "https://127.0.0.1/book/1", "https://db.internal/book/1"]) {
    const result = await discoverToc(url, { fetcher: stubFetcher({}) });
    assert.equal(result.ok, false, url);
    if (!result.ok) assert.equal(result.status, 400);
  }
});

test("the route needs the write gate", async () => {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const w = await createWorker({ devBypass: false, fetchMock: mock });
  try {
    assert.equal((await discoverRoute(w, { url: `${BASE}/book/1` })).status, 401);
    assert.equal((await fetchRoute(w, { chapters: [{ url: `${BASE}/a` }] })).status, 401);
  } finally {
    await w.dispose();
    await mock.close();
  }
});

test("end to end: discovered chapters import with the source URL the follow cron reads", () =>
  withMock(async (w, mock) => {
    mock.get(BASE).intercept({ path: "/book/9", method: "GET" })
      .reply(200, tocHtml(3, "", "9"), { headers: { "content-type": "text/html; charset=utf-8" } });
    const discovered = await json(await discoverRoute(w, { url: `${BASE}/book/9` }));

    for (const chapter of discovered.chapters) {
      const path = new URL(chapter.url).pathname;
      mock.get(BASE).intercept({ path, method: "GET" })
        .reply(200, chapterHtml(chapter.title), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    const fetched = await json(await fetchRoute(w, {
      chapters: discovered.chapters.map((chapter) => ({ url: chapter.url, wordCount: chapter.wordCount })),
    }));
    assert.equal(fetched.chapters.length, 3);

    const imported = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: {
        mode: "new",
        work: {
          title: discovered.title,
          kind: "novel",
          status: "ongoing",
          sourceUrl: discovered.sourceUrl,
          tags: ["web"],
        },
        chapters: fetched.chapters.map((chapter, index) => ({
          title: discovered.chapters[index].title,
          body: chapter.body,
          // The wizard sends the page each chapter came from.
          sourceUrl: chapter.url,
        })),
      },
    });
    assert.equal(imported.status, 201);
    const result = await json(imported);
    assert.equal(result.chapters, 3);

    const detail = await json(await w.fetch(`/api/works/${encodeURIComponent(result.work.slug)}`));
    assert.equal(detail.work.sourceUrl, `${BASE}/book/9`);
    assert.equal(detail.work.sourceAdapter, "generic");
    assert.equal(detail.chapters.length, 3);
    assert.equal(detail.work.status, "ongoing");

    // The per-chapter URLs are what the follow cron's "already have it" test
    // reads; without them the first Check for updates would append the book
    // a second time.
    const urls = await w.db.prepare(
      `SELECT c.source_url AS url FROM chapters c JOIN works w ON w.id = c.work_id WHERE w.slug = ? ORDER BY c.chapter_number`,
    ).bind(result.work.slug).all();
    assert.deepEqual(
      urls.results.map((row) => row.url),
      [1, 2, 3].map((n) => `${BASE}/book/9/${n}.html`),
    );

    // And the check that reads them must find nothing new: the source's list
    // is unchanged, so re-reading the book would double it.
    mock.get(BASE).intercept({ path: "/book/9", method: "GET" })
      .reply(200, tocHtml(3, "", "9"), { headers: { "content-type": "text/html; charset=utf-8" } });
    const followed = await json(await jsonRequest(w.fetch, `/api/works/${result.work.slug}/follow`, { method: "POST" }));
    assert.equal(followed.added, 0, "a TOC import is not re-appended by the next check");
    assert.equal(followed.error, null);
    const after = await w.db.prepare(`SELECT COUNT(*) AS n FROM chapters c JOIN works w ON w.id = c.work_id WHERE w.slug = ?`)
      .bind(result.work.slug).first();
    assert.equal(Number(after.n), 3);
  }));

test("an imported source URL is validated like a PATCH, not trusted from the client", () =>
  withMock(async (w) => {
    await seedWork(w.db, { slug: "exists", title: "Exists" });
    const res = await jsonRequest(w.fetch, "/api/import", {
      method: "POST",
      body: {
        mode: "new",
        work: { title: "Bad Source", sourceUrl: "javascript:alert(1)" },
        chapters: [{ title: "One", body: "Some body text." }],
      },
    });
    assert.equal(res.status, 400);
    const body = await json(res);
    assert.equal(body.error.code, "import_failed");
    assert.match(body.error.message, /sourceUrl/);
    const count = await w.db.prepare(`SELECT COUNT(*) AS n FROM works WHERE title = 'Bad Source'`).first();
    assert.equal(Number(count.n), 0, "a rejected source never leaves a work behind");
  }));
