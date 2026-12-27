/**
 * UI smoke tests: render the home and reader views in jsdom against mocked API
 * responses. These catch import errors, template mistakes, and the reader's
 * paragraph/anchor wiring without a browser.
 */

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const dom = new JSDOM(
  `<!doctype html><html><head><title>Library</title></head><body><div id="app"></div><div id="toast-region"></div></body></html>`,
  { url: "https://library.test/", pretendToBeVisual: true },
);

globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.location = dom.window.location;
globalThis.history = dom.window.history;
globalThis.localStorage = dom.window.localStorage;
// Every assertion in this file reads the English chrome, so pin the UI
// locale before any view module is imported. i18n reads its choice at
// import time; production defaults to Simplified Chinese.
globalThis.localStorage.setItem("library.locale.v1", JSON.stringify("en"));
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

dom.window.matchMedia = (query) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});
dom.window.scrollTo = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const WORK = {
  id: 7,
  slug: "demo",
  title: "Demo Novel",
  author: "A. Writer",
  kind: "novel",
  status: "completed",
  summary: "A demo.",
  coverUrl: null,
  wordCountTotal: 1200,
  chapterCount: 2,
  tags: ["fantasy"],
  favorite: false,
  progress: {
    workId: 7,
    chapterId: 70,
    chapterSlug: "001-start",
    chapterTitle: "Start",
    paragraphIndex: 0,
    scrollRatio: 0.25,
    updatedAt: new Date().toISOString(),
  },
};

const CHAPTER = {
  work: { id: 7, slug: "demo", title: "Demo Novel", kind: "novel" },
  chapter: {
    id: 70,
    slug: "001-start",
    title: "Start",
    volumeNum: 1,
    volumeLabel: null,
    chapterNumber: 1,
    activeVersionId: 700,
  },
  version: {
    id: 700,
    versionNum: 1,
    contentHash: "abc123",
    storageMode: "inline",
    wordCount: 40,
    createdAt: new Date().toISOString(),
    sourceFilename: "001-start.md",
  },
  body: "# Start\n\nFirst paragraph with a distinctive phrase.\n\nSecond paragraph.\n\n> A quote block.\n\n- one\n- two",
  prev: null,
  next: { slug: "002-next", title: "Next" },
  bookmarks: [
    {
      id: 1,
      work_id: 7,
      chapter_id: 70,
      version_id: 700,
      kind: "highlight",
      paragraph_index: 1,
      char_offset: 0,
      scroll_ratio: 0.2,
      quote_exact: "distinctive",
      quote_prefix: "First paragraph with a ",
      quote_suffix: " phrase.",
      label: null,
      note: null,
      color: "amber",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ],
  illustrations: [],
};

/** What a paragraph illustrating call answers; tests opt a slot in here. */
let illustrationSlots = [];

/** What `/api/works?favorite=1` answers; a test opts a work in here. */
let favorites = [];
/** Fields merged into the mocked catalog item / work detail. The badge tests
 *  use these to answer `newChapters` (and to drop `progress`); every other
 *  test sees the default shape. */
let catalogExtra = {};
let detailExtra = {};
/** Crawl provenance merged into the detail's `work` object. A work with none
 *  (the default) has no source URL to follow, so the page offers no check. */
let sourceFields = {};
/** What `POST /api/works/:slug/follow` answers. */
let followOutcome = { ok: true, slug: "demo", added: 2, skipped: 0, failed: [], error: null, remaining: 0 };
/** What `/api/taxonomy` answers. The default is the tag set the works already
 *  imply, so every other test sees the chip row it saw before. */
let taxonomyTags = [{ name: "fantasy", category: "general", count: 1 }];
let taxonomyCollections = [];
/** What `POST /api/tags/merge` answers. */
let mergeOutcome = { ok: true, name: "noir", sources: 2, moves: 4 };
/** What `POST /api/works/:slug/ai/suggest` answers. `aiDraft` is the draft;
 *  `aiDraftFails` makes the endpoint answer the way the Worker does on failure. */
let aiDraft = { summary: "Rain, a city, a detective out of time.", tags: ["noir", "urban"] };
let aiDraftFails = false;
const calls = [];

function mockFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  const path = new URL(url, "https://library.test").pathname + new URL(url, "https://library.test").search;
  calls.push({ path, method: init.method ?? "GET", body: init.body });
  const respond = (data, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));

  if (path.startsWith("/api/works?") || path === "/api/works") {
    const params = new URL(path, "https://library.test").searchParams;
    if (params.get("favorite")) return respond({ items: favorites, nextCursor: null });
    return respond({ items: [{ ...WORK, ...catalogExtra }], nextCursor: null });
  }
  if (path === "/api/works/demo/favorite" && init.method === "PUT") {
    return respond({ ok: true, slug: "demo", favorite: JSON.parse(init.body).favorite });
  }
  if (path === "/api/works/demo" && (!init.method || init.method === "GET")) {
    return respond({
      work: { ...WORK, lang: null, origin: "web", sourceUrl: null, sourceAdapter: null, lastFollowAt: null, followError: null, ...sourceFields },
      tags: ["fantasy"],
      tagDetails: [
        { name: "fantasy", fromCli: true, fromWeb: false },
        { name: "browser", fromCli: false, fromWeb: true },
      ],
      collections: [],
      chapters: [
        { id: 70, slug: "001-start", title: "Start", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 20, updatedAt: WORK.progress.updatedAt },
        { id: 71, slug: "002-next", title: "Next", volumeNum: 1, volumeLabel: null, chapterNumber: 2, wordCount: 20, updatedAt: WORK.progress.updatedAt },
      ],
      progress: WORK.progress,
      bookmarkCount: 1,
      ...detailExtra,
    });
  }
  if (path === "/api/works/demo/chapters/001-start") {
    return respond({ ...CHAPTER, illustrations: illustrationSlots });
  }
  // The reader prefetches this chapter into the offline cache; it answers like
  // any other chapter so the prefetch is observable in `calls` without noise.
  if (path === "/api/works/demo/chapters/002-next") {
    return respond({
      ...CHAPTER,
      chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 },
      prev: { slug: "001-start", title: "Start" },
      next: null,
      bookmarks: [],
    });
  }
  if (path === "/api/bookmarks" && init.method === "POST") {
    const body = JSON.parse(init.body);
    return respond(
      {
        id: 99,
        work_id: body.workId,
        chapter_id: body.chapterId,
        version_id: body.versionId,
        kind: body.kind,
        paragraph_index: body.paragraphIndex,
        char_offset: body.charOffset,
        scroll_ratio: body.scrollRatio,
        quote_exact: body.quoteExact,
        quote_prefix: null,
        quote_suffix: null,
        label: body.label ?? null,
        note: null,
        color: "amber",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      201,
    );
  }
  if (path === "/api/works/demo/tags" && init.method === "PUT") {
    return respond({ ok: true, tags: [] });
  }
  if (path === "/api/works/demo" && init.method === "PATCH") {
    let slug = "demo";
    try {
      slug = JSON.parse(init.body).slug || slug;
    } catch {
      /* keep the current slug */
    }
    return respond({ ok: true, slug, updatedAt: new Date().toISOString() });
  }
  if (path === "/api/works/demo/chapters" && init.method === "POST") {
    return respond({
      ok: true,
      chapter: { id: 72, slug: "003-added", title: "Added", chapterNumber: 3, volumeNum: 1 },
      version: { id: 720, versionNum: 1, wordCount: 2, storageMode: "inline" },
      ftsIndexed: true,
    }, 201);
  }
  if (path === "/api/works/demo/bookmarks") {
    return respond({ items: [] });
  }
  if (path.startsWith("/api/bookmarks") && (!init.method || init.method === "GET")) {
    return respond({ items: [], nextCursor: null });
  }
  if (path.startsWith("/api/search")) {
    return respond({ items: [], nextCursor: null });
  }
  if (path === "/api/taxonomy") {
    return respond({ tags: taxonomyTags, collections: taxonomyCollections });
  }
  if (path.startsWith("/api/tags/works?") && init.method === "DELETE") {
    return respond({ ok: true, name: "noir", deleted: 3, slugs: ["demo", "b", "c"] });
  }
  if (path === "/api/tags/aliases" && init.method === "POST") {
    const body = JSON.parse(init.body);
    return respond({ ok: true, alias: body.alias, tag: body.tag }, 201);
  }
  if (path.startsWith("/api/tags/aliases?") && init.method === "DELETE") {
    return respond({ ok: true, alias: "old-noir" });
  }
  if (path.startsWith("/api/tags?") && init.method === "DELETE") {
    return respond({ ok: true, deleted: true });
  }
  if (path === "/api/tags/merge" && init.method === "POST") {
    return respond(mergeOutcome);
  }
  if (path === "/api/import" && init.method === "POST") {
    return respond({ ok: true, work: { id: 1, slug: "imported", title: "Imported" }, chapters: 2, ftsIndexed: true }, 201);
  }
  if (path === "/api/import/toc" && init.method === "POST") {
    return respond({
      ok: true,
      sourceUrl: "https://novel.example/book/1",
      sourceAdapter: "generic",
      title: "Crawled Book",
      author: "Crawler",
      summary: null,
      status: "ongoing",
      tags: ["web"],
      expectedChapters: 2,
      blocked: 0,
      warnings: [],
      chapters: [
        { url: "https://novel.example/book/1/1.html", title: "第1章", number: 1, wordCount: 300 },
        { url: "https://novel.example/book/1/2.html", title: null, number: 2, wordCount: 300 },
      ],
      batchSize: 20,
      maxChapters: 200,
    });
  }
  if (path === "/api/import/toc/chapters" && init.method === "POST") {
    return respond({
      ok: true,
      chapters: [
        { url: "https://novel.example/book/1/1.html", body: "第一章的正文内容。" },
        { url: "https://novel.example/book/1/2.html", body: "第二章的正文内容。" },
      ],
    });
  }
  if (path === "/api/works/demo/chapters/70/versions" && init.method === "POST") {
    return respond({
      ok: true,
      chapterId: 70,
      versionNum: 2,
      versionId: 701,
      contentHash: "def456",
      wordCount: 3,
      storageMode: "inline",
      ftsIndexed: true,
      createdAt: new Date().toISOString(),
    });
  }
  if (path === "/api/works/demo/chapters/70/split" && init.method === "POST") {
    // Deliberately an error: the UI then stays on the page and shows a toast,
    // so the test can assert the request without a real navigation.
    return respond({ error: { code: "split_failed", message: "stale base" } }, 409);
  }
  if (path === "/api/works/demo/chapters/combine" && init.method === "POST") {
    const body = JSON.parse(init.body);
    const ids = body.ids ?? [];
    return respond({
      ok: true,
      chapter: { id: ids[0] ?? 70, slug: "001-start", title: body.title ?? "Start", chapterNumber: 1 },
      combined: ids.length,
      removed: ids.slice(1),
      ftsIndexed: true,
    });
  }
  if (path.startsWith("/api/works/demo/chapters/70/versions")) {
    return respond({
      chapter: { id: 70, slug: "001-start", title: "Start", workSlug: "demo", activeVersionId: 700 },
      versions: [
        { id: 700, versionNum: 1, contentHash: "abc", storageMode: "inline", wordCount: 20, sourceFilename: "a", createdAt: "x", isActive: true },
      ],
    });
  }
  if (path.startsWith("/api/progress/7")) {
    return respond({ ok: true, updatedAt: new Date().toISOString() });
  }
  if (path === "/api/works/demo/cover" && init.method === "POST") {
    return respond({ ok: true, slug: "demo", coverUrl: "/api/media/covers/demo.svg", seed: "abc123" });
  }
  if (path === "/api/works/demo/ai/cover" && init.method === "POST") {
    return respond({
      ok: true,
      slug: "demo",
      candidate: {
        id: 901,
        coverUrl: "/api/media/covers/demo/ai-def456.svg",
        version: "def456",
      },
    });
  }
  if (path === "/api/works/demo/ai/covers" && init.method === "GET") {
    return respond({ ok: true, slug: "demo", savedCoverUrl: "/api/media/covers/demo.svg", candidates: [] });
  }
  if (path === "/api/works/demo/ai/covers/901/save" && init.method === "POST") {
    return respond({ ok: true, slug: "demo", coverUrl: "/api/media/covers/demo/ai-def456.svg", version: "def456" });
  }
  // The AI cover's review step: the server auto-drafts a missing summary and
  // answers the prompt the sheet shows. `aiDraftFails` degrades it the way the
  // Worker does — a title-only prompt plus a warning, still paintable.
  if (/^\/api\/works\/[^/]+\/ai\/cover\/prepare$/.test(path) && init.method === "POST") {
    const options = JSON.parse(init.body ?? "{}");
    const stored = detailExtra.work ? detailExtra.work.summary : WORK.summary;
    const draft = aiDraftFails ? null : aiDraft.summary;
    // A redraft replaces the stored summary; a failed one keeps it.
    const summary = options.redraft === true ? (draft ?? stored) : (stored || draft);
    const prompt = [
      `PROMPT title=${WORK.title}`,
      options.style && `style=${options.style}`,
      options.mood && `mood=${options.mood}`,
      options.era && `era=${options.era}`,
      options.race && `race=${options.race}`,
      options.people && `people=${options.people}`,
      options.scene && `scene=${options.scene}`,
      summary && `summary=${summary}`,
    ].filter(Boolean).join("\n");
    return respond({
      ok: true, slug: "demo", prompt, summary,
      summarized: !aiDraftFails && (options.redraft === true || !stored),
      warning: aiDraftFails ? "The model request failed" : null,
    });
  }
  // The AI assist is asserted for the demo work and for a freshly imported one.
  if (/^\/api\/works\/[^/]+\/ai\/suggest$/.test(path) && init.method === "POST") {
    if (aiDraftFails) return respond({ error: { code: "ai_failed", message: "The model request failed" } }, 502);
    return respond(aiDraft);
  }
  // Paragraph illustrations: the review step answers a prompt built from the
  // paragraph, the reader's art directives and any stored prompt, and the paint
  // route records the slot and answers the stored photo — the same six options
  // the AI cover takes, folded the same way.
  const artOptions = (body) => ["style", "mood", "era", "race", "people", "scene"]
    .filter((key) => body[key])
    .map((key) => `${key}=${body[key]}`);
  if (/^\/api\/works\/[^/]+\/chapters\/\d+\/illustrations\/prepare$/.test(path) && init.method === "POST") {
    const body = JSON.parse(init.body ?? "{}");
    const lines = [
      `PROMPT for paragraph ${body.paragraphIndex}`,
      ...artOptions(body),
      body.prompt ?? "",
    ].filter(Boolean).join("\n");
    return respond({ ok: true, prompt: lines });
  }
  if (/^\/api\/works\/[^/]+\/chapters\/\d+\/illustrations$/.test(path) && init.method === "POST") {
    const body = JSON.parse(init.body ?? "{}");
    const now = new Date().toISOString();
    const item = {
      paragraphIndex: body.paragraphIndex,
      url: `/api/media/illustrations/demo/001-start/${body.paragraphIndex}-abc.jpg`,
      prompt: body.prompt ?? "",
      createdAt: now,
      updatedAt: now,
    };
    illustrationSlots = [...illustrationSlots.filter((i) => i.paragraphIndex !== body.paragraphIndex), item];
    return respond({ ok: true, illustration: item });
  }
  if (/^\/api\/works\/[^/]+\/chapters\/\d+\/illustrations\/\d+$/.test(path) && init.method === "DELETE") {
    const index = Number(path.split("/").pop());
    illustrationSlots = illustrationSlots.filter((i) => i.paragraphIndex !== index);
    return respond({ ok: true, paragraphIndex: index });
  }
  // The manual "Check for updates" answer (see `followOutcome`).
  if (/^\/api\/works\/[^/]+\/follow$/.test(path) && init.method === "POST") {
    return respond(followOutcome);
  }
  if (path === "/api/works/imported" && init.method === "PATCH") {
    return respond({ ok: true, slug: "imported", updatedAt: new Date().toISOString() });
  }
  if (path === "/api/works/imported/tags" && init.method === "PUT") {
    return respond({ ok: true, tags: JSON.parse(init.body).tags });
  }
  return respond({ error: { code: "not_found", message: `unmocked ${path}` } }, 404);
}

globalThis.fetch = mockFetch;

const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderHome } = await import("../../src/ui/views/home.js");
const { renderWork } = await import("../../src/ui/views/work.js");
const { renderReader } = await import("../../src/ui/views/reader.js");
const { renderImport, htmlToMarkdown, htmlTitleSuggestion } = await import("../../src/ui/views/import.js");
const { renderBookmarks } = await import("../../src/ui/views/bookmarks.js");
const { renderSearch } = await import("../../src/ui/views/search.js");
const { ensureFonts, resetFonts } = await import("../../src/ui/lib/fonts.js");
const { applyReadingPrefs, DEFAULT_BUCKETS, savePrefs } = await import("../../src/ui/lib/prefs.js");
const { continueCard, workCard } = await import("../../src/ui/components.js");
const { DEFAULT_THEME_SCHEDULE } = await import("../../src/ui/lib/theme-schedule.js");

function waitFor(predicate, timeout = 3000, label = "condition") {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        if (predicate()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start > timeout) return reject(new Error(`timeout waiting for UI: ${label}`));
      setTimeout(tick, 15);
    };
    tick();
  });
}


test("home renders a favorites filter chip and hides an empty favorites shelf", async () => {
  favorites = [];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const app = document.querySelector("#app");
  await renderHome(app, { prefs: loadPrefs() });
  await waitFor(() => document.querySelectorAll(".work-card").length === 1);

  const chip = [...document.querySelectorAll(".chip")].find((c) => /Favorites/.test(c.textContent));
  assert.ok(chip, "the quick-filter row offers a Favorites chip");
  assert.equal(chip.getAttribute("aria-pressed"), "false");
  assert.ok(document.querySelector(".favorites-shelf").classList.contains("hide"), "no favorites, no shelf");
});

