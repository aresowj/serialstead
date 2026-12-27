/**
 * A search hit must land on the passage that matched, not on the chapter top.
 *
 * `renderSearch` links each hit to `/w/<work>/<chapter>?q=<query>` (see
 * src/ui/views/search.js), but the reader's restore ladder only knew `?bm=`,
 * `?r=` and the saved progress — so clicking a result dropped the reader at
 * whatever position they had left off, with no hint of which sentence matched.
 *
 * The ladder is now `?bm=` > `?r=` > `?q=` > saved progress: the first block
 * whose plain text contains the term is jumped to (same `scrollToBlock` a
 * bookmark jump uses, so the block flashes), and every occurrence of the term
 * in the chapter is wrapped in `<mark class="search-hit">` for a moment before
 * the marks come off again — on the timer, or on teardown if the reader is left
 * first. Substring semantics match the backend: FTS5 trigram search is a
 * substring test, so `indexOf` over the block text finds what it found.
 *
 * jsdom harness, same shape as the reader tests in ui.test.js (which is not
 * modified here): the fixture WORK/CHAPTER, globals installed before the
 * dynamic imports, `location` driven with `history.replaceState`.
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
  { url: "https://library.test/w/demo/001-start", pretendToBeVisual: true },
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

/** Every `window.scrollTo` the reader issues, in order, with its arguments. */
const scrolls = [];
dom.window.scrollTo = (options) => scrolls.push(options ?? {});
dom.window.scrollBy = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

// jsdom lays the document out as a zero-height box, so `scrollToRatio` would
// bail on `scrollHeight - innerHeight <= 0` and the saved-progress branch would
// look harmless even when it runs. Give the document a height it can scroll in:
// progress 0.25 then has an observable `top`, distinct from a block jump.
const DOC_SCROLL_HEIGHT = 4000;
Object.defineProperty(dom.window.document.documentElement, "scrollHeight", {
  configurable: true,
  get: () => DOC_SCROLL_HEIGHT,
});
const ratioTop = (r) => Math.round((DOC_SCROLL_HEIGHT - dom.window.innerHeight) * r);

/**
 * The reader registers the transient-highlight unwrap through `setTimeout`, and
 * the tests must neither wait 4s nor guess at the id. `setTimeout`/`clearTimeout`
 * are therefore wrapped: every 4s timer the reader arms is recorded here, and a
 * test can fire it (`entry.fn()`) or check it was cancelled (`entry.cleared`).
 */
const SEARCH_HIT_HIGHLIGHT_MS = 4000; // SEARCH_HIT_HIGHLIGHT_MS in src/ui/views/reader.js
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
/** @type {{id: any, fn: Function, cleared: boolean}[]} */
let hitTimers = [];
globalThis.setTimeout = (fn, delay, ...args) => {
  const id = realSetTimeout(fn, delay, ...args);
  if (delay === SEARCH_HIT_HIGHLIGHT_MS) hitTimers.push({ id, fn, cleared: false });
  return id;
};
globalThis.clearTimeout = (id) => {
  for (const entry of hitTimers) if (entry.id === id) entry.cleared = true;
  return realClearTimeout(id);
};

// ---- Fixtures: the shapes ui.test.js uses ---------------------------------

const NOW = new Date().toISOString();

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
  lang: null,
  origin: "web",
  sourceUrl: null,
  sourceAdapter: null,
  lastFollowAt: null,
  followError: null,
  progress: {
    workId: 7,
    chapterId: 70,
    chapterSlug: "001-start",
    chapterTitle: "Start",
    paragraphIndex: 0,
    scrollRatio: 0.25,
    updatedAt: NOW,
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
    createdAt: NOW,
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
      char_offset: 6,
      scroll_ratio: 0.2,
      quote_exact: "paragraph with",
      quote_prefix: "First ",
      quote_suffix: " a distinctive phrase.",
      label: null,
      note: null,
      color: "amber",
      created_at: NOW,
      updated_at: NOW,
    },
    {
      id: 2,
      work_id: 7,
      chapter_id: 70,
      version_id: 700,
      kind: "place",
      paragraph_index: 3,
      char_offset: 0,
      scroll_ratio: 0.55,
      quote_exact: "A quote block.",
      quote_prefix: null,
      quote_suffix: null,
      label: "Position 4",
      note: null,
      color: "amber",
      created_at: NOW,
      updated_at: NOW,
    },
  ],
};