test("favorites shelf lists starred works and stars them as already favorite", async () => {
  favorites = [{ ...WORK, favorite: true }];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const app = document.querySelector("#app");
  await renderHome(app, { prefs: loadPrefs() });
  await waitFor(() => document.querySelectorAll(".favorites-shelf .work-card").length === 1);

  const shelf = document.querySelector(".favorites-shelf");
  assert.equal(shelf.classList.contains("hide"), false, "a starred work surfaces the shelf");
  assert.match(shelf.textContent, /Demo Novel/);
  const btn = shelf.querySelector(".favorite-btn");
  assert.equal(btn.getAttribute("aria-pressed"), "true");
  assert.match(btn.innerHTML, /fill="currentColor"/, "a starred work shows the filled star");
  favorites = [];
});

test("the card star is a sibling of the card link and toggles without navigating", async () => {
  favorites = [];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/");
  const app = document.querySelector("#app");
  await renderHome(app, { prefs: loadPrefs() });
  await waitFor(() => document.querySelectorAll(".library-grid .work-card").length === 1);

  const cell = document.querySelector(".work-cell");
  const link = cell.querySelector("a.work-card");
  const btn = cell.querySelector(".favorite-btn");
  assert.ok(link && btn, "the cell holds both the link and the star");
  // The guarantee a browser enforces by hit-testing and jsdom cannot: the star
  // is not inside the link, so tapping it can never follow the work URL.
  assert.equal(btn.closest("a"), null, "a star is never nested in an anchor");
  assert.equal(link.contains(btn), false);

  const before = location.pathname + location.search;
  btn.click();
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/favorite" && c.method === "PUT"));
  const put = calls.filter((c) => c.path === "/api/works/demo/favorite" && c.method === "PUT").at(-1);
  assert.deepEqual(JSON.parse(put.body), { favorite: true });
  await waitFor(() => btn.getAttribute("aria-pressed") === "true");
  assert.equal(location.pathname + location.search, before, "starring does not navigate");
});

test("work page and reader top bars both carry the favorite star", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/w/demo");
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector('[aria-label="Work actions"] .favorite-btn'));

  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/w/demo/001-start");
  await renderReader(document.querySelector("#app"), {
    prefs: loadPrefs(),
    slug: "demo",
    chapter: "001-start",
    savePrefs: () => {},
  });
  await waitFor(() => document.querySelector(".reader-topbar .favorite-btn"));
  const readerStar = document.querySelector(".reader-topbar .favorite-btn");
  assert.ok(readerStar, "star the work from where you read it");
  assert.ok(readerStar.classList.contains("icon-btn"), "the star matches the other top-bar buttons");
});

test("the card star owns its corner: CSS keeps it above the link, not inside it", async () => {
  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.match(
    css,
    /\.work-cell \.favorite-btn\s*\{[^}]*position:\s*absolute/,
    "the star is lifted out of the link's box",
  );
  assert.match(css, /\.work-cell \.favorite-btn\s*\{[^}]*z-index:/, "it paints above the cover link");
  assert.doesNotMatch(
    css,
    /\.work-cell \.favorite-btn\s*\{[^}]*pointer-events:\s*none/,
    "an inert star would swallow the tap",
  );
  assert.doesNotMatch(css, /\.work-card \.favorite-btn/, "the star is never a descendant of the link");
  // The kind flag yields the top-right corner to the star on cards, and a cover
  // drawn from text starts below both chips instead of between them.
  assert.match(css, /\.work-cell \.kind-flag\s*\{[^}]*right:\s*auto/, "the flag moves to the left corner");
  assert.match(
    css,
    /\.work-cell \.cover\.has-flag \.cf-title\s*\{[^}]*padding-top:/,
    "the fallback title keeps clear of both chips",
  );
  assert.match(css, /\.work-cell \.favorite-btn\s*\{[^}]*width:\s*2\.2rem/, "a thumb-sized tap target");
  // This sheet has no global svg rule, so a new icon host must size its own —
  // an unsized inline <svg> is 300x150 and would shatter the chip row.
  assert.match(css, /\.chip svg\s*\{[^}]*width:/, "the Favorites chip sizes its star");
  assert.match(css, /\.work-cell \.favorite-btn svg\s*\{[^}]*width:/, "the card star sizes its own");
  // A pressed star is visible as pressed on a cover as well as in a top bar.
  assert.match(
    css,
    /\.work-cell \.favorite-btn\[aria-pressed="true"\]\s*\{[^}]*color:\s*var\(--accent\)/,
    "the pressed state survives the card's frosted background",
  );
});

test("the new-chapters pill shows on both card kinds, and only when there is news", () => {
  const badged = workCard({ ...WORK, newChapters: 3 }, { view: "grid" });
  const pill = badged.querySelector(".new-chapters");
  assert.ok(pill, "a work with new chapters carries the pill");
  assert.equal(pill.textContent, "3 new");
  assert.ok(pill.classList.contains("tag"), "it reuses the tag pill, not a bespoke chip");
  assert.equal(badged.querySelector(".cover .new-chapters"), null, "the cover corner belongs to the star");
  assert.equal(badged.getAttribute("aria-label"), "Demo Novel, 3 new", "the link name covers the pill");

  assert.equal(workCard({ ...WORK, newChapters: 1 }, { view: "grid" }).querySelector(".new-chapters").textContent, "1 new");
  assert.equal(workCard({ ...WORK, newChapters: 0 }, { view: "grid" }).querySelector(".new-chapters"), null, "0 new, no pill");
  assert.equal(workCard({ ...WORK }, { view: "grid" }).querySelector(".new-chapters"), null, "an offline copy without the field is silent");
  assert.equal(workCard({ ...WORK, newChapters: -2 }, { view: "grid" }).querySelector(".new-chapters"), null, "a nonsense count is not a badge");
  assert.equal(
    workCard({ ...WORK, newChapters: 0 }, { view: "grid" }).getAttribute("aria-label"),
    "Demo Novel",
    "no pill, no suffix on the accessible name",
  );

  // List view: the pill belongs to the detail column that already sits under
  // the title, so it never starts a third line of its own.
  assert.ok(workCard({ ...WORK, newChapters: 2 }, { view: "list" }).querySelector(".w-detail .new-chapters"));

  assert.equal(continueCard({ ...WORK, newChapters: 2 }).querySelector(".c-body .new-chapters")?.textContent, "2 new");
  assert.equal(continueCard({ ...WORK, newChapters: 0 }).querySelector(".new-chapters"), null);
});

test("home surfaces the badge on both shelves straight from the catalog item", async () => {
  catalogExtra = { newChapters: 2 };
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/");
  const app = document.querySelector("#app");
  await renderHome(app, { prefs: loadPrefs() });
  await waitFor(() => document.querySelectorAll(".continue-card").length === 1, 3000, "continue card");

  assert.equal(document.querySelector(".continue-card .new-chapters")?.textContent, "2 new", "Continue Reading");
  assert.equal(document.querySelector(".library-grid .work-card .new-chapters")?.textContent, "2 new", "the library grid");
  assert.match(document.querySelector(".library-grid .work-card").getAttribute("aria-label"), /Demo Novel, 2 new/);

  catalogExtra = {};
});

test("the badge stylesheet keeps the pill in the text column, off the cover", () => {
  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.match(
    css,
    /\.work-card \.new-chapters,\s*\.continue-card \.new-chapters\s*\{/,
    "both card kinds share one rule",
  );
  assert.doesNotMatch(
    css,
    /\.new-chapters[^{]*\{[^}]*position:\s*absolute/,
    "an absolutely positioned pill would be painted over the cover and the star",
  );
  assert.doesNotMatch(css, /\.cover [^{]*\.new-chapters/, "the pill is never addressed as a cover child");
});

test("the work page notes new chapters only against a last read", async () => {
  const renderNote = async (extra) => {
    detailExtra = extra;
    document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
    localStorage.clear();
    await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
    await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");
    return document.querySelector(".new-chapters-note");
  };

  assert.equal((await renderNote({ newChapters: 2 }))?.textContent, "2 new chapters since you last read");
  assert.equal((await renderNote({ newChapters: 1 }))?.textContent, "1 new chapter since you last read", "singular");
  assert.equal(await renderNote({ newChapters: 0 }), null, "nothing new means no line");
  assert.equal(await renderNote({ newChapters: 3, progress: null }), null, "an unread work has no last read to count from");
  assert.equal(await renderNote({}), null, "an offline copy predating the field shows nothing");

  detailExtra = {};
  localStorage.clear();
});

test("home view renders continue-reading, library cards, and filters", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderHome(app, { prefs });
  await waitFor(() => document.querySelectorAll(".work-card").length === 1);

  assert.match(document.body.textContent, /Demo Novel/);
  assert.equal(document.querySelectorAll(".work-card").length, 1);
  assert.equal(document.querySelectorAll(".continue-card").length, 1);
  assert.match(document.querySelector(".continue-card").getAttribute("href"), /001-start/);
  // Kind filter triggers a new catalog request.
  const before = calls.length;
  const novelChip = [...document.querySelectorAll(".chip")].find((c) => c.textContent === "Novels");
  novelChip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => calls.length > before);
  assert.ok(calls.some((c) => c.path.includes("kind=novel")));
});

test("reader renders deterministic block anchors, highlights, and saves a bookmark", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs, savePrefs: () => {} });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");

  const blocks = [...document.querySelectorAll("[data-p-idx]")];
  const progress = document.querySelector(".reader-progress");
  assert.equal(progress.getAttribute("role"), "progressbar");
  assert.equal(progress.getAttribute("aria-valuemin"), "0");
  assert.equal(progress.getAttribute("aria-valuemax"), "100");
  assert.notEqual(progress.getAttribute("aria-valuenow"), null, "a screen reader gets a value, not a bare bar");
  const { parseBlocks } = await import("../../src/ui/lib/markdown.js");
  assert.deepEqual(
    blocks.map((b) => b.textContent),
    parseBlocks(CHAPTER.body).map((b) => b.text),
    "DOM text and anchor-space text must match",
  );
  assert.deepEqual(blocks.map((b) => Number(b.dataset.pIdx)), [0, 1, 2, 3, 4, 5]);
  assert.equal(blocks[0].textContent, "Start");
  assert.equal(blocks[1].textContent, "First paragraph with a distinctive phrase.");
  assert.match(document.querySelector(".chapter-content").innerHTML, /<mark[^>]*>distinctive<\/mark>/);

  // The toolbar bookmark button captures the top visible block and POSTs.
  const markBtn = document.querySelector('.reader-toolbar button[aria-label="Bookmark this position"]');
  assert.ok(markBtn, "bookmark button present");
  markBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => calls.some((c) => c.path === "/api/bookmarks" && c.method === "POST"), 3000, "bookmark POST");
  const post = calls.find((c) => c.path === "/api/bookmarks" && c.method === "POST");
  const payload = JSON.parse(post.body);
  assert.equal(payload.workId, 7);
  assert.equal(payload.chapterId, 70);
  assert.equal(payload.kind, "place");
  assert.equal(payload.versionId, 700);
  assert.ok(payload.quoteExact.length > 0);

  // Version history opens and lists v1.
  const hist = document.querySelector('.reader-toolbar button[aria-label="Version history"]');
  hist.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.body.textContent.includes("Version history"), 3000, "version sheet");
  await waitFor(() => document.querySelectorAll(".version-item").length === 1, 3000, "version items");
  assert.match(document.body.textContent, /v1/);

  cleanup();
});

test("reader: the table-of-contents drawer filters by title and chapter number", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs: loadPrefs(), savePrefs: () => {} });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");

  document.querySelector('.reader-topbar button[aria-label="Table of contents"]')
    .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelectorAll(".drawer .toc-item").length === 2, 3000, "chapter rows");

  const titles = () => [...document.querySelectorAll(".drawer .toc-item .t")].map((n) => n.textContent);
  const filter = document.querySelector(".toc-filter");
  assert.ok(filter, "the chapters tab offers a filter");
  const type = (value) => {
    filter.value = value;
    filter.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };

  type("next");
  assert.deepEqual(titles(), ["Next"], "a title fragment narrows the list");
  type("2");
  assert.deepEqual(titles(), ["Next"], "the margin number is a filter too");
  type("nope");
  assert.match(document.querySelector(".drawer").textContent, /No chapter matches/);
  assert.equal(document.querySelectorAll(".drawer .toc-item").length, 0);

  filter.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(filter.value, "", "Escape clears the filter");
  assert.deepEqual(titles(), ["Start", "Next"], "clearing brings the whole list back");
  assert.ok(document.querySelector(".drawer"), "and does not close the drawer");
  cleanup();
});

test("reader: edit sheet, split mode, and the split request payload", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs, savePrefs: () => {} });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");

  const editBtn = document.querySelector('.reader-topbar button[aria-label="Edit chapter"]');
  assert.ok(editBtn, "edit button present");
  editBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector("textarea.edit-area"), 3000, "editor");
  const area = document.querySelector("textarea.edit-area");
  assert.match(area.value, /distinctive phrase/, "editor starts from the raw markdown");

  const splitBtn = [...document.querySelectorAll(".edit-actions .btn")].find((b) => /Split chapter/.test(b.textContent));
  assert.ok(splitBtn, "split action present in the editor");
  splitBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector(".split-banner"), 3000, "split banner");
  assert.ok(document.querySelector(".reader-body.is-splitting"), "split mode class applied");

  const target = document.querySelector('[data-p-idx="2"]');
  target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector("input.text-input"), 3000, "split title prompt");
  assert.equal(document.querySelector("input.text-input").value, "Start (part 2)");

  const confirm = [...document.querySelectorAll(".edit-actions .btn")].find((b) => b.textContent === "Split here");
  confirm.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/chapters/70/split"), 3000, "split POST");
  const payload = JSON.parse(calls.find((c) => c.path === "/api/works/demo/chapters/70/split").body);
  const { parseBlocks } = await import("../../src/ui/lib/markdown.js");
  assert.equal(payload.atParagraph, 2);
  assert.equal(payload.baseVersionId, 700);
  assert.equal(payload.title, "Start (part 2)");
  assert.equal(payload.atOffset, parseBlocks(CHAPTER.body)[2].start, "offset points at the tapped block");

  cleanup();
});

// The reader used to mount invisible tap-zone <button>s fixed over the whole
// text column. A mobile long-press for text selection landed on a textless
// button instead of the paragraph, and the browser walked the selection out
// to the whole page. Split mode needed an inert class just to make paragraphs
// tappable again. There is no overlay any more: edge/center taps are read
// from the article's own touch stream. jsdom does no hit-testing, hence the
// element checks plus a read of the stylesheet.
test("reader: split mode does not move the page and no overlay covers the text", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs, savePrefs: () => {} });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");

  const editBtn = document.querySelector('.reader-topbar button[aria-label="Edit chapter"]');
  editBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector("textarea.edit-area"), 3000, "editor");
  const splitBtn = [...document.querySelectorAll(".edit-actions .btn")].find((b) => /Split chapter/.test(b.textContent));

  const scrolled = [];
  const realScrollTo = dom.window.scrollTo;
  dom.window.scrollTo = (...args) => scrolled.push(args[0]);
  try {
    splitBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await waitFor(() => document.querySelector(".split-banner"), 3000, "split banner");
    await new Promise((resolve) => setTimeout(resolve, 60)); // let a scroll-to-top land

    assert.equal(document.querySelectorAll(".tap-zone").length, 0, "no tap-zone overlay is mounted over the text");
    assert.deepEqual(scrolled, [], "entering split mode keeps the reading position");

    const cancel = [...document.querySelectorAll(".split-banner .btn")].find((b) => b.textContent === "Cancel");
    assert.ok(cancel, "the hint offers a way out");
    cancel.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    assert.equal(document.querySelector(".split-banner"), null, "hint removed on cancel");
    assert.ok(!document.querySelector(".reader-body.is-splitting"), "split class cleared");
  } finally {
    dom.window.scrollTo = realScrollTo;
  }

  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.ok(!/\.tap-zone/.test(css), "no tap-zone overlay styles remain to cover the text");
  assert.match(css, /\.split-banner\s*\{[^}]*pointer-events:\s*none/, "the hint itself is tap-through");
  assert.match(
    css,
    /\.split-banner \.b-actions \.btn\s*\{[^}]*pointer-events:\s*auto/,
    "except for its Cancel button",
  );
  assert.match(css, /@media \(hover: none\)[\s\S]*?\[data-p-idx\][\s\S]*?background/, "touch screens show tappable paragraphs without hover");

  cleanup();
});

// The tap zones without the overlay: a short, stationary tap on plain text in
// the center toggles the toolbar and one at the right edge turns the chapter,
// while a long-press, an existing text selection, and a tap that lands on a
// link all leave the chapter alone — those are selection/link gestures, not
// navigation. jsdom's viewport is 1024px wide, so the middle band is
// 226..798 and the right band starts at 799.
test("reader: text taps toggle/turn, long-presses, selections and link taps do not", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/");
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs, savePrefs: () => {} });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");
  assert.equal(document.querySelectorAll(".tap-zone").length, 0, "no tap-zone overlay is mounted over the text");

  const toolbar = document.querySelector(".reader-toolbar");
  const paragraph = document.querySelector('[data-p-idx="1"]');
  const touch = (type, x, y, target) => {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
    const point = { clientX: x, clientY: y };
    ev.touches = type === "touchend" ? [] : [point];
    ev.changedTouches = [point];
    target.dispatchEvent(ev);
  };
  const tap = (x, target = paragraph) => {
    touch("touchstart", x, 200, target);
    touch("touchend", x, 200, target);
  };

  // Center tap on plain text toggles the toolbar, twice toggles it back.
  tap(512);
  assert.ok(toolbar.classList.contains("is-hidden"), "a center text tap hides the toolbar");
  tap(512);
  assert.ok(!toolbar.classList.contains("is-hidden"), "a second center text tap shows it again");

  // A held touch (a long-press for selection) is not a tap, however it ends.
  touch("touchstart", 512, 200, paragraph);
  await new Promise((resolve) => setTimeout(resolve, 400));
  touch("touchend", 512, 200, paragraph);
  assert.ok(!toolbar.classList.contains("is-hidden"), "a long-press does not toggle the toolbar");

  // While a selection is live, even a quick tap must not navigate or toggle:
  // the user is adjusting selection handles.
  const textNode = paragraph.firstChild;
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, Math.min(6, textNode.textContent.length));
  const sel = dom.window.getSelection();
  // A previous test's range may point into a detached tree; jsdom collapses
  // a fresh range added on top of it (browsers replace ranges cleanly).
  sel.removeAllRanges();
  sel.addRange(range);
  assert.ok(sel && !sel.isCollapsed, "the fixture selection is live");
  tap(512);
  assert.ok(!toolbar.classList.contains("is-hidden"), "a tap during a selection does not toggle the toolbar");
  assert.equal(location.pathname, "/", "a tap during a selection does not turn the chapter");
  sel.removeAllRanges();

  // A tap that lands on a link keeps the link's own behaviour.
  const navLink = document.querySelector(".chapter-nav a.btn.next");
  assert.ok(navLink, "the next-chapter link is in the article");
  tap(950, navLink);
  assert.equal(location.pathname, "/", "a tap on a link does not turn the chapter from the touch handler");

  // A swipe still turns the chapter (left swipe -> next), even though it
  // travels further than a tap.
  touch("touchstart", 700, 200, paragraph);
  touch("touchend", 450, 205, paragraph);
  assert.equal(location.pathname, "/w/demo/002-next", "a left swipe turns to the next chapter");
  history.replaceState({}, "", "/");

  // And a quick tap at the right edge turns it too, from the text itself.
  tap(950);
  assert.equal(location.pathname, "/w/demo/002-next", "a right-edge text tap turns to the next chapter");

  cleanup();
  history.replaceState({}, "", "/");
});

test("bookmarks created while a newer version is active show re-anchor data", async () => {
  const { resolveAnchor, TIER } = await import("../../src/ui/lib/anchors.js");
  const result = resolveAnchor(
    {
      version_id: 1,
      paragraph_index: 1,
      char_offset: 0,
      scroll_ratio: 0.2,
      quote_exact: "distinctive",
      quote_prefix: "First paragraph with a ",
      quote_suffix: " phrase.",
    },
    { active_version_id: 2 },
    ["First paragraph with a distinctive phrase."],
  );
  assert.equal(result.tier, TIER.REANCHORED);
  assert.equal(result.paragraphIndex, 0);
  assert.equal(result.charOffset, 23);
});

test("prefs v1 migrates to per-script buckets without losing typeface or size", () => {
  localStorage.clear();
  localStorage.setItem(
    "library.prefs.v1",
    JSON.stringify({ theme: "sepia", fontFamily: "sans", fontSize: 21, lineHeight: 1.9, measure: 40, view: "list" }),
  );
  const prefs = loadPrefs();
  for (const script of ["latin", "zh-Hans", "zh-Hant", "ja"]) {
    assert.equal(prefs.typography.buckets[script].family, "sans", script);
    assert.equal(prefs.typography.buckets[script].size, 21, script);
    assert.equal(prefs.typography.buckets[script].lineHeight, 1.9, script);
  }
  assert.equal(prefs.measure, 40);
  assert.equal(prefs.view, "list");
  assert.equal(prefs.theme, "sepia");
  assert.ok(localStorage.getItem("library.prefs.v2"), "v2 is written on first read");
  assert.ok(localStorage.getItem("library.prefs.v1"), "v1 is left in place for a downgrade");

  // Clamping applies to every bucket, including hand-edited values.
  const raw = JSON.parse(localStorage.getItem("library.prefs.v2"));
  raw.typography.buckets.latin = { size: 99, lineHeight: 5, indent: "9em", family: "mono" };
  localStorage.setItem("library.prefs.v2", JSON.stringify(raw));
  const clamped = loadPrefs();
  assert.equal(clamped.typography.buckets.latin.size, 28);
  assert.equal(clamped.typography.buckets.latin.lineHeight, 2.2);
  assert.equal(clamped.typography.buckets.latin.indent, DEFAULT_BUCKETS.latin.indent);
  assert.equal(clamped.typography.buckets.latin.family, DEFAULT_BUCKETS.latin.family);
  localStorage.clear();
});

test("song and laosong are accepted for CJK buckets only", () => {
  localStorage.clear();
  localStorage.setItem(
    "library.prefs.v2",
    JSON.stringify({
      typography: {
        buckets: {
          latin: { family: "laosong" },
          "zh-Hans": { family: "laosong" },
          "zh-Hant": { family: "song" },
          ja: { family: "song" },
        },
      },
    }),
  );
  const prefs = loadPrefs();
  assert.equal(prefs.typography.buckets.latin.family, "serif", "latin falls back to serif");
  assert.equal(prefs.typography.buckets["zh-Hans"].family, "laosong");
  assert.equal(prefs.typography.buckets["zh-Hant"].family, "song");
  assert.equal(prefs.typography.buckets.ja.family, "song");
  localStorage.clear();
});

test("chinese typeface choices include local Song faces and persist per bucket", async () => {
  localStorage.clear();
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  prefs.typography.script = "zh-Hans";
  prefs.typography.webFonts = false;
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs, savePrefs: () => {} });
  await waitFor(() => document.querySelector('.reader-topbar button[aria-label="Reading settings"]'), 3000, "topbar");
  document
    .querySelector('.reader-topbar button[aria-label="Reading settings"]')
    .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

  const buttons = () => [...document.querySelectorAll('.drawer-sheet .seg[aria-label="Typeface"] button')];
  await waitFor(() => buttons().length === 4, 3000, "typeface choices");
  assert.deepEqual(buttons().map((node) => node.textContent), ["宋体", "本机宋体", "老宋体", "黑体"]);
  assert.equal(document.documentElement.dataset.typeface, "serif", "Noto webfont is the default");

  buttons()[2].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  assert.equal(document.documentElement.dataset.typeface, "laosong");
  assert.equal(prefs.typography.buckets["zh-Hans"].family, "laosong");
  assert.equal(prefs.typography.buckets["zh-Hant"].family, "serif", "buckets stay independent");
  cleanup();
  localStorage.clear();
});

/** `HH:MM` on the device clock, `minutes` from now (negative is earlier). */
const clockOffset = (minutes) => {
  const d = new Date(Date.now() + minutes * 60_000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Opens the reader's Display sheet, schedule row included, with real saving. */
async function openDisplaySheet(prefs) {
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "001-start",
    prefs,
    savePrefs,
  });
  await waitFor(() => document.querySelector('.reader-topbar button[aria-label="Reading settings"]'), 3000, "topbar");
  document
    .querySelector('.reader-topbar button[aria-label="Reading settings"]')
    .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector('.drawer-sheet button[aria-label="Dark mode schedule"]'), 3000, "schedule row");
  return cleanup;
}

test("reader settings: the schedule row turns on, persists, and refuses a half window", async () => {
  localStorage.clear();
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  prefs.theme = "light";
  const cleanup = await openDisplaySheet(prefs);
  try {
    const toggle = () => document.querySelector('.drawer-sheet button[aria-label="Dark mode schedule"]');
    const times = () => [...document.querySelectorAll('.drawer-sheet input[type="time"]')];
    const swatch = (label) =>
      [...document.querySelectorAll(".drawer-sheet .theme-swatch")].find((node) => node.textContent === label);
    const stored = () => JSON.parse(localStorage.getItem("library.prefs.v2")).themeSchedule;

    assert.ok(toggle(), "the row sits under the theme swatches");
    assert.ok(
      swatch("Light").compareDocumentPosition(toggle()) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
      "the schedule is presented after the swatches it outranks",
    );
    assert.equal(toggle().getAttribute("aria-pressed"), "false");
    assert.match(toggle().textContent, /off$/);
    assert.equal(times().length, 0, "no window inputs until it is on");

    toggle().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    assert.deepEqual(prefs.themeSchedule, DEFAULT_THEME_SCHEDULE, "the toggle starts from dusk to dawn");
    assert.notEqual(prefs.themeSchedule, DEFAULT_THEME_SCHEDULE, "on a copy: editing it cannot rewrite the constant");
    assert.deepEqual(stored(), { start: "19:00", end: "07:00" }, "and it is saved, not just remembered in memory");
    assert.equal(toggle().getAttribute("aria-pressed"), "true", "the row re-renders as on");
    await waitFor(() => times().length === 2, 3000, "the two ends of the window");
    assert.deepEqual(times().map((node) => node.value), ["19:00", "07:00"]);
    assert.deepEqual(
      times().map((node) => node.getAttribute("aria-label")),
      ["Dark mode starts at", "Dark mode ends at"],
    );

    // Half a window is not a schedule: the last good value comes back rather
    // than switching dark mode off under a reader mid-paragraph.
    times()[0].value = "7:5";
    times()[0].dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(prefs.themeSchedule, { start: "19:00", end: "07:00" }, "an unusable time is refused");
    assert.equal(times()[0].value, "19:00", "restored to the last good value");
    assert.match(document.getElementById("toast-region").textContent, /24-hour HH:MM/);
    assert.deepEqual(stored(), { start: "19:00", end: "07:00" }, "the refusal is not saved either");

    times()[0].value = "20:15";
    times()[0].dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(prefs.themeSchedule, { start: "20:15", end: "07:00" });
    assert.deepEqual(stored(), { start: "20:15", end: "07:00" }, "a valid edit is canonical and saved");

    // The row drives the page: a window covering now paints dark over the
    // stored light theme, and moving it off now paints light again.
    times()[0].value = clockOffset(-60);
    times()[0].dispatchEvent(new dom.window.Event("change"));
    times()[1].value = clockOffset(60);
    times()[1].dispatchEvent(new dom.window.Event("change"));
    assert.equal(document.documentElement.dataset.theme, "dark", "dark inside the window");
    assert.equal(prefs.theme, "light", "the stored theme was never rewritten by the schedule");

    times()[0].value = clockOffset(120);
    times()[0].dispatchEvent(new dom.window.Event("change"));
    times()[1].value = clockOffset(180);
    times()[1].dispatchEvent(new dom.window.Event("change"));
    assert.equal(document.documentElement.dataset.theme, "light", "light outside the window");
  } finally {
    cleanup?.();
    localStorage.clear();
  }
});

test("picking a theme swatch hands control back and clears the schedule", async () => {
  localStorage.clear();
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  prefs.theme = "light";
  prefs.themeSchedule = { start: "19:00", end: "07:00" };
  const cleanup = await openDisplaySheet(prefs);
  try {
    const toggle = () => document.querySelector('.drawer-sheet button[aria-label="Dark mode schedule"]');
    const times = () => [...document.querySelectorAll('.drawer-sheet input[type="time"]')];
    const swatch = (label) =>
      [...document.querySelectorAll(".drawer-sheet .theme-swatch")].find((node) => node.textContent === label);

    assert.equal(toggle().getAttribute("aria-pressed"), "true", "the row starts on");
    assert.equal(times().length, 2);

    swatch("Sepia").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    assert.equal(prefs.theme, "sepia");
    assert.equal(prefs.themeSchedule, null, "choosing a theme turns the schedule off");
    assert.equal(JSON.parse(localStorage.getItem("library.prefs.v2")).themeSchedule, null, "and saves that");
    assert.equal(times().length, 0, "the window inputs go away with it");
    assert.equal(toggle().getAttribute("aria-pressed"), "false", "the row says off, not a stale on");
    assert.equal(document.documentElement.dataset.theme, "sepia", "the picked theme is what paints");

    // And the row can be turned back on from there.
    toggle().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    assert.deepEqual(prefs.themeSchedule, DEFAULT_THEME_SCHEDULE);
    assert.equal(swatch("Sepia").getAttribute("aria-pressed"), "true", "the chosen theme is still pressed");
  } finally {
    cleanup?.();
    localStorage.clear();
  }
});

test("applyReadingPrefs writes numbers and data attributes only", () => {
  localStorage.clear();
  const prefs = loadPrefs();
  // `<html lang>` belongs to the UI locale (`lib/i18n.js`), not the reading
  // script; the reader carries the body's script on `<article lang>` instead.
  document.documentElement.lang = "zh-Hans";
  applyReadingPrefs(prefs, "ja");
  const root = document.documentElement;
  assert.equal(root.dataset.script, "ja");
  assert.equal(root.dataset.typeface, "serif");
  assert.equal(root.style.getPropertyValue("--reader-size"), "18px");
  assert.equal(root.style.getPropertyValue("--reader-line"), "1.8");
  assert.equal(root.style.getPropertyValue("--reader-indent"), DEFAULT_BUCKETS.ja.indent);
  assert.equal(root.lang, "zh-Hans", "the reading script does not touch the interface locale");
  // Switching scripts switches the bucket, not the other script's settings.
  prefs.typography.buckets.ja.size = 24;
  applyReadingPrefs(prefs, "latin");
  assert.equal(root.style.getPropertyValue("--reader-size"), "18px");
  applyReadingPrefs(prefs, "ja");
  assert.equal(root.style.getPropertyValue("--reader-size"), "24px");
  localStorage.clear();
});

test("font loader injects once, caches the CSS and honours the toggle", async () => {
  localStorage.clear();
  resetFonts();
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /fonts\.googleapis\.com/);
    calls += 1;
    return new Response(
      "@font-face { font-family: 'Noto Serif JP'; src: url(https://fonts.gstatic.com/s/notoserifjp/x.woff2) }",
      { status: 200, headers: { "Content-Type": "text/css" } },
    );
  };
  try {
    assert.equal(await ensureFonts("ja", "serif"), true);
    assert.equal(await ensureFonts("ja", "serif"), true);
    assert.equal(calls, 1, "concurrent/repeat calls share one request");
    const style = document.querySelector("style[data-library-fonts]");
    assert.ok(style, "stylesheet element is injected");
    assert.match(style.textContent, /Noto Serif JP/);
    assert.ok(JSON.parse(localStorage.getItem("library.fontcss.v1"))["Noto Serif JP:400"]);

    resetFonts();
    assert.equal(await ensureFonts("ja", "serif"), true);
    assert.equal(calls, 1, "a cached stylesheet is not refetched");

    assert.equal(await ensureFonts("zh-Hant", "sans", { webFonts: false }), false);
    assert.equal(await ensureFonts("latin", "serif"), false);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
    resetFonts();
    localStorage.clear();
  }
});

test("chinese serif faces are hosted, not fetched from Google", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("no network in this test");
  };
  try {
    resetFonts();
    for (const script of ["zh-Hans", "zh-Hant"]) {
      for (const family of ["serif", "song", "laosong"]) {
        assert.equal(await ensureFonts(script, family), true, `${script}/${family} is local`);
      }
    }
    assert.equal(calls, 0, "no remote stylesheet is requested");
    assert.equal(document.querySelector("style[data-library-fonts]"), null);
  } finally {
    globalThis.fetch = realFetch;
    resetFonts();
  }
});

test("pasted HTML is normalised to markdown-lite", () => {
  const md = htmlToMarkdown(
    "<h2>Title</h2><p>Hello <em>world</em> and <strong>bold</strong>.</p><ul><li>one</li><li>two</li></ul><blockquote>Quote</blockquote>",
  );
  assert.match(md, /^## Title/m);
  assert.match(md, /Hello \*world\* and \*\*bold\*\*\./);
  assert.match(md, /- one\n- two/);
  assert.match(md, /^> Quote$/m);
  assert.doesNotMatch(md, /<[a-z]/i);
});

test("pasted HTML drops page chrome and prefers the main article", () => {
  const page = `
    <html><head><title>The Gatekeeper - Daily Reads</title></head><body>
      <header><h1>Daily Reads</h1><a href="/">Home</a></header>
      <nav>上一章 | 目录 | 下一章</nav>
      <aside>Popular stories</aside>
      <main>
        <article>
          <h2>Chapter One</h2>
          <p>The gate stood at the edge of the world, older than any name spoken aloud.</p>
          <p>She had walked a long way to reach it, and the road did not intend to let her rest.</p>
        </article>
      </main>
      <footer>Copyright 2024 Daily Reads. All rights reserved.</footer>
      <form><button type="submit">Subscribe</button></form>
    </body></html>`;
  const md = htmlToMarkdown(page);
  assert.match(md, /## Chapter One/);
  assert.match(md, /gate stood at the edge/);
  for (const gone of ["Daily Reads", "上一章", "目录", "下一章", "Popular stories", "Copyright", "Subscribe"]) {
    assert.ok(!md.includes(gone), `chrome removed: ${gone}`);
  }
});

test("htmlTitleSuggestion: og:title beats title, title beats h1, site suffix stripped", () => {
  assert.equal(
    htmlTitleSuggestion('<html><head><title>A - Site</title><meta property="og:title" content="Real Name"/></head><body><h1>H</h1></body></html>'),
    "Real Name",
  );
  assert.equal(htmlTitleSuggestion("<html><head><title>Book Name — Fan Site</title></head><body><h1>X</h1></body></html>"), "Book Name");
  assert.equal(htmlTitleSuggestion("<html><head><title>Book Name | Fan Site</title></head><body></body></html>"), "Book Name");
  assert.equal(htmlTitleSuggestion("<html><head><title>Book Name - Fan Site</title></head><body></body></html>"), "Book Name");
  assert.equal(htmlTitleSuggestion("<html><head><title></title></head><body><h1>  Just a Heading  </h1></body></html>"), "Just a Heading");
  assert.equal(htmlTitleSuggestion("<html><body><p>nothing usable</p></body></html>"), null);
});

test("import wizard suggests the title when HTML is pasted", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderImport(app, { prefs });

  const area = document.querySelector("textarea.edit-area");
  area.value = "<html><head><title>Midnight Library - Archive</title></head><body><p>Text.</p></body></html>";
  area.dispatchEvent(new dom.window.Event("input"));
  assert.match(document.getElementById("toast-region").textContent, /Title suggested from page/);

  const click = (label) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  };
  click("Review");
  click("Continue");
  await waitFor(() => document.querySelector('input[aria-label="Work title"]'), 3000, "metadata title");
  assert.equal(document.querySelector('input[aria-label="Work title"]').value, "Midnight Library");
});