const NEXT_CHAPTER = {
  ...CHAPTER,
  chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 },
  prev: { slug: "001-start", title: "Start" },
  next: null,
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(input, init = {}) {
  const raw = typeof input === "string" ? input : input.url;
  const path = new URL(raw, "https://library.test").pathname;
  if (path === "/api/works/demo" && (init.method ?? "GET") === "GET") {
    return Promise.resolve(
      json({
        work: WORK,
        tags: ["fantasy"],
        tagDetails: [{ name: "fantasy", fromCli: true, fromWeb: false }],
        collections: [],
        chapters: [
          { id: 70, slug: "001-start", title: "Start", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 20, updatedAt: NOW },
          { id: 71, slug: "002-next", title: "Next", volumeNum: 1, volumeLabel: null, chapterNumber: 2, wordCount: 20, updatedAt: NOW },
        ],
        progress: WORK.progress,
        bookmarkCount: 2,
      }),
    );
  }
  if (path === "/api/works/demo/chapters/001-start") return Promise.resolve(json(CHAPTER));
  if (path === "/api/works/demo/chapters/002-next") return Promise.resolve(json(NEXT_CHAPTER));
  if (path.startsWith("/api/progress/")) return Promise.resolve(json({ ok: true, updatedAt: NOW }));
  if (path.endsWith("/bookmarks")) return Promise.resolve(json({ items: [], nextCursor: null }));
  return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${path}` } }, 404));
}

globalThis.fetch = mockFetch;

// Imported last: the view modules read `window`/`document` at module scope.
const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderReader } = await import("../../src/ui/views/reader.js");

// ---- Helpers --------------------------------------------------------------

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
      realSetTimeout(tick, 15);
    };
    tick();
  });
}

const searchMarks = () => [...document.querySelectorAll(".chapter-content mark.search-hit")];
const block = (idx) => document.querySelector(`.chapter-content [data-p-idx="${idx}"]`);
const blockTexts = () => [...document.querySelectorAll(".chapter-content [data-p-idx]")].map((n) => n.textContent);

/** Opens the reader at `/w/demo/001-start<queryString>` and waits for the body. */
async function openReader(queryString) {
  scrolls.length = 0;
  hitTimers = [];
  dom.window.history.replaceState({}, "", `/w/demo/001-start${queryString}`);
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.removeItem("library.read.demo.001-start");
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "001-start",
    prefs: loadPrefs(),
    savePrefs: () => {},
  });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, 3000, "blocks rendered");
  return cleanup;
}

test("a ?q= hit jumps to the block that matched and leaves the saved progress alone", async () => {
  const cleanup = await openReader("?q=distinctive");

  assert.equal(hitTimers.length, 1, "the transient highlight armed exactly one unwrap timer");
  await waitFor(() => searchMarks().length === 1, 3000, "the hit is marked");
  await waitFor(() => scrolls.length >= 1, 3000, "the jump ran");

  const hit = searchMarks()[0];
  assert.equal(hit.textContent, "distinctive", "the mark holds exactly the matched text");
  assert.ok(block(1).contains(hit), "and it sits inside the block that matched");
  assert.equal(block(1).textContent, "First paragraph with a distinctive phrase.", "wrapping keeps the block text");
  assert.ok(document.querySelector('mark.hl[data-bookmark-id="1"]'), "the bookmark's own highlight is still rendered");

  // The one jump is the block jump (`scrollToBlock`, smooth). Progress 0.25
  // would have added a `ratioTop(0.25)` scroll with behavior "auto", so a second
  // entry here — or an "auto" one — means the saved-position branch ran too.
  assert.deepEqual(scrolls, [{ top: 0, behavior: "smooth" }], "the reader jumped to the block, not to the saved ratio");
  assert.ok(block(1).classList.contains("anchor-flash"), "the matched block flashes like a bookmark jump");

  cleanup();
});

test("the match is case-insensitive, and the mark keeps the chapter's own casing", async () => {
  const cleanup = await openReader("?q=DISTINCTIVE");

  await waitFor(() => searchMarks().length === 1, 3000, "the hit is marked");
  assert.equal(searchMarks()[0].textContent, "distinctive", "the source text is what gets wrapped");
  await waitFor(() => scrolls.length >= 1, 3000, "the jump ran");
  assert.deepEqual(scrolls, [{ top: 0, behavior: "smooth" }]);
  assert.ok(block(1).classList.contains("anchor-flash"));

  cleanup();
});

test("every occurrence is marked, the first block is the one jumped to", async () => {
  const cleanup = await openReader("?q=paragraph");

  await waitFor(() => searchMarks().length === 2, 3000, "both occurrences marked");
  await waitFor(() => scrolls.length >= 1, 3000, "the jump ran");

  assert.deepEqual(
    searchMarks().map((m) => m.closest("[data-p-idx]").dataset.pIdx),
    ["1", "2"],
    "blocks 1 and 2 both hold the term",
  );
  assert.ok(
    searchMarks().some((m) => m.closest("mark.hl")),
    "the occurrence that sits inside a bookmark highlight is wrapped inside it, not beside it",
  );
  assert.equal(document.querySelector(".chapter-content .anchor-flash").dataset.pIdx, "1", "and the jump lands on the first");

  cleanup();
});

test("leaving the reader unwraps the hits at once and cancels the timer", async () => {
  const cleanup = await openReader("?q=paragraph");
  await waitFor(() => searchMarks().length === 2, 3000, "hits marked");
  const before = blockTexts();

  cleanup();

  assert.equal(searchMarks().length, 0, "no search marks survive the teardown");
  assert.deepEqual(blockTexts(), before, "and unwrapping left the chapter text identical");
  const highlight = document.querySelector('mark.hl[data-bookmark-id="1"]');
  assert.ok(highlight, "the bookmark highlight is untouched");
  assert.equal(highlight.textContent, "paragraph with");
  assert.equal(hitTimers[0].cleared, true, "the pending 4s unwrap was cancelled, not left to fire");

  // Cancelling must also make the abandoned timer harmless if it ever ran.
  hitTimers[0].fn();
  assert.equal(searchMarks().length, 0, "a late timer fires do nothing");
});

test("the hits come off by themselves when the highlight window closes", async () => {
  const cleanup = await openReader("?q=paragraph");
  await waitFor(() => searchMarks().length === 2, 3000, "hits marked");
  const before = blockTexts();

  // The 4s timer, fired by the test instead of by the clock.
  hitTimers[0].fn();

  assert.equal(searchMarks().length, 0, "the marks are gone once the window closes");
  assert.deepEqual(blockTexts(), before, "and the text is back to exactly what it was");
  assert.equal(hitTimers[0].cleared, true, "the timer deregisters itself");

  // Teardown after an already-finished highlight must not double-unwrap.
  cleanup();
  assert.deepEqual(blockTexts(), before, "cleaning up a reader whose marks already came off is a no-op");
});

test("a stale teardown releases the timer without touching the detached chapter", async () => {
  const cleanup = await openReader("?q=paragraph");
  await waitFor(() => searchMarks().length === 2, 3000, "hits marked");
  const content = document.querySelector(".chapter-content");

  // What the shell does with a render the user left before it finished: its
  // container is off the document, then it is torn down with `{ stale: true }`.
  document.querySelector("#app").remove();
  cleanup({ stale: true });

  assert.equal(hitTimers[0].cleared, true, "no highlight timer is left to fire into a view nobody sees");
  assert.equal(content.querySelectorAll("mark.search-hit").length, 2, "and the detached tree is left alone, not rewritten");
});

test("?bm= wins over ?q=: the bookmark jump runs and the term is never marked", async () => {
  const cleanup = await openReader("?bm=2&q=distinctive");

  await waitFor(() => document.querySelector(".chapter-content .anchor-flash"), 3000, "the bookmark jump landed");
  assert.equal(searchMarks().length, 0, "no search hits marked");
  assert.equal(hitTimers.length, 0, "and no highlight timer armed");
  assert.equal(document.querySelector(".chapter-content .anchor-flash").dataset.pIdx, "3", "the bookmark's block flashed");
  assert.equal(scrolls.at(-1).behavior, "smooth", "and the reader ended on the bookmark jump");

  cleanup();
});

test("?q= still jumps when ?bm= points at nothing in this chapter", async () => {
  // A bookmark id that is not in this chapter places no reader, so it does not
  // own the restore either: the hit gets its jump.
  const cleanup = await openReader("?bm=999&q=distinctive");

  await waitFor(() => searchMarks().length === 1, 3000, "the hit is marked");
  await waitFor(() => document.querySelector(".chapter-content .anchor-flash"), 3000, "the jump ran");
  assert.equal(document.querySelector(".chapter-content .anchor-flash").dataset.pIdx, "1");
  assert.ok(block(1).contains(searchMarks()[0]));

  cleanup();
});

test("the hit marks carry the highlight styling, not the search-card box", () => {
  // `.search-hit` is also the class on the search view's result cards, which are
  // `display: block` boxes with a border, a surface background and a bottom
  // margin. Inline in a sentence that would break the line, so the rule has to
  // be element-scoped to the mark and reset those.
  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  const rule = css.match(/mark\.search-hit\s*\{([^}]*)\}/);
  assert.ok(rule, "a mark-scoped rule for the reader's hits");
  assert.match(rule[1], /display:\s*inline/, "the hit stays inside the sentence");
  assert.match(rule[1], /border:\s*0/, "with none of the card's border");
  assert.match(rule[1], /margin:\s*0/, "and none of its margin");
  // The amber the bookmark highlights use, from the theme tokens.
  assert.match(rule[1], /background:\s*var\(--mark\)/, "amber from the theme tokens");
  assert.match(rule[1], /color:\s*var\(--mark-ink\)/);
  assert.match(rule[1], /border-radius:\s*2px/);
});

test("?q= with no match falls back to the saved position and marks nothing", async () => {
  const cleanup = await openReader("?q=nomatchphrase");

  await waitFor(() => scrolls.length >= 1, 3000, "the progress restore ran");
  assert.equal(searchMarks().length, 0, "nothing marked");
  assert.equal(hitTimers.length, 0, "no highlight timer armed");
  assert.deepEqual(scrolls, [{ top: ratioTop(0.25), behavior: "auto" }], "the chapter opened where the reader left off");
  assert.ok(document.querySelector(".chapter-content").textContent.includes("First paragraph"), "the chapter still rendered");

  cleanup();
});