test("import wizard detects language from normalized text, not raw HTML tags", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderImport(app, { prefs });

  // Latin-dense chrome, tiny Chinese body: `detectLang` on the raw paste
  // would say Latin, on the normalized text it must say 简体.
  const html = `<html><body><nav>${"Menu Item | ".repeat(30)}</nav><p>这是简体中文的正文内容。</p><footer>${"Copyright Notice ".repeat(10)}</footer></body></html>`;

  const area = document.querySelector("textarea.edit-area");
  area.value = html;
  area.dispatchEvent(new dom.window.Event("input"));

  const click = (label) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  };
  click("Review");
  click("Continue");
  await waitFor(() => document.querySelector('input[aria-label="Work title"]'), 3000, "metadata step");
  const langSelect = [...document.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "zh-Hans"));
  assert.ok(langSelect, "language select rendered");
  assert.match(langSelect.options[0].textContent, /Auto \(简体\)/);
});

test("import wizard: paste → review → metadata → commit", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderImport(app, { prefs });

  const area = document.querySelector("textarea.edit-area");
  assert.ok(area, "paste step renders a textarea");
  area.value = "前言。\n\n第一章 开始\n\n内容一。\n\n第二章 继续\n\n内容二。";
  area.dispatchEvent(new dom.window.Event("input"));

  const click = (label) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  };

  click("Review");
  await waitFor(() => document.querySelectorAll(".toc-item").length === 2, 3000, "chapter list");
  assert.equal(document.querySelector('.toc-item input[type="text"]').value, "第一章 开始");
  assert.match(document.body.textContent, /第N章/, "detected family is shown");

  click("Continue");
  await waitFor(
    () => [...document.querySelectorAll(".settings-label")].some((node) => node.textContent === "Title"),
    3000,
    "metadata step",
  );
  assert.equal(document.querySelector('input[aria-label="Work title"]').value, "第一章 开始");
  click("Review import");

  await waitFor(
    () => [...document.querySelectorAll("button")].some((node) => node.textContent === "Import"),
    3000,
    "commit step",
  );
  click("Import");
  await waitFor(() => calls.some((c) => c.path === "/api/import" && c.method === "POST"), 3000, "import POST");
  const payload = JSON.parse(calls.find((c) => c.path === "/api/import").body);
  assert.equal(payload.mode, "new");
  assert.equal(payload.work.title, "第一章 开始");
  assert.equal(payload.work.lang, "zh-Hans");
  assert.equal(payload.chapters.length, 2);
  assert.match(payload.chapters[0].body, /前言/);
  assert.equal(payload.chapters[1].title, "第二章 继续");
  localStorage.clear();
});

test("import wizard: Crawl chapters fetches a TOC and keeps its source URL", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const app = document.querySelector("#app");
  await renderImport(app, { prefs: loadPrefs() });
  const click = (label) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  };

  const input = document.querySelector('input[aria-label="Fetch text from a URL"]');
  input.value = "https://novel.example/book/1";
  input.dispatchEvent(new dom.window.Event("input"));
  click("Crawl chapters");

  await waitFor(() => document.querySelectorAll(".toc-item").length === 2, 3000, "crawled chapters");
  assert.equal(document.querySelector('.toc-item input[type="text"]').value, "第1章");
  assert.match(document.body.textContent, /Fetched from novel\.example/);
  assert.doesNotMatch(document.body.textContent, /Heading pattern/, "a crawl has no paste to re-split");

  click("Continue");
  await waitFor(() => document.querySelector('input[aria-label="Work title"]'), 3000, "metadata step");
  assert.equal(document.querySelector('input[aria-label="Work title"]').value, "Crawled Book");
  assert.equal(document.querySelector('input[aria-label="Author"]').value, "Crawler");

  click("Review import");
  await waitFor(
    () => [...document.querySelectorAll("button")].some((node) => node.textContent === "Import"),
    3000,
    "commit step",
  );
  click("Import");
  await waitFor(() => calls.some((c) => c.path === "/api/import" && c.method === "POST"), 3000, "import POST");
  const payload = JSON.parse(calls.findLast((c) => c.path === "/api/import" && c.method === "POST").body);
  assert.equal(payload.work.sourceUrl, "https://novel.example/book/1");
  assert.equal(payload.work.title, "Crawled Book");
  assert.equal(payload.work.status, "ongoing");
  assert.deepEqual(payload.chapters.map((chapter) => chapter.title), ["第1章", "Chapter 2"]);
  assert.deepEqual(
    payload.chapters.map((chapter) => chapter.sourceUrl),
    ["https://novel.example/book/1/1.html", "https://novel.example/book/1/2.html"],
    "each chapter carries the page it came from, for the follow cron",
  );
  assert.equal(payload.work.lang, "zh-Hans", "the language is detected from the fetched bodies");
  localStorage.clear();
});

test("import wizard: custom pattern mode, live preview, invalid regex and suggester", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderImport(app, { prefs });

  const area = document.querySelector("textarea.edit-area");
  area.value =
    "Preamble.\n\n----\n\nChapter 12: The Beginning\n\nFirst body.\n\n----\n\nSecond body.";
  area.dispatchEvent(new dom.window.Event("input"));

  const click = (label) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  };

  click("Review");
  await waitFor(() => document.querySelectorAll(".toc-item").length === 1, 3000, "auto chapter list");

  // Fourth review mode, with Plain text / Regex inside.
  click("Custom pattern");
  await waitFor(
    () => document.querySelector('.seg button[data-key="literal"]'),
    3000,
    "custom mode panel",
  );
  // Empty input is reported inline instead of splitting everything.
  assert.match(document.querySelector(".inline-error").textContent, /Enter a pattern/);
  click("Plain text");
  assert.match(document.querySelector(".inline-error").textContent, /Enter a separator/);

  const separator = document.querySelector('input[aria-label="Custom separator"]');
  assert.ok(separator, "plain-text separator input");
  separator.value = "----";
  separator.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

  // Live preview updates without replacing the input (focus/caret survive).
  assert.equal(document.querySelectorAll(".toc-item").length, 2, "literal preview rows");
  assert.match(document.body.textContent, /2 chapter\(s\)/);
  assert.equal(
    document.querySelector('input[aria-label="Custom separator"]'),
    separator,
    "pattern input is not re-rendered while typing",
  );
  assert.equal(document.querySelectorAll(".toc-item input.text-input")[0].value, "Chapter 1");

  // An invalid regex shows an inline error instead of throwing.
  click("Regex");
  const pattern = document.querySelector('input[aria-label="Custom pattern"]');
  pattern.value = "[unclosed";
  pattern.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitFor(() => document.querySelector(".inline-error"), 3000, "invalid regex error");
  assert.match(document.querySelector(".inline-error").textContent, /^Invalid regex:/);
  assert.equal(document.querySelectorAll(".toc-item").length, 0, "no preview for an invalid regex");

  // Suggester: an example chapter title fills an editable regex.
  const example = document.querySelector('input[aria-label="Example chapter title"]');
  example.value = "Chapter 12: The Beginning";
  example.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  click("Suggest");
  const suggested = document.querySelector('input[aria-label="Custom pattern"]');
  assert.equal(suggested.value, "(?i)^Chapter\\s+[0-9]+\\b.*$");
  assert.equal(document.querySelector('.seg button[data-key="regex"]').getAttribute("aria-pressed"), "true");
  await waitFor(() => document.querySelectorAll(".toc-item").length === 1, 3000, "suggested regex preview");
  assert.ok(!document.querySelector(".inline-error"), "valid suggestion clears the error");

  // A punctuation separator suggestion switches to Plain text and fills it.
  example.value = "----";
  example.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  click("Suggest");
  const literal = document.querySelector('input[aria-label="Custom separator"]');
  assert.equal(literal.value, "----");
  assert.equal(document.querySelector('.seg button[data-key="literal"]').getAttribute("aria-pressed"), "true");

  // A generated Chapter N never becomes the work title; metadata asks for one.
  click("Continue");
  await waitFor(
    () => [...document.querySelectorAll(".settings-label")].some((node) => node.textContent === "Title"),
    3000,
    "metadata step",
  );
  assert.equal(document.querySelector('input[aria-label="Work title"]').value, "");
  localStorage.clear();
});

test("import custom mode caches the normalized HTML while typing", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderImport(app, { prefs });

  const realParser = globalThis.DOMParser;
  let parses = 0;
  globalThis.DOMParser = function countingParser(...args) {
    parses += 1;
    return new realParser(...args);
  };
  try {
    const area = document.querySelector("textarea.edit-area");
    area.value = "<p>Intro.</p><hr><p>One.</p><hr><p>Two.</p>";
    area.dispatchEvent(new dom.window.Event("input"));

    const click = (label) => {
      const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
      assert.ok(button, `button ${label}`);
      button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    };

    click("Review");
    await waitFor(() => document.querySelectorAll(".toc-item").length >= 1, 3000, "auto list");
    assert.ok(parses >= 1, "the pasted HTML is parsed once on review");
    const parsedOnce = parses;

    click("Custom pattern");
    click("Plain text");
    const input = document.querySelector('input[aria-label="Custom separator"]');
    for (const value of ["--", "***", "---"]) {
      input.value = value;
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    }
    assert.equal(parses, parsedOnce, "typing a pattern reuses the cached text");
    assert.equal(document.querySelectorAll(".toc-item").length, 2, "literal '---' splits the cached text");
  } finally {
    globalThis.DOMParser = realParser;
    localStorage.clear();
  }
});

// ---- Web Share Target hand-off ---------------------------------------------
//
// The manifest's `share_target` is `GET /import?title=&text=&url=`, so the OS
// share sheet lands on the wizard with those params. The contract is: fill the
// form, say where it came from, and touch nothing else — Fetch, Review and
// Import stay manual. `app.js` passes `route.search` into the view, which is
// what these tests hand it.

/** Opens the wizard the way the share sheet does and reports step 1. */
async function openShared(query) {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  history.replaceState({}, "", `/import${query ? `?${query}` : ""}`);
  const before = calls.length;
  await renderImport(document.querySelector("#app"), {
    prefs: loadPrefs(),
    search: new URLSearchParams(query),
  });
  return {
    url: document.querySelector('input[aria-label="Fetch text from a URL"]'),
    area: document.querySelector("textarea.edit-area"),
    notice: document.getElementById("toast-region").textContent,
    /** Any write the hand-off was not allowed to make on its own. */
    writes: () => calls.slice(before).filter((c) => c.method === "POST"),
  };
}

const clickButton = (label) => {
  const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
  assert.ok(button, `button ${label}`);
  button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
};

test("share target: a shared URL fills From URL, wins over text, and fetches nothing", async () => {
  const shared = await openShared("title=Shared%20Title&text=Pasted%20body%20text&url=https%3A%2F%2Fexample.com%2Fch-1");

  assert.equal(shared.url.value, "https://example.com/ch-1", "the address lands in the From URL box");
  assert.equal(shared.area.value, "", "url wins over text: a shared link is fetched, not pasted");
  assert.match(shared.notice, /Shared from your browser — review before importing/);
  assert.deepEqual(shared.writes(), [], "the hand-off never fetches or imports by itself");

  // The box is rebuilt on every step, so a shared address has to survive that.
  shared.area.value = "A body paragraph to get past the review step.";
  shared.area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  clickButton("Review");
  await waitFor(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Back"), 3000, "review step");
  clickButton("Back");
  const again = document.querySelector('input[aria-label="Fetch text from a URL"]');
  assert.ok(again && again !== shared.url, "step 1 was rebuilt from scratch");
  assert.equal(again.value, "https://example.com/ch-1", "the shared address came with it");
  assert.deepEqual(shared.writes(), [], "still no fetch, still no import");
  history.replaceState({}, "", "/");
  localStorage.clear();
});

test("share target: a schemeless shared host gets https://", async () => {
  const shared = await openShared("url=example.com%2Fchapter-1");
  assert.equal(shared.url.value, "https://example.com/chapter-1", "the fetcher only takes an absolute URL");
  assert.match(shared.notice, /Shared from your browser/);
  assert.deepEqual(shared.writes(), []);
  history.replaceState({}, "", "/");
  localStorage.clear();
});

test("share target: shared text lands in the paste box and the title reaches metadata", async () => {
  const shared = await openShared("title=My%20Shared%20Story&text=An%20intro%20paragraph.%0A%0AThe%20second%20one.");

  assert.match(shared.area.value, /An intro paragraph\./);
  assert.equal(shared.url.value, "", "no link shared, so the URL box stays empty");
  assert.match(shared.notice, /Shared from your browser/);
  assert.deepEqual(shared.writes(), [], "shared text is only staged for review");

  clickButton("Review");
  await waitFor(() => document.querySelectorAll(".toc-item").length >= 1, 3000, "chapter list");
  clickButton("Continue");
  await waitFor(() => document.querySelector('input[aria-label="Work title"]'), 3000, "metadata step");
  assert.equal(document.querySelector('input[aria-label="Work title"]').value, "My Shared Story", "the shared title is kept");
  assert.deepEqual(shared.writes(), [], "getting to metadata imports nothing");
  history.replaceState({}, "", "/");
  localStorage.clear();
});

test("share target: oversized shared text is refused with the CLI pointer", async () => {
  const shared = await openShared(`text=${"x".repeat(1_500_001)}`);
  assert.match(shared.notice, /library_cli\.py bootstrap/, "the same cap as a manual paste, the same message");
  assert.doesNotMatch(shared.notice, /Shared from your browser/, "the hand-off notice is not shown for a refusal");
  assert.equal(shared.area.value, "", "the oversized blob is not loaded into the wizard");
  assert.deepEqual(shared.writes(), []);
  history.replaceState({}, "", "/");
  localStorage.clear();
});

test("share target: a title-only share and a plain visit both leave the form alone", async () => {
  const titled = await openShared("title=Just%20a%20Title");
  assert.equal(titled.url.value, "");
  assert.equal(titled.area.value, "");
  assert.match(titled.notice, /Shared from your browser/, "it still says where it came from");
  assert.deepEqual(titled.writes(), []);

  const plain = await openShared("");
  assert.equal(plain.url.value, "", "an ordinary visit prefills nothing");
  assert.equal(plain.area.value, "");
  assert.equal(plain.notice, "", "and says nothing");
  assert.deepEqual(plain.writes(), []);

  // The documented fallback: called without `search`, the wizard reads the URL.
  history.replaceState({}, "", "/import?url=https%3A%2F%2Fexample.com%2Ffrom-location");
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  await renderImport(document.querySelector("#app"), { prefs: loadPrefs() });
  assert.equal(
    document.querySelector('input[aria-label="Fetch text from a URL"]').value,
    "https://example.com/from-location",
    "location.search still works for a direct call",
  );
  history.replaceState({}, "", "/");
  localStorage.clear();
});

test("work page: delete controls ask before hiding a chapter or work", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  assert.ok(document.querySelector('button[aria-label="Delete work"]'), "work delete action");
  assert.equal(document.querySelectorAll(".toc-delete").length, 2, "one delete action per chapter");
  assert.equal(document.querySelectorAll(".toc-edit").length, 2, "one rename action per chapter");

  document.querySelector(".toc-edit").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  const renameSheet = () => [...document.querySelectorAll(".drawer-sheet")]
    .find((node) => node.querySelector('input[aria-label="Chapter title"]'));
  await waitFor(renameSheet, 3000, "rename sheet");
  assert.equal(renameSheet().querySelector('input[aria-label="Chapter title"]').value, "Start", "rename pre-fills the title");
  [...renameSheet().querySelectorAll(".btn")].find((node) => node.textContent === "Cancel")
    .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => !renameSheet(), 3000, "rename sheet closes");

  document.querySelector(".toc-delete").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  const deleteSheet = () => [...document.querySelectorAll(".drawer-sheet")]
    .find((node) => node.querySelector("h2")?.textContent === "Delete this chapter?");
  await waitFor(deleteSheet, 3000, "delete confirmation");
  assert.ok([...deleteSheet().querySelectorAll(".btn")].some((node) => node.textContent === "Delete chapter"));

  const cancel = [...deleteSheet().querySelectorAll(".btn")].find((node) => node.textContent === "Cancel");
  cancel.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  localStorage.clear();
});

test("work page: combine mode picks rows, asks first, then posts the selection and reloads", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  const picks = () => [...document.querySelectorAll(".toc-combine-pick")];
  const bar = () => document.querySelector(".toc-combine-bar");
  const run = () => document.querySelector(".toc-combine-run");
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  const toggle = document.querySelector(".toc-combine-toggle");
  assert.ok(toggle, "a work with two chapters offers Combine");
  assert.equal(picks().length, 2, "one pick per row");
  assert.ok(picks().every((p) => p.hidden), "the picks stay hidden until the mode is entered");
  assert.ok(bar().hidden, "and so does the action bar");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");

  click(toggle);
  assert.equal(toggle.getAttribute("aria-pressed"), "true", "the toggle says the mode is on");
  assert.ok(picks().every((p) => !p.hidden), "selection mode shows a checkbox per row");
  assert.equal(bar().hidden, false, "the count and its actions appear");
  assert.match(bar().textContent, /0 selected/);
  assert.equal(run().disabled, true, "nothing picked yet");
  assert.equal(document.querySelector(".toc-edit").disabled, true, "rename is inert while selecting");
  assert.equal(document.querySelector(".toc-delete").disabled, true, "delete is inert while selecting");

  // Tapping a row belongs to the checkbox, not to the router.
  const row = document.querySelectorAll(".toc-row")[0];
  const pathname = location.pathname;
  const tap = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  row.dispatchEvent(tap);
  assert.ok(tap.defaultPrevented, "the tap is cancelled, so the reader never opens");
  assert.equal(location.pathname, pathname, "the tap did not navigate");
  assert.equal(picks()[0].checked, true, "the tap picked the chapter");
  assert.match(bar().textContent, /1 selected/);
  assert.equal(run().disabled, true, "one chapter is not yet a combine");

  // The checkbox itself takes the same path.
  picks()[1].checked = true;
  picks()[1].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.equal(run().disabled, false, "two picks arm the action");
  assert.match(bar().textContent, /2 selected/);
  assert.ok(document.querySelectorAll(".toc-row-wrap")[0].classList.contains("is-picked"), "the picked row is marked");

  click(run());
  const comboSheet = () => [...document.querySelectorAll(".drawer-sheet")]
    .find((node) => node.querySelector('input[aria-label="Combined chapter title"]'));
  await waitFor(comboSheet, 3000, "combine sheet");
  const input = () => comboSheet().querySelector('input[aria-label="Combined chapter title"]');
  assert.equal(input().value, "Start", "the title defaults to the earliest picked chapter");
  assert.match(comboSheet().textContent, /appended in reading order/, "it says how the text is joined");
  assert.match(comboSheet().textContent, /permanently deleted/, "and what is lost");
  assert.match(comboSheet().textContent, /renumbered/, "and that the rest renumber");

  // jsdom answers `location.reload()` with an unimplemented-navigation error —
  // the only observable proof the page reloads after the write landed.
  const reloads = [];
  const onNavigation = (err) => {
    if (/navigation to another Document/.test(err.message)) reloads.push(err.message);
  };
  dom.virtualConsole.on("jsdomError", onNavigation);

  input().value = "Opening";
  click([...comboSheet().querySelectorAll(".btn")].find((node) => node.textContent === "Combine chapters"));
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/chapters/combine" && c.method === "POST"), 3000, "combine POST");
  const post = calls.filter((c) => c.path === "/api/works/demo/chapters/combine").at(-1);
  assert.deepEqual(JSON.parse(post.body), { ids: [70, 71], title: "Opening" }, "ids in reading order, custom title");
  await waitFor(() => reloads.length > 0, 3000, "reload after the combine");
  assert.match(document.getElementById("toast-region").textContent, /Chapters combined/);
  dom.virtualConsole.off("jsdomError", onNavigation);

  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.match(css, /\.toc-combine-bar\[hidden\]\s*\{[^}]*display:\s*none/, "the flex bar must still honour hidden");
  assert.match(
    css,
    /\.toc-section\.is-combining \.toc-edit,\s*\.toc-section\.is-combining \.toc-delete\s*\{[^}]*display:\s*none/,
    "the CSS removes the delete tap too, not only the disabled attribute",
  );

  localStorage.clear();
});

test("work page: combine keeps to one volume and Cancel restores ordinary rows", async () => {
  const at = WORK.progress.updatedAt;
  detailExtra = {
    chapters: [
      { id: 70, slug: "001-start", title: "Start", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 20, updatedAt: at },
      { id: 71, slug: "002-next", title: "Next", volumeNum: 1, volumeLabel: null, chapterNumber: 2, wordCount: 20, updatedAt: at },
      { id: 72, slug: "v2-1", title: "Volume Two One", volumeNum: 2, volumeLabel: "Volume Two", chapterNumber: 1, wordCount: 20, updatedAt: at },
      { id: 73, slug: "v2-2", title: "Volume Two Two", volumeNum: 2, volumeLabel: null, chapterNumber: 2, wordCount: 20, updatedAt: at },
    ],
  };
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  const picks = () => [...document.querySelectorAll(".toc-combine-pick")];
  const check = (index, value) => {
    picks()[index].checked = value;
    picks()[index].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  };
  const hint = () => document.querySelector(".toc-combine-hint");
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");
  click(document.querySelector(".toc-combine-toggle"));
  assert.ok(picks().every((p) => !p.disabled), "before a pick, every volume is offered");

  check(2, true);
  assert.match(hint().textContent, /same volume/, "the hint names the rule");
  assert.equal(hint().hidden, false, "it shows once another volume is locked out");
  assert.equal(picks()[0].disabled, true, "volume one is out of reach while volume two is picked");
  assert.equal(picks()[1].disabled, true);
  assert.equal(picks()[3].disabled, false, "the rest of the picked volume stays available");

  check(3, true);
  assert.equal(document.querySelector(".toc-combine-run").disabled, false, "two of one volume arm the action");

  check(3, false);
  check(2, false);
  assert.ok(picks().every((p) => !p.disabled), "dropping the last pick unlocks the volumes");
  assert.equal(hint().hidden, true, "a single-volume work is never lectured");
  assert.equal(document.querySelector(".toc-combine-run").disabled, true);

  click([...document.querySelectorAll(".toc-combine-bar .btn")].find((node) => node.textContent === "Cancel"));
  assert.ok(picks().every((p) => p.hidden), "the checkboxes leave with the mode");
  assert.ok(document.querySelector(".toc-combine-bar").hidden, "and the bar with them");
  assert.equal(document.querySelector(".toc-edit").disabled, false, "rename is live again");
  assert.equal(document.querySelector(".toc-delete").disabled, false, "delete is live again");

  const tap = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  document.querySelectorAll(".toc-row")[0].dispatchEvent(tap);
  assert.equal(tap.defaultPrevented, false, "a row is an ordinary link again");
  assert.equal(picks()[0].checked, false, "and no longer toggles a pick");

  detailExtra = {};
  localStorage.clear();
});

test("work page: tag pills, browser-tag removal, and the edit/add-chapter sheets", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  assert.match(document.body.textContent, /Demo Novel/);
  assert.match(document.body.textContent, /export --mode api/, "origin: web hint is shown");
  // CLI-declared tag is labelled and has no remove button; browser tag does.
  assert.ok(document.querySelector('button[aria-label="Remove tag browser"]'));
  assert.equal(document.querySelector('button[aria-label="Remove tag fantasy"]'), null);
  const declared = [...document.querySelectorAll(".w-tags .tag")].find((node) => node.textContent.includes("fantasy"));
  assert.match(declared.textContent, /work\.yaml/);

  document.querySelector('button[aria-label="Remove tag browser"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/tags" && c.method === "PUT"), 3000, "tag PUT");
  const put = calls.find((c) => c.path === "/api/works/demo/tags" && c.method === "PUT");
  assert.deepEqual(JSON.parse(put.body), { tags: ["fantasy"] });

  document.querySelector('button[aria-label="Edit work"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector('input[aria-label="Title"]'), 3000, "edit sheet");
  assert.equal(document.querySelector('input[aria-label="Title"]').value, "Demo Novel");
  const slugInput = document.querySelector('input[aria-label="Slug"]');
  assert.equal(slugInput.value, "demo");
  assert.equal(slugInput.readOnly, false, "the slug is editable in the edit sheet");
  [...document.querySelectorAll(".drawer-head .icon-btn")].at(-1).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

  document.querySelector('button[aria-label="Add chapter"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector('textarea[aria-label="Chapter text (Markdown-lite)"]'), 3000, "add chapter sheet");
  const area = document.querySelector('textarea[aria-label="Chapter text (Markdown-lite)"]');
  area.value = "A new chapter body.";
  const add = [...document.querySelectorAll("button")].find((node) => node.textContent === "Add chapter");
  add.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/chapters" && c.method === "POST"), 3000, "chapter POST");
  const post = calls.find((c) => c.path === "/api/works/demo/chapters" && c.method === "POST");
  const payload = JSON.parse(post.body);
  assert.equal(payload.body, "A new chapter body.");
  assert.equal(payload.volumeNum, 1);
  localStorage.clear();
});

test("tag fields split on spaces as well as commas", async () => {
  const { parseTagInput } = await import("../../src/ui/lib/tags.js");
  assert.deepEqual(parseTagInput("Sci Fi 歷史、言情"), ["Sci", "Fi", "歷史", "言情"]);
  assert.deepEqual(parseTagInput("fantasy,  browser ,,,"), ["fantasy", "browser"]);
  assert.deepEqual(parseTagInput("  "), []);
  assert.deepEqual(parseTagInput(""), []);
});

test("the tag editor posts one entry per space-separated word", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  const addTag = [...document.querySelectorAll("button")].find((node) => node.textContent === "+ Tag");
  addTag.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector('input[aria-label="Tags"]'), 3000, "tag sheet");
  const input = document.querySelector('input[aria-label="Tags"]');
  assert.equal(input.value, "fantasy, browser", "existing tags come back as parseable entries");
  input.value = "Sci Fi 歷史";
  const save = [...document.querySelectorAll("button")].find((node) => node.textContent === "Save");
  save.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/tags" && c.method === "PUT"), 3000, "tag PUT");
  const put = calls.filter((c) => c.path === "/api/works/demo/tags" && c.method === "PUT").at(-1);
  assert.deepEqual(JSON.parse(put.body).tags, ["Sci", "Fi", "歷史"], "the Worker owns canonicalization");
  localStorage.clear();
});

test("work page: the edit sheet rolls a cover without saving or reloading", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const generate = document.querySelector(".cover-editor-actions button");
  assert.equal(generate.textContent, "Generate cover", "a coverless work offers Generate, not Regenerate");

  const before = calls.length;
  click(generate);
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/cover" && c.method === "POST"), 3000, "cover POST");
  assert.equal(calls.slice(before).filter((c) => c.method === "PATCH").length, 0, "a clean form must not be saved to roll art");

  await waitFor(() => document.querySelector(".cover-editor-thumb img"), 3000, "cover preview");
  assert.equal(
    document.querySelector(".cover-editor-thumb img").getAttribute("src"),
    "/api/media/covers/demo.svg?v=abc123",
    "the preview must bypass the cached previous roll",
  );
  assert.equal(generate.textContent, "Regenerate cover");
  assert.equal(generate.disabled, false, "the button must be re-armed for another roll");

  // The sheet stays open so several rolls can be compared.
  assert.ok(document.querySelector(".drawer-sheet"));
  localStorage.clear();
});

test("work page: the edit sheet paints an AI cover through the same preview path", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const buttons = [...document.querySelectorAll(".cover-editor-actions button")];
  const paint = buttons.find((node) => node.textContent === "AI cover");
  assert.ok(paint, "the AI cover button sits next to the procedural roll");

  const before = calls.length;
  click(paint);
  await waitFor(() => document.querySelector('textarea[aria-label="Cover prompt"]'), 3000, "the review sheet");
  const promptArea = document.querySelector('textarea[aria-label="Cover prompt"]');
  await waitFor(() => promptArea.value.includes("PROMPT"), 3000, "the prepared prompt");
  assert.equal(calls.slice(before).filter((c) => c.method === "PATCH").length, 0, "a clean form must not be saved to paint");

  click(topSheetButtons().find((node) => node.textContent === "Paint"));
  await waitFor(() => calls.slice(before).some((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST"), 3000, "AI cover POST");
  const coverCall = calls.slice(before).find((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST");
  assert.deepEqual(JSON.parse(coverCall.body), { prompt: promptArea.value }, "the reviewed prompt is what paints");

  await waitFor(() => document.querySelector(".cover-candidates img"), 3000, "the candidate appears in the review sheet");
  assert.equal(
    document.querySelector(".cover-candidates img").getAttribute("src"),
    "/api/media/covers/demo/ai-def456.svg?v=def456",
    "the candidate thumbnail bypasses the cache",
  );
  // The fresh paint is shown at review size in the same parameters-and-prompt
  // sheet, not only as a thumbnail below the form.
  const reviewSheet = [...document.querySelectorAll(".drawer-sheet")].at(-1);
  assert.ok(reviewSheet.querySelector('textarea[aria-label="Cover prompt"]'), "the paint lands in the same sheet");
  assert.ok(reviewSheet.querySelector('select[aria-label="Style"]'), "the options stay with the photo");
  await waitFor(() => document.querySelector(".cover-review-preview img"), 3000, "the painted photo at review size");
  assert.equal(
    document.querySelector(".cover-review-preview img").getAttribute("src"),
    "/api/media/covers/demo/ai-def456.svg?v=def456",
    "the review preview shows the fresh paint",
  );
  assert.equal(topSheetButtons().find((node) => node.textContent === "Save cover").disabled, false, "the fresh paint can be saved");
  assert.ok(topSheetButtons().some((node) => node.textContent === "Regenerate"), "the same sheet offers another paint");
  // Tapping the preview opens the full-screen viewer for a closer look.
  click(document.querySelector(".cover-review-preview"));
  await waitFor(() => document.querySelector(".cover-lightbox"), 3000, "full-screen review");
  click(document.querySelector(".cover-lightbox-close"));
  await waitFor(() => !document.querySelector(".cover-lightbox"), 3000, "the viewer closes");
  assert.equal(
    document.querySelector(".cover-editor-thumb img"),
    null,
    "painting alone must not replace the saved cover (still the title fallback)",
  );
  assert.equal(paint.textContent, "AI cover");
  assert.equal(paint.disabled, false, "the button must be re-armed");
  assert.equal(buttons.find((node) => node.textContent === "Generate cover").disabled, false);
  assert.ok(document.querySelector(".drawer-sheet"), "the sheet stays open to compare");

  const beforeSave = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Save cover"));
  await waitFor(
    () => calls.slice(beforeSave).some((c) => c.path === "/api/works/demo/ai/covers/901/save" && c.method === "POST"),
    3000,
    "Save promotes the candidate",
  );
  await waitFor(
    () => document.querySelector(".cover-editor-thumb img")?.getAttribute("src") === "/api/media/covers/demo/ai-def456.svg?v=def456",
    3000,
    "the saved cover updates the edit-sheet preview",
  );
  await waitFor(() => document.querySelectorAll(".drawer-sheet").length === 1, 3000, "Save closes the review sheet");
  localStorage.clear();
});

/** The demo work with no summary: the AI cover must ask before painting. */
function summarylessDetail() {
  detailExtra = {
    work: { ...WORK, summary: null, lang: null, origin: "web", sourceUrl: null, sourceAdapter: null, lastFollowAt: null, followError: null },
  };
}

/** The topmost sheet's buttons — a closing sheet lingers 300ms in the DOM. */
const topSheetButtons = () => [...[...document.querySelectorAll(".drawer-sheet")].at(-1).querySelectorAll("button")];

test("work page: AI cover without a summary auto-drafts through prepare, then paints the reviewed prompt", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  summarylessDetail();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const paint = [...document.querySelectorAll(".cover-editor-actions button")].find((node) => node.textContent === "AI cover");
  const before = calls.length;
  click(paint);
  await waitFor(() => calls.slice(before).some((c) => c.path.endsWith("/ai/cover/prepare")), 3000, "prepare runs on open — no consent question");
  assert.equal(calls.slice(before).some((c) => c.path.endsWith("/ai/suggest")), false, "the draft happens server-side inside prepare");
  await waitFor(
    () => document.querySelector('textarea[aria-label="Cover prompt"]')?.value.includes(aiDraft.summary),
    3000,
    "the prompt carries the auto-drafted summary",
  );
  assert.equal(document.querySelector('textarea[aria-label="Summary"]').value, aiDraft.summary, "the form shows the saved draft");
  assert.equal(calls.slice(before).filter((c) => c.method === "PATCH").length, 0, "prepare saved the draft server-side; the form baseline stays clean");

  click(topSheetButtons().find((node) => node.textContent === "Paint"));
  await waitFor(() => calls.slice(before).some((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST"), 3000, "AI cover POST");
  const since = calls.slice(before);
  const coverCall = since.find((c) => c.path === "/api/works/demo/ai/cover");
  assert.ok(JSON.parse(coverCall.body).prompt.includes(aiDraft.summary), "the reviewed prompt paints");
  assert.equal(since.filter((c) => c.method === "PATCH").length, 0, "rollCover must not save the old summary back over the draft");
  assert.equal(since.some((c) => c.path.endsWith("/tags") && c.method === "PUT"), false, "the draft's tags are not applied");

  await waitFor(() => document.querySelector(".cover-candidates img"), 3000, "painted candidate");
  assert.equal(document.querySelector(".cover-candidates img").getAttribute("src"), "/api/media/covers/demo/ai-def456.svg?v=def456");
  assert.equal(
    document.querySelector(".cover-editor-thumb img"),
    null,
    "the drafted summary + paint do not replace the saved cover",
  );
  detailExtra = {};
  localStorage.clear();
});

test("work page: AI cover review — Cancel closes without painting", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  summarylessDetail();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const paint = [...document.querySelectorAll(".cover-editor-actions button")].find((node) => node.textContent === "AI cover");

  click(paint);
  await waitFor(() => topSheetButtons().some((node) => node.textContent === "Cancel"), 3000, "the review sheet");
  const before = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Cancel"));
  await waitFor(() => document.querySelectorAll(".drawer-sheet").length === 1, 3000, "the review sheet closes");
  assert.equal(calls.slice(before).length, 0, "Cancel paints nothing");
  detailExtra = {};
  localStorage.clear();
});

test("work page: AI cover review — Cancel after a paint saves nothing and returns to the edit sheet", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const paint = [...document.querySelectorAll(".cover-editor-actions button")].find((node) => node.textContent === "AI cover");
  click(paint);
  await waitFor(() => document.querySelector('textarea[aria-label="Cover prompt"]')?.value.includes("PROMPT"), 3000, "the prepared prompt");

  const before = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Paint"));
  await waitFor(() => document.querySelector(".cover-review-preview img"), 3000, "the painted photo");

  click(topSheetButtons().find((node) => node.textContent === "Cancel"));
  await waitFor(() => document.querySelectorAll(".drawer-sheet").length === 1, 3000, "back to the edit sheet");
  assert.equal(
    calls.slice(before).some((c) => c.path.endsWith("/save") && c.method === "POST"),
    false,
    "Cancel promotes no candidate",
  );
  assert.ok(document.querySelector(".cover-editor"), "the work edit sheet is what remains");
  assert.equal(document.querySelector(".cover-editor-thumb img"), null, "the work keeps its previous cover");
  localStorage.clear();
});

test("work page: cover options rebuild the prompt; manual edits paint as-is", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const paint = [...document.querySelectorAll(".cover-editor-actions button")].find((node) => node.textContent === "AI cover");
  click(paint);
  await waitFor(() => document.querySelector('textarea[aria-label="Cover prompt"]')?.value.includes("PROMPT"), 3000, "the prepared prompt");
  const promptArea = document.querySelector('textarea[aria-label="Cover prompt"]');

  const reviewSheet = [...document.querySelectorAll(".drawer-sheet")].at(-1);
  const option = (label) => reviewSheet.querySelector(`select[aria-label="${label}"]`);
  const style = option("Style");
  const mood = option("Mood");
  const era = option("Era");
  const race = option("Characters' race");
  const people = option("People in frame");
  const scene = reviewSheet.querySelector('input[aria-label="Scene"]');
  style.value = "电影感";
  style.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await waitFor(() => promptArea.value.includes("style=电影感"), 3000, "the option rebuilds the prompt");
  mood.value = "忧郁";
  mood.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  era.value = "近未来";
  era.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  race.value = "东亚人";
  race.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  people.value = "2人";
  people.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  scene.value = "灯塔";
  scene.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await waitFor(
    () => ["mood=忧郁", "era=近未来", "people=2人", "scene=灯塔"].every((text) => promptArea.value.includes(text)),
    3000,
    "every option rides the prompt",
  );
  const prepared = calls.filter((c) => c.path.endsWith("/ai/cover/prepare"));
  // The race starts at East Asian and every other field at "Any"; the reader's
  // answers are what ride the prepare body.
  assert.deepEqual(JSON.parse(prepared.at(-1).body), {
    style: "电影感", mood: "忧郁", era: "近未来",
    race: "东亚人", people: "2人", scene: "灯塔",
  });

  promptArea.value = "手改的提示词";
  const before = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Paint"));
  await waitFor(() => calls.slice(before).some((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST"), 3000, "AI cover POST");
  const coverCall = calls.slice(before).find((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST");
  assert.deepEqual(JSON.parse(coverCall.body), { prompt: "手改的提示词" }, "the reader's final text is sent verbatim");
  localStorage.clear();
});

test("work page: Regenerate summary re-drafts a stored summary inside the cover review", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const paint = [...document.querySelectorAll(".cover-editor-actions button")].find((node) => node.textContent === "AI cover");
  click(paint);
  await waitFor(
    () => document.querySelector('textarea[aria-label="Cover prompt"]')?.value.includes(`summary=${WORK.summary}`),
    3000,
    "the prompt carries the stored summary",
  );

  const before = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Regenerate summary"));
  await waitFor(() => calls.slice(before).some((c) => c.path.endsWith("/ai/cover/prepare")), 3000, "the redraft prepare");
  assert.equal(JSON.parse(calls.slice(before).find((c) => c.path.endsWith("/ai/cover/prepare")).body).redraft, true);
  await waitFor(
    () => document.querySelector('textarea[aria-label="Cover prompt"]').value.includes(aiDraft.summary),
    3000,
    "the prompt carries the fresh draft",
  );
  assert.equal(document.querySelector('textarea[aria-label="Summary"]').value, aiDraft.summary, "the form shows the re-drafted summary");
  assert.equal(calls.slice(before).filter((c) => c.method === "PATCH").length, 0, "the server saved it; the form baseline stays clean");

  const beforePaint = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Paint"));
  await waitFor(() => calls.slice(beforePaint).some((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST"), 3000, "AI cover POST");
  const coverCall = calls.slice(beforePaint).find((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST");
  assert.ok(JSON.parse(coverCall.body).prompt.includes(aiDraft.summary), "the fresh draft is what paints");
  localStorage.clear();
});

test("work page: a failed draft leaves a reviewable title-only prompt with a warning", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  summarylessDetail();
  aiDraftFails = true;
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  click(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector(".cover-editor"), 3000, "cover row in the edit sheet");
  const paint = [...document.querySelectorAll(".cover-editor-actions button")].find((node) => node.textContent === "AI cover");
  click(paint);
  await waitFor(() => document.querySelector('textarea[aria-label="Cover prompt"]')?.value.includes("PROMPT"), 3000, "the title-only prompt");
  const promptArea = document.querySelector('textarea[aria-label="Cover prompt"]');
  assert.equal(promptArea.value.includes("summary="), false, "no draft reached the prompt");
  const warning = [...document.querySelectorAll(".drawer-sheet")].at(-1).querySelector(".inline-error");
  assert.equal(warning.hidden, false, "the reader is told why the summary is missing");
  assert.match(warning.textContent, /model request failed/i);

  const before = calls.length;
  click(topSheetButtons().find((node) => node.textContent === "Paint"));
  await waitFor(() => calls.slice(before).some((c) => c.path === "/api/works/demo/ai/cover" && c.method === "POST"), 3000, "still paintable");
  aiDraftFails = false;
  detailExtra = {};
  localStorage.clear();
});

test("work page: the hero cover opens full screen and every dismiss path closes it", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  document.documentElement.classList.remove("is-cover-view");
  localStorage.clear();
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  const app = document.querySelector("#app");

  WORK.coverUrl = "/api/media/covers/demo.svg";
  try {
    await renderWork(app, "demo", { prefs: loadPrefs() });
    await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

    const trigger = document.querySelector(".cover-expand");
    assert.ok(trigger, "the hero cover is wrapped in a control");
    assert.equal(trigger.tagName, "BUTTON", "a real button, so keyboard and touch users can open it");
    assert.match(trigger.getAttribute("aria-label"), /full screen/i);
    assert.ok(trigger.querySelector(".cover img"), "the hero still renders the art");

    trigger.focus();
    click(trigger);
    await waitFor(() => document.querySelector(".cover-lightbox"), 3000, "full-screen cover");
    const viewer = document.querySelector(".cover-lightbox");
    assert.equal(viewer.getAttribute("role"), "dialog");
    assert.equal(viewer.getAttribute("aria-modal"), "true");
    assert.match(viewer.getAttribute("aria-label"), /Demo Novel/);
    assert.equal(
      viewer.querySelector(".cover img").getAttribute("src"),
      "/api/media/covers/demo.svg",
      "the viewer shows the same art, not a re-generated copy",
    );
    assert.ok(document.documentElement.classList.contains("is-cover-view"), "the page behind is scroll-locked");
    assert.equal(document.activeElement, viewer, "focus moves into the viewer");

    // Tapping the art keeps it open; the backdrop is the dismiss target.
    click(viewer.querySelector(".cover"));
    assert.ok(document.querySelector(".cover-lightbox"), "the art itself does not dismiss");
    click(viewer);
    await waitFor(() => !document.querySelector(".cover-lightbox"), 3000, "backdrop closes");
    assert.ok(!document.documentElement.classList.contains("is-cover-view"), "scroll lock is released");
    assert.equal(document.activeElement, trigger, "focus returns to the cover button");

    // The close button and Escape both dismiss it too.
    click(trigger);
    await waitFor(() => document.querySelector(".cover-lightbox"), 3000, "viewer reopens");
    click(document.querySelector(".cover-lightbox-close"));
    await waitFor(() => !document.querySelector(".cover-lightbox"), 3000, "close button closes");

    click(trigger);
    await waitFor(() => document.querySelector(".cover-lightbox"), 3000, "viewer reopens");
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => !document.querySelector(".cover-lightbox"), 3000, "escape closes");
  } finally {
    WORK.coverUrl = null;
  }

  // jsdom has no layout, so pin the rules that make this a full-screen overlay.
  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.match(css, /\.cover-expand\s*\{[^}]*cursor:\s*zoom-in/, "the cover advertises that it opens");
  assert.match(css, /\.cover-lightbox\s*\{[^}]*position:\s*fixed/, "the viewer is fixed to the viewport");
  assert.match(css, /\.cover-lightbox\s*\{[^}]*inset:\s*0/, "the viewer has no gaps");
  assert.match(css, /\.cover-lightbox \.cover\s*\{[^}]*max-height:\s*86(?:d)?vh/, "the art is bounded by the viewport");
  assert.match(css, /html\.is-cover-view[^{]*\{[^}]*overflow:\s*hidden/, "the page behind cannot scroll while open");
  localStorage.clear();
});

test("back buttons step one level up instead of retracing browser history", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const prefs = loadPrefs();
  const app = document.querySelector("#app");
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

  // The reported case: open a chapter, return to the ToC, then press Library.
  await renderWork(app, "demo", { prefs });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");
  history.pushState({}, "", "/w/demo/001-start");
  const libraryBtn = [...document.querySelectorAll("button")]
    .find((b) => b.classList.contains("btn-ghost") && b.textContent.includes("Library"));
  click(libraryBtn);
  assert.equal(location.pathname, "/", "work back goes to the library, not the chapter just read");

  history.pushState({}, "", "/w/demo/001-start");
  await renderBookmarks(app);
  click(document.querySelector('button[aria-label="Back to library"]'));
  assert.equal(location.pathname, "/", "bookmarks back goes to the library");

  history.pushState({}, "", "/bookmarks");
  await renderSearch(app, {});
  click(document.querySelector('button[aria-label="Back to library"]'));
  assert.equal(location.pathname, "/", "search back goes to the library");
});

// ---- Offline reading ------------------------------------------------------

/** jsdom always reports onLine === true; the reader reads it off `navigator`. */
function setOnline(value) {
  Object.defineProperty(dom.window.navigator, "onLine", { value, configurable: true });
}

/** Prefetches recorded since a marker in the shared `calls` log. */
const prefetches = (since, slug = "002-next") =>
  calls.slice(since).filter((c) => c.path === `/api/works/demo/chapters/${slug}` && c.method === "GET").length;

test("reader prefetches the next chapter once per load to warm the offline cache", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  const before = calls.length;
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "001-start",
    prefs,
    savePrefs: () => {},
  });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");
  await waitFor(() => prefetches(before) > 0, 3000, "next-chapter prefetch");
  assert.equal(prefetches(before), 1, "the chapter after this one, in work order");

  // Once per load only — scrolling must not turn the reader into a crawler.
  window.dispatchEvent(new dom.window.Event("scroll"));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(prefetches(before), 1, "no prefetch on scroll or re-render");
  cleanup();
});

test("reader does not prefetch past the last chapter of the work", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  const before = calls.length;
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "002-next",
    prefs,
    savePrefs: () => {},
  });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");
  const chapterReads = calls
    .slice(before)
    .filter((c) => c.method === "GET" && /^\/api\/works\/demo\/chapters\//.test(c.path));
  assert.equal(chapterReads.length, 1, "only the chapter being read is fetched");
  assert.equal(chapterReads[0].path, "/api/works/demo/chapters/002-next");
  cleanup();
});

test("reader flags the offline queue and clears the flag on reconnect", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  setOnline(false);
  let cleanup = null;
  try {
    cleanup = await renderReader(document.querySelector("#app"), {
      slug: "demo",
      chapter: "001-start",
      prefs,
      savePrefs: () => {},
    });
    await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks");

    const note = document.querySelector(".offline-banner");
    assert.ok(note, "the offline note is mounted while offline");
    assert.ok(note.classList.contains("banner"), "it reuses the banner styling, not a bespoke box");
    assert.ok(note.querySelector("svg"), "and carries an icon like the other banners");
    assert.match(note.textContent, /Offline/);
    assert.match(note.textContent, /sync/i, "it says progress will sync");
    assert.ok(note.closest(".reader-body"), "it sits in the reading column");

    // Shown and hidden by mounting/unmounting, so no CSS rule can leave a
    // ghost across the text.
    window.dispatchEvent(new dom.window.Event("online"));
    assert.equal(document.querySelector(".offline-banner"), null, "cleared when back online");
    window.dispatchEvent(new dom.window.Event("offline"));
    assert.ok(document.querySelector(".offline-banner"), "shown again when the link drops");
  } finally {
    setOnline(true);
    cleanup?.();
  }

  // The listeners must not outlive the view: re-mounting the reader elsewhere
  // would otherwise double-handle every online/offline event.
  const stray = document.querySelector(".offline-banner");
  stray?.remove();
  setOnline(false);
  window.dispatchEvent(new dom.window.Event("offline"));
  assert.equal(document.querySelector(".offline-banner"), null, "cleanup removed the listeners");
  setOnline(true);
});

// ---- AI assist ------------------------------------------------------------

const clickNode = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
const buttonLabeled = (label, scope = document) =>
  [...scope.querySelectorAll("button")].find((node) => node.textContent === label);
/** The review sheet, once the draft has come back. */
const aiSheet = () =>
  [...document.querySelectorAll(".drawer-sheet")].find((node) => node.querySelector('textarea[aria-label="AI summary"]'));
const writesSince = (since) =>
  calls.slice(since).filter((c) => ["PATCH", "PUT", "POST", "DELETE"].includes(c.method) && !c.path.endsWith("/ai/suggest"));
/** Everything the wizard issued after its own import POST: the assist's footprint. */
const afterImport = () => {
  const index = calls.findLastIndex((c) => c.path === "/api/import" && c.method === "POST");
  return calls.slice(index + 1);
};
/** Writes only: asking for a draft is not one. */
const writesAfterImport = () => afterImport().filter((c) => c.method !== "GET" && !c.path.endsWith("/ai/suggest"));

function resetAiDraft() {
  aiDraft = { summary: "Rain, a city, a detective out of time.", tags: ["noir", "urban", "fantasy", "browser"] };
  aiDraftFails = false;
}

test("work page: Summarize opens a review sheet, and Apply writes the summary and merged browser tags", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  resetAiDraft();
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  const summarize = buttonLabeled("Summarize", document.querySelector(".work-actions"));
  assert.ok(summarize, "the work page offers a Summarize action");
  // The sheet, not CSS, is what gates the tap: an inert button would look alive.
  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.doesNotMatch(css, /\.work-actions[^{]*\{[^}]*pointer-events:\s*none/, "nothing in the action row eats the tap");

  clickNode(summarize);
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/ai/suggest" && c.method === "POST"), 3000, "suggest POST");
  assert.equal(calls.filter((c) => c.path.endsWith("/ai/suggest")).at(-1).body, undefined, "the draft request has no body");
  assert.equal(summarize.disabled, true, "the button holds its loading state while the model runs");

  await waitFor(aiSheet, 3000, "AI review sheet");
  const sheet = aiSheet();
  assert.equal(sheet.querySelector('textarea[aria-label="AI summary"]').value, aiDraft.summary);
  const pills = [...sheet.querySelectorAll('[aria-label="Suggested tags"] .chip')];
  assert.deepEqual(pills.map((pill) => pill.textContent), ["#noir", "#urban", "#fantasy", "#browser"]);
  assert.deepEqual(pills.map((pill) => pill.getAttribute("aria-pressed")), ["true", "true", "true", "true"], "all on by default");
  // A tag the work already carries — from work.yaml or from the browser — is
  // pressed and inert, so Apply cannot re-claim a CLI tag as a browser tag.
  assert.equal(pills[2].disabled, true, "an existing CLI tag is shown as already applied");
  assert.equal(pills[3].disabled, true, "an existing browser tag too");
  const replace = sheet.querySelector('input[aria-label="Replace existing tags"]');
  assert.ok(replace, "the review sheet offers an override");
  assert.equal(replace.checked, false, "merging into the existing tags is the default");

  clickNode(pills[1]);
  assert.equal(pills[1].getAttribute("aria-pressed"), "false", "a pill can be turned off");

  const mark = calls.length;
  const since = () => calls.slice(mark);
  const sent = (method, target) => since().filter((c) => c.method === method && c.path === target).at(-1);
  clickNode(buttonLabeled("Apply", sheet));
  await waitFor(() => since().some((c) => c.method === "PATCH" && c.path === "/api/works/demo"), 3000, "summary PATCH");
  assert.deepEqual(JSON.parse(sent("PATCH", "/api/works/demo").body), { summary: aiDraft.summary }, "only the summary rides the PATCH");

  await waitFor(() => since().some((c) => c.method === "PUT" && c.path === "/api/works/demo/tags"), 3000, "tag PUT");
  // "browser" is the work's only browser tag and must survive; "urban" was
  // deselected; "fantasy" is CLI-declared and must not be pulled into the set.
  assert.deepEqual(JSON.parse(sent("PUT", "/api/works/demo/tags").body), { tags: ["browser", "noir"] });
  assert.equal(since().filter((c) => c.path.startsWith("/api/works/demo/chapters")).length, 0, "no chapter was touched");
  assert.equal(writesSince(mark).length, 2, "exactly the two writes the review approved");
  await waitFor(() => !aiSheet(), 3000, "sheet closes after Apply");
  localStorage.clear();
});

test("work page: Apply can replace the existing browser tags instead of merging", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  resetAiDraft();
  // A browser tag the draft does not suggest must disappear when the reader
  // asks to replace, while the work.yaml tag is kept server-side.
  detailExtra = {
    tagDetails: [
      { name: "fantasy", fromCli: true, fromWeb: false },
      { name: "browser", fromCli: false, fromWeb: true },
      { name: "old-web", fromCli: false, fromWeb: true },
    ],
  };
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  clickNode(buttonLabeled("Summarize", document.querySelector(".work-actions")));
  await waitFor(aiSheet, 3000, "AI review sheet");
  const sheet = aiSheet();
  const replace = sheet.querySelector('input[aria-label="Replace existing tags"]');
  assert.ok(replace, "the review sheet offers an override");
  assert.equal(replace.checked, false, "merging is still the default");
  replace.checked = true;
  replace.dispatchEvent(new dom.window.Event("change"));

  const mark = calls.length;
  clickNode(buttonLabeled("Apply", sheet));
  await waitFor(() => calls.slice(mark).some((c) => c.method === "PUT" && c.path === "/api/works/demo/tags"), 3000, "tag PUT");

  const put = calls.slice(mark).filter((c) => c.method === "PUT" && c.path === "/api/works/demo/tags").at(-1);
  // "old-web" was only in the browser set and is gone; "browser" was suggested
  // too, so it stays; "fantasy" is CLI-owned and never sent.
  assert.deepEqual(JSON.parse(put.body), { tags: ["noir", "urban", "browser"] });
  localStorage.clear();
  detailExtra = {};
});

test("work page: cancelling the AI sheet writes nothing", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  resetAiDraft();
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  clickNode(buttonLabeled("Summarize", document.querySelector(".work-actions")));
  await waitFor(aiSheet, 3000, "AI review sheet");
  const mark = calls.length;
  clickNode(buttonLabeled("Cancel", aiSheet()));
  await waitFor(() => !aiSheet(), 3000, "sheet closed");

  assert.deepEqual(writesSince(mark), [], "a dismissed draft never reaches the library");
  const summarize = buttonLabeled("Summarize", document.querySelector(".work-actions"));
  assert.equal(summarize.disabled, false, "the button is usable again afterwards");
  assert.equal(summarize.textContent, "Summarize");
  localStorage.clear();
});

test("work page: a failed draft toasts and opens no sheet", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  resetAiDraft();
  aiDraftFails = true;
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  const mark = calls.length;
  clickNode(buttonLabeled("Summarize", document.querySelector(".work-actions")));
  await waitFor(() => document.querySelector(".toast.err"), 3000, "error toast");
  assert.match(document.querySelector(".toast").textContent, /model request failed/i);
  assert.equal(aiSheet(), undefined);
  assert.deepEqual(writesSince(mark), [], "nothing is applied on failure");
  localStorage.clear();
});

/** Walks the wizard from the paste step to metadata (and optionally commit). */
async function toMetadata({ text, tags, search } = {}) {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  history.replaceState({}, "", search ? `/import?${search}` : "/import");
  await renderImport(document.querySelector("#app"), { prefs: loadPrefs(), search: search ? new URLSearchParams(search) : undefined });
  const area = document.querySelector("textarea.edit-area");
  area.value = text ?? "前言。\n\n第一章 开始\n\n内容一。\n\n第二章 继续\n\n内容二。";
  area.dispatchEvent(new dom.window.Event("input"));
  clickNode(buttonLabeled("Review"));
  await waitFor(() => document.querySelectorAll(".toc-item").length >= 1, 3000, "chapter list");
  clickNode(buttonLabeled("Continue"));
  await waitFor(
    () => [...document.querySelectorAll(".settings-label")].some((node) => node.textContent === "Title"),
    3000,
    "metadata step",
  );
  if (tags !== undefined) {
    const input = document.querySelector('input[aria-label="Tags"]');
    input.value = tags;
    input.dispatchEvent(new dom.window.Event("input"));
  }
}

async function toCommit() {
  clickNode(buttonLabeled("Review import"));
  await waitFor(() => buttonLabeled("Import"), 3000, "commit step");
}

test("import wizard: the AI consent is off by default and off means no assist", async () => {
  resetAiDraft();
  await toMetadata();
  const toggle = document.querySelector('input[aria-label="Generate summary and tags with AI"]');
  assert.ok(toggle, "the metadata step asks for consent");
  assert.equal(toggle.checked, false, "consent is opt-in");

  await toCommit();
  clickNode(buttonLabeled("Import"));
  await waitFor(() => location.pathname === "/w/imported", 3000, "navigation to the new work");
  assert.deepEqual(writesAfterImport(), [], "an unchecked box sends nothing to a model");
  assert.equal(afterImport().some((c) => c.path.endsWith("/ai/suggest")), false);
  localStorage.clear();
});

test("import wizard: consenting runs the assist after the import and merges the typed tags", async () => {
  resetAiDraft();
  await toMetadata({ tags: "noir, hard boiled" });
  const toggle = document.querySelector('input[aria-label="Generate summary and tags with AI"]');
  toggle.checked = true;
  toggle.dispatchEvent(new dom.window.Event("change"));
  await toCommit();

  clickNode(buttonLabeled("Import"));
  await waitFor(() => calls.some((c) => c.path === "/api/works/imported/ai/suggest" && c.method === "POST"), 3000, "suggest POST");

  await waitFor(() => calls.some((c) => c.method === "PATCH" && c.path === "/api/works/imported"), 3000, "summary PATCH");
  await waitFor(() => calls.some((c) => c.method === "PUT" && c.path === "/api/works/imported/tags"), 3000, "tag PUT");
  await waitFor(() => location.pathname === "/w/imported", 3000, "navigation to the new work");

  const patch = calls.filter((c) => c.method === "PATCH" && c.path === "/api/works/imported").at(-1);
  assert.deepEqual(JSON.parse(patch.body), { summary: aiDraft.summary });
  const put = calls.filter((c) => c.method === "PUT" && c.path === "/api/works/imported/tags").at(-1);
  // The tags the reader typed stay first, split into canonical tokens; the
  // draft adds what is new, and the already-typed "noir" is not duplicated.
  assert.deepEqual(JSON.parse(put.body), { tags: ["noir", "hard", "boiled", "urban", "fantasy", "browser"] });
  assert.deepEqual(writesAfterImport().map((c) => `${c.method} ${c.path}`), [
    "PATCH /api/works/imported",
    "PUT /api/works/imported/tags",
  ]);
  assert.match(document.querySelector(".toast").textContent, /AI summary and tags added/);
  localStorage.clear();
});

test("import wizard: a failed assist warns without undoing the import", async () => {
  resetAiDraft();
  aiDraftFails = true;
  await toMetadata({ tags: "noir" });
  const toggle = document.querySelector('input[aria-label="Generate summary and tags with AI"]');
  toggle.checked = true;
  toggle.dispatchEvent(new dom.window.Event("change"));
  await toCommit();

  clickNode(buttonLabeled("Import"));
  await waitFor(() => document.querySelector(".toast.err"), 3000, "warning toast");
  assert.ok(afterImport().some((c) => c.path === "/api/works/imported/ai/suggest"), "the assist was attempted");
  assert.match(document.querySelector(".toast").textContent, /Imported — AI assist failed/);
  await waitFor(() => location.pathname === "/w/imported", 3000, "the import still navigates");
  assert.deepEqual(writesAfterImport(), [], "a failed draft writes nothing at all");
  localStorage.clear();
});

test("import wizard: appending to a work never offers the assist", async () => {
  resetAiDraft();
  await toMetadata({ search: "work=demo" });
  assert.equal(document.querySelector('input[aria-label="Generate summary and tags with AI"]'), null, "no consent in append mode");
  assert.ok(
    [...document.querySelectorAll("button")].some((node) => node.textContent.includes("Append to Demo Novel")),
    "the target really is the existing work",
  );

  await toCommit();
  clickNode(buttonLabeled("Import"));
  await waitFor(() => location.pathname === "/w/imported", 3000, "navigation");
  assert.deepEqual(writesAfterImport(), [], "an append is left exactly as it was");
  assert.equal(afterImport().some((c) => c.path.endsWith("/ai/suggest")), false);
  localStorage.clear();
});

// ---- Following an ongoing work (crawl provenance) -------------------------

test("the work page shows the follow status and runs the check on demand", async () => {
  sourceFields = {
    sourceUrl: "https://novel.example/book/1",
    sourceAdapter: "generic",
    lastFollowAt: new Date(Date.now() - 3_600_000).toISOString(),
    followError: "source announced 261 chapters, discovery found 10",
  };
  followOutcome = { ok: true, slug: "demo", added: 3, skipped: 1, failed: [], error: null, remaining: 0 };
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".follow-status"), 3000, "follow status");

  const row = () => document.querySelector(".follow-status");
  assert.match(row().textContent, /Last checked/, "when the cron last looked");
  assert.match(row().textContent, /source announced 261 chapters, discovery found 10/);
  assert.ok(row().querySelector(".inline-error"), "the refusal is in the warning style, not another metadata line");
  const button = buttonLabeled("Check for updates", row());
  assert.ok(button, "the page can run the check now instead of waiting for the timer");
  assert.equal(button.disabled, false, "the button is live while idle");

  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.match(css, /\.inline-error\s*\{[^}]*border:/, "the warning box is styled, not merely classed");
  assert.doesNotMatch(css, /\.follow-status[^{]*\{[^}]*pointer-events:\s*none/, "nothing in the row eats the tap");

  const before = calls.length;
  clickNode(button);
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/follow" && c.method === "POST"), 3000, "follow POST");
  assert.equal(calls.filter((c) => c.path === "/api/works/demo/follow").length, 1);
  assert.equal(calls.filter((c) => c.path === "/api/works/demo/follow").at(-1).body, undefined, "the check needs no body");
  // The detail reloads before the toast is what matters: a run that appended
  // chapters changed the TOC, the word count and this line itself.
  await waitFor(() => calls.slice(before).some((c) => c.path === "/api/works/demo" && c.method === "GET"), 3000, "detail reload");
  await waitFor(() => document.getElementById("toast-region").textContent.includes("3 new chapters"), 3000, "outcome toast");
  assert.ok(document.querySelector(".follow-status"), "the reader is still on the work page afterwards");

  // Nothing new is still an answer.
  followOutcome = { ok: true, slug: "demo", added: 0, skipped: 0, failed: [], error: null, remaining: 0 };
  sourceFields = { ...sourceFields, followError: null };
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".follow-status"), 3000, "follow status");
  assert.equal(document.querySelector(".follow-status .inline-error"), null, "no refusal, no warning box");
  clickNode(buttonLabeled("Check for updates", document.querySelector(".follow-status")));
  await waitFor(() => document.getElementById("toast-region").textContent.includes("No new chapters"), 3000, "empty toast");

  // A run that answered with a reason says so as an alert, not as a status.
  followOutcome = {
    ok: true, slug: "demo", added: 0, skipped: 0, failed: [], remaining: 0,
    error: "the host needs a session the Worker does not have",
  };
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".follow-status"), 3000, "follow status");
  clickNode(buttonLabeled("Check for updates", document.querySelector(".follow-status")));
  await waitFor(() => document.getElementById("toast-region").textContent.includes("needs a session"), 3000, "error toast");
  assert.equal(document.querySelector("#toast-region .toast").getAttribute("role"), "alert", "a failed check is announced as one");

  sourceFields = {};
  followOutcome = { ok: true, slug: "demo", added: 2, skipped: 0, failed: [], error: null, remaining: 0 };
  localStorage.clear();
});

test("a work with no source URL is never offered a check", async () => {
  sourceFields = {};
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const seen = calls.length;
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  assert.equal(document.querySelector(".follow-status"), null, "no provenance, no follow row");
  assert.ok(!buttonLabeled("Check for updates"), "and no button that could only answer 409");
  assert.ok(buttonLabeled("Summarize"), "the rest of the page is unchanged");
  assert.equal(calls.slice(seen).some((c) => c.path.endsWith("/follow")), false, "and nothing was requested");
  localStorage.clear();
});

test("the edit sheet persists the source URL with the other metadata", async () => {
  sourceFields = { sourceUrl: "https://novel.example/book/1", sourceAdapter: "generic" };
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  const patches = () =>
    calls.filter((c) => c.path === "/api/works/demo" && c.method === "PATCH").map((c) => JSON.parse(c.body));
  const lastPatch = () => patches().at(-1);
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  clickNode(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector('input[aria-label="Source URL"]'), 3000, "source URL field");
  const input = document.querySelector('input[aria-label="Source URL"]');
  assert.equal(input.value, "https://novel.example/book/1", "the stored URL is what the field shows");

  input.value = "https://novel.example/book/9";
  clickNode(buttonLabeled("Save", document.querySelector(".drawer-sheet")));
  await waitFor(() => lastPatch(), 3000, "metadata PATCH");
  assert.equal(lastPatch().sourceUrl, "https://novel.example/book/9", "it travels with the other fields");
  assert.equal(lastPatch().title, "Demo Novel", "and it is still one ordinary save");

  // Clearing it says so: `null`, not "" the server cannot tell from absent.
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");
  clickNode(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector('input[aria-label="Source URL"]'), 3000, "source URL field");
  document.querySelector('input[aria-label="Source URL"]').value = "";
  const seen = calls.length;
  clickNode(buttonLabeled("Save", document.querySelector(".drawer-sheet")));
  await waitFor(() => calls.some((c, index) => index >= seen && c.path === "/api/works/demo" && c.method === "PATCH"), 3000, "second PATCH");
  assert.equal(lastPatch().sourceUrl, null, "an empty field clears the source");

  sourceFields = {};
  localStorage.clear();
});

test("the edit sheet renames the slug and lands on the new URL", async () => {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  history.replaceState({}, "", "/w/demo");
  const app = document.querySelector("#app");
  await renderWork(app, "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  clickNode(document.querySelector('button[aria-label="Edit work"]'));
  await waitFor(() => document.querySelector('input[aria-label="Slug"]'), 3000, "slug field");
  document.querySelector('input[aria-label="Slug"]').value = "renamed-demo";
  clickNode(buttonLabeled("Save", document.querySelector(".drawer-sheet")));

  await waitFor(
    () => calls.some((c) => c.path === "/api/works/demo" && c.method === "PATCH"),
    3000,
    "rename PATCH",
  );
  const patch = calls.filter((c) => c.path === "/api/works/demo" && c.method === "PATCH").at(-1);
  assert.equal(JSON.parse(patch.body).slug, "renamed-demo", "the new slug travels with the save");
  await waitFor(() => location.pathname === "/w/renamed-demo", 3000, "new work URL");
  localStorage.clear();
});

// ---- Tag manager ----------------------------------------------------------

const MANAGER_TAGS = [
  { name: "noir", category: "general", count: 3, aliases: ["old-noir"] },
  { name: "Neo Noir", category: "general", count: 1 },
  { name: "urban", category: "mood", count: 2 },
  { name: "solo", category: "general", count: 0 },
];

function resetTaxonomyMocks() {
  taxonomyTags = [{ name: "fantasy", category: "general", count: 1 }];
  taxonomyCollections = [];
  mergeOutcome = { ok: true, name: "noir", sources: 2, moves: 4 };
}

/** The manager sheet, once its tag list has landed. */
const managerSheet = () =>
  [...document.querySelectorAll(".drawer-sheet")].find((node) => node.querySelector(".tag-merge-bar"));
/** The merge-target sheet the manager opens over it. */
const mergeSheet = () =>
  [...document.querySelectorAll(".drawer-sheet")].find((node) => node.querySelector('input[name="tag-merge-target"]'));

/** Render home, tap the Manage tags chip, and hand back the manager's parts. */
async function openTagManager() {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  history.replaceState({}, "", "/");
  resetTaxonomyMocks();
  taxonomyTags = MANAGER_TAGS.map((tag) => ({ ...tag }));
  await renderHome(document.querySelector("#app"), { prefs: loadPrefs() });
  await waitFor(() => document.querySelectorAll(".work-card").length === 1, 3000, "home grid");
  const chip = [...document.querySelectorAll(".chip")].find((node) => node.textContent === "Manage tags");
  assert.ok(chip, "the chip row opens the tag manager");
  clickNode(chip);
  await waitFor(managerSheet, 3000, "tag manager sheet");
  const picks = () => [...managerSheet().querySelectorAll(".tag-pick")];
  return {
    picks,
    // Same path a tap takes: the box changes, the change event re-arms the bar.
    check: (index, value) => {
      picks()[index].checked = value;
      picks()[index].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    },
    bar: () => managerSheet().querySelector(".tag-merge-bar"),
    run: () => managerSheet().querySelector(".tag-merge-run"),
    targets: () => [...mergeSheet().querySelectorAll('input[name="tag-merge-target"]')],
    newInput: () => mergeSheet().querySelector('input[aria-label="New tag name"]'),
    merges: (since) => calls.slice(since).filter((c) => c.method === "POST" && c.path === "/api/tags/merge"),
  };
}

test("tag manager: one live pick per tag, and Merge only arms on two", async () => {
  const { picks, check, bar, run } = await openTagManager();
  try {
    assert.deepEqual(
      picks().map((node) => node.getAttribute("aria-label")),
      MANAGER_TAGS.map((tag) => `Select tag ${tag.name}`),
      "every row carries a checkbox that names its tag",
    );
    assert.ok(picks().every((node) => !node.disabled && !node.hidden), "the picks are live without a mode to enter");
    assert.ok(buttonLabeled("Rename", managerSheet()), "rename is still there");
    assert.ok(managerSheet().querySelector('button[aria-label="Delete noir"]'), "and so is delete");
    assert.match(bar().textContent, /0 selected/);
    assert.equal(run().disabled, true, "nothing is merged yet");

    check(0, true);
    assert.match(bar().textContent, /1 selected/);
    assert.equal(run().disabled, true, "one tag is not yet a merge");

    check(1, true);
    assert.match(bar().textContent, /2 selected/);
    assert.equal(run().disabled, false, "two arm the action");

    check(1, false);
    assert.match(bar().textContent, /1 selected/);
    assert.equal(run().disabled, true, "and dropping back disarms it");

    const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
    assert.match(css, /\.tag-merge-bar\s*\{[^}]*border:/, "the bar is styled, not merely classed");
    assert.doesNotMatch(css, /\.tag-merge-choice[^{]*\{[^}]*pointer-events:\s*none/, "nothing in the target list eats the tap");
  } finally {
    resetTaxonomyMocks();
  }
});

test("tag manager: Merge posts the picked names into the chosen tag, then reloads", async () => {
  const { check, run, targets, newInput, merges } = await openTagManager();
  try {
    check(0, true);
    check(2, true);
    clickNode(run());
    await waitFor(mergeSheet, 3000, "merge sheet");
    assert.deepEqual(targets().map((node) => node.value), ["noir", "urban", ""], "one radio per picked tag, then New name");
    assert.equal(targets()[0].checked, true, "the first picked tag is the default survivor");
    assert.equal(targets()[1].checked, false);
    assert.match(mergeSheet().textContent, /#noir/, "the rows are labelled with the tag names");
    assert.match(mergeSheet().textContent, /3 works/, "and say what each target carries");
    assert.equal(newInput().disabled, true, "the new-name field waits for its radio");

    const mark = calls.length;
    const taxonomies = () => calls.slice(mark).filter((c) => c.path === "/api/taxonomy").length;
    clickNode(buttonLabeled("Merge tags", mergeSheet()));
    await waitFor(() => merges(mark).length === 1, 3000, "merge POST");
    assert.deepEqual(
      JSON.parse(merges(mark).at(-1).body),
      { from: ["noir", "urban"], to: "noir" },
      "the picked names in list order, into the chosen target",
    );
    await waitFor(() => taxonomies() >= 2, 3000, "the manager and the chip row both reload");
    assert.match(document.getElementById("toast-region").textContent, /Merged 2 tag\(s\) into #noir/);
    assert.deepEqual(writesSince(mark).map((c) => c.path), ["/api/tags/merge"], "exactly the one write");
    await waitFor(() => !mergeSheet(), 3000, "merge sheet closed");
    assert.ok(managerSheet(), "the manager itself stays open");
    await waitFor(() => /0 selected/.test(managerSheet().textContent), 3000, "the picks reset after the merge");
  } finally {
    resetTaxonomyMocks();
  }
});

test("tag manager: the New name radio takes a typed target, and a blank one is refused", async () => {
  const { check, run, targets, newInput, merges } = await openTagManager();
  try {
    check(0, true);
    check(1, true);
    clickNode(run());
    await waitFor(mergeSheet, 3000, "merge sheet");

    // Switching the radio is what gates the field, both ways.
    clickNode(targets()[1]);
    assert.equal(targets()[1].checked, true, "the second picked tag can be the survivor");
    assert.equal(targets()[0].checked, false, "and takes the pick away from the default");
    assert.equal(newInput().disabled, true, "a named target still needs no typing");
    clickNode(targets()[2]);
    assert.equal(targets()[2].checked, true, "New name takes the pick");
    assert.equal(newInput().disabled, false, "and enables its field");

    const mark = calls.length;
    clickNode(buttonLabeled("Merge tags", mergeSheet()));
    await waitFor(() => document.querySelector(".toast.err"), 3000, "refusal toast");
    assert.match(document.querySelector(".toast.err").textContent, /Enter a name/);
    assert.deepEqual(writesSince(mark), [], "an empty name never leaves the page");
    assert.equal(buttonLabeled("Merge tags", mergeSheet()).disabled, false, "the sheet stays open to try again");

    newInput().value = "  Chronicle  ";
    newInput().dispatchEvent(new dom.window.Event("input"));
    clickNode(buttonLabeled("Merge tags", mergeSheet()));
    await waitFor(() => merges(mark).length === 1, 3000, "merge POST");
    assert.deepEqual(
      JSON.parse(merges(mark).at(-1).body),
      { from: ["noir", "Neo Noir"], to: "Chronicle" },
      "trimmed, typed, with the pair travelling as `from`",
    );
    await waitFor(() => !mergeSheet(), 3000, "sheet closed");
  } finally {
    resetTaxonomyMocks();
  }
});

test("tag manager: cancelling the merge sheet writes nothing", async () => {
  const { check, run } = await openTagManager();
  try {
    check(1, true);
    check(3, true);
    clickNode(run());
    await waitFor(mergeSheet, 3000, "merge sheet");
    assert.match(mergeSheet().textContent, /#Neo Noir/, "the sheet names what is being merged");

    const mark = calls.length;
    clickNode(buttonLabeled("Cancel", mergeSheet()));
    await waitFor(() => !mergeSheet(), 3000, "sheet closed");
    assert.deepEqual(writesSince(mark), [], "a dismissed merge never reaches the library");
    assert.ok(managerSheet(), "and the manager is still open");
    assert.match(managerSheet().textContent, /2 selected/, "with the picks intact");
  } finally {
    resetTaxonomyMocks();
  }
});

test("tag manager: deleting a tag in use arms for a second tap", async () => {
  await openTagManager();
  try {
    const del = managerSheet().querySelector('button[aria-label="Delete noir"]');
    assert.ok(del, "each tag has a delete control");
    const mark = calls.length;

    clickNode(del);
    assert.equal(calls.length, mark, "the first tap only arms, it does not delete");
    const armed = managerSheet().querySelector('button[aria-label="Delete noir from 3 work(s)"]');
    assert.ok(armed, "the control says what the second tap will do");
    assert.equal(armed.title, "Tap again to delete everywhere");

    clickNode(armed);
    await waitFor(() => calls.slice(mark).some((c) => c.method === "DELETE"), 3000, "tag DELETE");
    const call = calls.slice(mark).find((c) => c.method === "DELETE");
    assert.match(call.path, /\/api\/tags\?name=noir&force=1/, "an in-use tag is deleted with force");
  } finally {
    resetTaxonomyMocks();
  }
});


test("tag manager: deleting a tag's works arms for a second tap, then sweeps", async () => {
  await openTagManager();
  try {
    const btn = managerSheet().querySelector('button[aria-label="Delete 3 work(s) with #noir"]');
    assert.ok(btn, "a tag in use offers to delete its works");
    const solo = [...managerSheet().querySelectorAll("button")].find((node) => (node.getAttribute("aria-label") ?? "").includes("#solo"));
    assert.equal(solo.disabled, true, "a tag on no works has nothing to sweep");

    const mark = calls.length;
    clickNode(btn);
    assert.equal(calls.length, mark, "the first tap only arms, it deletes nothing");
    assert.match(document.getElementById("toast-region").textContent, /tap again to delete them all/);
    assert.equal(btn.title, "Tap again to permanently delete these works");

    clickNode(btn);
    await waitFor(
      () => calls.slice(mark).some((c) => c.method === "DELETE" && c.path.startsWith("/api/tags/works")),
      3000,
      "works DELETE",
    );
    const call = calls.slice(mark).find((c) => c.method === "DELETE" && c.path.startsWith("/api/tags/works"));
    assert.match(call.path, /\/api\/tags\/works\?name=noir/, "the sweep names the tag");
    await waitFor(() => /Deleted 3 work\(s\) with #noir/.test(document.getElementById("toast-region").textContent), 3000, "deleted toast");
  } finally {
    resetTaxonomyMocks();
  }
});

test("tag manager: Add alias posts the typed name, and a chip removes its alias", async () => {
  await openTagManager();
  try {
    const chip = managerSheet().querySelector(".tag-alias-chip");
    assert.ok(chip && chip.textContent.includes("#old-noir"), "the alias is shown on its tag");

    const textButton = (label) => [...managerSheet().querySelectorAll("button")].find((node) => node.textContent === label);
    const mark = calls.length;
    clickNode(textButton("Add alias"));
    const aliasSheet = () =>
      [...document.querySelectorAll(".drawer-sheet")].find((node) => node.querySelector('input[aria-label="New alias name"]'));
    await waitFor(aliasSheet, 3000, "alias sheet");
    aliasSheet().querySelector('input[aria-label="New alias name"]').value = "  neo-noir ";
    clickNode(buttonLabeled("Save", aliasSheet()));
    await waitFor(
      () => calls.slice(mark).some((c) => c.method === "POST" && c.path === "/api/tags/aliases"),
      3000,
      "alias POST",
    );
    const post = calls.slice(mark).find((c) => c.method === "POST" && c.path === "/api/tags/aliases");
    assert.deepEqual(JSON.parse(post.body), { alias: "neo-noir", tag: "noir" }, "the trimmed, typed name and its tag");
    await waitFor(() => !aliasSheet(), 3000, "alias sheet closed");

    const mark2 = calls.length;
    const remove = managerSheet().querySelector('button[aria-label="Remove alias old-noir"]');
    assert.ok(remove, "the chip carries its own remove control");
    clickNode(remove);
    await waitFor(
      () => calls.slice(mark2).some((c) => c.method === "DELETE" && c.path.startsWith("/api/tags/aliases")),
      3000,
      "alias DELETE",
    );
    const del = calls.slice(mark2).find((c) => c.method === "DELETE" && c.path.startsWith("/api/tags/aliases"));
    assert.match(del.path, /alias=old-noir/);
  } finally {
    resetTaxonomyMocks();
  }
});


// ---- Paragraph illustrations ---------------------------------------------

test("reader: the illustrate sheet offers the cover's art options, East Asian by default", async () => {
  illustrationSlots = [];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/w/demo/001-start");
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs: loadPrefs(), savePrefs: () => {} });
  try {
    clickNode(document.querySelector('.reader-toolbar [aria-label="Illustrate a paragraph"]'));
    await waitFor(() => document.querySelector(".reader-body.is-illustrating"), 3000, "illustrate mode");
    const mark = calls.length;
    clickNode(document.querySelector('.chapter-content [data-p-idx="1"]'));
    await waitFor(() => document.querySelector('.drawer-sheet textarea[aria-label="Illustration prompt"]'), 3000, "illustrate sheet");

    const reviewSheet = [...document.querySelectorAll(".drawer-sheet")].at(-1);
    const option = (label) => reviewSheet.querySelector(`select[aria-label="${label}"]`);
    for (const label of ["Style", "Mood", "Era", "Characters' race", "People in frame"]) {
      assert.ok(option(label), `the sheet carries ${label}, as the AI cover does`);
    }
    assert.ok(reviewSheet.querySelector('input[aria-label="Scene"]'), "and the free-text scene");

    // The race defaults to East Asian; everything else starts at Any.
    const defaults = JSON.parse(
      calls.slice(mark).find((c) => /\/illustrations\/prepare$/.test(c.path)).body,
    );
    assert.equal(defaults.race, "东亚人", "race starts at East Asian");
    for (const key of ["style", "mood", "era", "people"]) assert.equal(defaults[key], "", key);

    // Changing an option rebuilds the prompt through prepare and rides the paint.
    const textarea = document.querySelector('textarea[aria-label="Illustration prompt"]');
    const style = option("Style");
    style.value = "电影感";
    style.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await waitFor(() => textarea.value.includes("style=电影感"), 3000, "the option rebuilds the prompt");
    const race = option("Characters' race");
    const era = option("Era");
    era.value = "古代";
    era.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await waitFor(() => textarea.value.includes("era=古代"), 3000, "every option rides the prompt");
    assert.equal(race.value, "东亚人", "an unrelated change keeps the default");

    const before = calls.length;
    clickNode(buttonLabeled("Paint", reviewSheet));
    await waitFor(() => calls.slice(before).some((c) => /\/illustrations$/.test(c.path) && c.method === "POST"), 3000, "paint POST");
    const paintCall = calls.slice(before).find((c) => /\/illustrations$/.test(c.path) && c.method === "POST");
    const sent = JSON.parse(paintCall.body);
    assert.equal(sent.race, "东亚人");
    assert.equal(sent.style, "电影感");
    assert.equal(sent.era, "古代");
    assert.equal(sent.prompt, textarea.value, "the reviewed prompt is sent verbatim");
  } finally {
    cleanup();
  }
});

test("reader: changing an option on a saved photo rebuilds the prompt from the paragraph", async () => {
  const now = new Date().toISOString();
  illustrationSlots = [{ paragraphIndex: 1, url: "/api/media/illustrations/demo/001-start/1-old.jpg", prompt: "stored prompt", createdAt: now, updatedAt: now }];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/w/demo/001-start");
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs: loadPrefs(), savePrefs: () => {} });
  try {
    clickNode(document.querySelector('.reader-toolbar [aria-label="Illustrate a paragraph"]'));
    await waitFor(() => document.querySelector(".reader-body.is-illustrating"), 3000, "illustrate mode");
    clickNode(document.querySelector('.chapter-content [data-p-idx="1"]'));
    await waitFor(() => document.querySelector('.drawer-sheet textarea[aria-label="Illustration prompt"]'), 3000, "illustrate sheet");

    const textarea = document.querySelector('textarea[aria-label="Illustration prompt"]');
    await waitFor(() => textarea.value.includes("stored prompt"), 3000, "the stored prompt fills the field");
    const prepare = () => calls.filter((c) => /\/illustrations\/prepare$/.test(c.path));
    assert.equal(JSON.parse(prepare().at(-1).body).prompt, "stored prompt", "the first look keeps the stored words");

    const sheet = [...document.querySelectorAll(".drawer-sheet")].at(-1);
    const style = sheet.querySelector('select[aria-label="Style"]');
    style.value = "水彩";
    style.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await waitFor(() => textarea.value.includes("style=水彩"), 3000, "the option rebuilds the prompt");
    const rebuilt = JSON.parse(prepare().at(-1).body);
    assert.equal(rebuilt.prompt, undefined, "a changed option is not overridden by the stored text");
    assert.equal(rebuilt.race, "东亚人", "and carries the default race");
    assert.equal(textarea.value.includes("stored prompt"), false, "the stale prompt is gone");
  } finally {
    cleanup();
  }
});

test("reader: Illustrate mode taps a paragraph, paints it, and renders the photo inline", async () => {
  illustrationSlots = [];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/w/demo/001-start");
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs: loadPrefs(), savePrefs: () => {} });
  try {
    const tool = document.querySelector('.reader-toolbar [aria-label="Illustrate a paragraph"]');
    assert.ok(tool, "the toolbar offers Illustrate");

    clickNode(tool);
    await waitFor(() => document.querySelector(".reader-body.is-illustrating"), 3000, "illustrate mode");
    assert.equal(tool.getAttribute("aria-pressed"), "true");
    assert.match(document.querySelector(".is-illustrating .split-banner").textContent, /Tap the paragraph/);

    // Block 1 is the first body paragraph (block 0 is the heading).
    const block = document.querySelector('.chapter-content [data-p-idx="1"]');
    const mark = calls.length;
    clickNode(block);
    await waitFor(() => document.querySelector('.drawer-sheet textarea[aria-label="Illustration prompt"]'), 3000, "illustrate sheet");
    assert.equal(document.querySelector(".reader-body.is-illustrating"), null, "picking a paragraph leaves the mode");

    const textarea = document.querySelector('textarea[aria-label="Illustration prompt"]');
    await waitFor(() => textarea.value.startsWith("PROMPT for paragraph 1"), 3000, "prepared prompt");
    assert.ok(calls.slice(mark).some((c) => /\/illustrations\/prepare$/.test(c.path) && c.method === "POST"));

    clickNode(buttonLabeled("Paint", document.querySelector(".drawer-sheet")));
    await waitFor(() => calls.some((c) => /\/illustrations$/.test(c.path) && c.method === "POST"), 3000, "paint POST");
    await waitFor(() => !document.querySelector(".drawer-sheet"), 3000, "sheet closed on success");

    // The figure hangs off the paragraph it belongs to, not at the end.
    const host = document.querySelector('.chapter-content [data-p-idx="1"]');
    const figure = host.nextElementSibling;
    assert.ok(figure && figure.classList.contains("para-illustration"), "the photo renders right after its paragraph");
    assert.equal(figure.getAttribute("data-for-p"), "1");
    const img = figure.querySelector("img");
    assert.match(img.src, /\/api\/media\/illustrations\/demo\/001-start\/1-abc\.jpg/);
    assert.equal(figure.textContent.trim(), "", "the figure carries no lettering");
  } finally {
    cleanup();
  }
});

test("reader: a saved photo opens with its prompt and offers Regenerate and Remove", async () => {
  const now = new Date().toISOString();
  illustrationSlots = [{ paragraphIndex: 1, url: "/api/media/illustrations/demo/001-start/1-old.jpg", prompt: "stored prompt", createdAt: now, updatedAt: now }];
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/w/demo/001-start");
  const app = document.querySelector("#app");
  const cleanup = await renderReader(app, { slug: "demo", chapter: "001-start", prefs: loadPrefs(), savePrefs: () => {} });
  try {
    const figure = document.querySelector('.chapter-content [data-p-idx="1"] + .para-illustration');
    assert.ok(figure, "the saved photo renders on load");
    assert.match(figure.querySelector("img").src, /1-old\.jpg/);
    assert.match(figure.querySelector("img").src, /\?v=/, "a version stamp keeps a repaint out of the cache");

    clickNode(figure.querySelector(".pi-frame"));
    await waitFor(() => document.querySelector(".illustration-lightbox.is-open"), 3000, "lightbox");
    clickNode(document.querySelector(".illustration-lightbox-close"));
    await waitFor(() => !document.querySelector(".illustration-lightbox"), 3000, "lightbox closed");

    const tool = document.querySelector('.reader-toolbar [aria-label="Illustrate a paragraph"]');
    clickNode(tool);
    await waitFor(() => document.querySelector(".reader-body.is-illustrating"), 3000, "illustrate mode");
    clickNode(document.querySelector('.chapter-content [data-p-idx="1"]'));
    await waitFor(() => document.querySelector('.drawer-sheet textarea[aria-label="Illustration prompt"]'), 3000, "illustrate sheet");

    const textarea = document.querySelector('textarea[aria-label="Illustration prompt"]');
    await waitFor(() => textarea.value.includes("stored prompt"), 3000, "the stored prompt fills the field");
    const sheet = document.querySelector(".drawer-sheet");
    assert.ok(buttonLabeled("Regenerate", sheet), "an existing photo offers Regenerate");
    const remove = buttonLabeled("Remove", sheet);
    assert.ok(remove, "and Remove");

    clickNode(remove);
    await waitFor(() => calls.some((c) => /\/illustrations\/1$/.test(c.path) && c.method === "DELETE"), 3000, "remove DELETE");
    await waitFor(() => !document.querySelector('.chapter-content .para-illustration'), 3000, "the figure is gone");
  } finally {
    cleanup();
  }
});

test("demo lets guests inspect creation and import without enabling submissions", async (t) => {
  document.documentElement.setAttribute("data-demo", "");
  t.after(() => document.documentElement.removeAttribute("data-demo"));
  document.body.innerHTML = '<div id="app"></div><div id="toast-region"></div>';
  const app = document.querySelector("#app");
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent === label);
  await renderHome(app, { prefs: loadPrefs() });
  app.querySelector('[aria-label="New work"]').click();
  assert.equal(button("Create").disabled, true);
  button("Cancel").click();
  await renderImport(app, { prefs: loadPrefs() });
  assert.equal(app.querySelector('input[type="file"]').disabled, true);
  assert.equal(button("Fetch").disabled, true);
  assert.equal(button("Crawl chapters").disabled, true);
  assert.ok(app.querySelector("textarea"));
});
