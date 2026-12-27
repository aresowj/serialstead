/**
 * The app shell's navigation race (`render()` in src/ui/app.js).
 *
 * Every view used to paint into the same `#app` node, and only the *cleanup
 * assignment* was guarded by the render token. So a chapter that was still
 * loading when the user navigated away would run its whole body late: repaint
 * the reader over the live view, register window scroll/resize/pagehide and
 * document selectionchange/keydown/visibilitychange listeners, hang a selection
 * bar off `document.body`, rename the tab and reset the scroll — and its
 * teardown would be discarded, leaving those listeners behind forever. From the
 * home page, Arrow/h/l turned the abandoned chapter and `m` wrote a bookmark.
 *
 * The shell now gives each render its own container, tears a stale render down
 * the moment it resolves — telling it that it is stale, so the reader releases
 * its listeners without overwriting the saved progress with a position the user
 * never reached — and gates the title and the scroll restoration on the token.
 *
 * This boots the real app.js, because that is where the fix lives: calling a
 * view directly (as ui.test.js does) cannot exercise the shell. Globals are
 * installed before the dynamic import — app.js reads `window`/`document` at
 * module scope — and app.js binds `#app` once, so all three scenarios share this
 * one document and drive real navigations instead of resetting the DOM.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

// The boot route is the reader: the initial render is the one that gets abandoned.
const dom = new JSDOM(
  `<!doctype html><html><head><title>Serialstead</title></head><body><div id="app"></div><div id="toast-region"></div></body></html>`,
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
/** Recorded so a stale render's scroll restoration is observable. jsdom's real
 *  `scrollTo`/`scrollBy` are not implemented and only log. */
const scrolls = [];
dom.window.scrollTo = (options) => scrolls.push(options?.top ?? null);
dom.window.scrollBy = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

// ---- Fixtures: the shapes ui.test.js uses for WORK and CHAPTER -------------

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
    updatedAt: new Date().toISOString(),
  },
};

const CHAPTERS = [
  { id: 70, slug: "001-start", title: "Start", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 20, updatedAt: WORK.progress.updatedAt },
  { id: 71, slug: "002-next", title: "Next", volumeNum: 1, volumeLabel: null, chapterNumber: 2, wordCount: 20, updatedAt: WORK.progress.updatedAt },
];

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
  bookmarks: [],
};

const NEXT_CHAPTER = {
  ...CHAPTER,
  chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 },
  prev: { slug: "001-start", title: "Start" },
  next: null,
};

// ---- Fetch harness --------------------------------------------------------

const calls = [];
/** `"defer"` parks every `001-start` request on a gate the test controls;
 *  `"ready"` answers it at once, like a chapter already in the cache. */
let chapterMode = "defer";
/** @type {{answered: boolean, answer(): void, reject(err?: Error): void}[]} */
const chapterGates = [];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(input, init = {}) {
  const raw = typeof input === "string" ? input : input.url;
  const url = new URL(raw, "https://library.test");
  const path = url.pathname + url.search;
  const method = init.method ?? "GET";
  calls.push({ path, method });

  if (url.pathname === "/api/taxonomy") return Promise.resolve(json({ tags: [{ name: "fantasy", count: 1 }], collections: [] }));

  if (url.pathname === "/api/works" && method === "GET") {
    // The favorites shelf and the continue strip answer empty, so every grid
    // cell on screen belongs to the real page request.
    if (url.searchParams.get("favorite") || url.searchParams.get("sort") === "progress") {
      return Promise.resolve(json({ items: [], nextCursor: null }));
    }
    return Promise.resolve(json({ items: [WORK], nextCursor: null }));
  }

  if (url.pathname === "/api/works/demo" && method === "GET") {
    return Promise.resolve(
      json({
        work: WORK,
        tags: ["fantasy"],
        tagDetails: [{ name: "fantasy", fromCli: true, fromWeb: false }],
        collections: [],
        chapters: CHAPTERS,
        progress: WORK.progress,
        bookmarkCount: 0,
      }),
    );
  }

  if (url.pathname === "/api/works/demo/chapters/001-start") {
    if (chapterMode === "ready") return Promise.resolve(json(CHAPTER));
    let settle;
    let fail;
    const gate = new Promise((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const entry = {
      answered: false,
      answer() {
        entry.answered = true;
        settle(json(CHAPTER));
      },
      reject(err = new TypeError("offline")) {
        entry.answered = true;
        // A rejected `fetch` (no HTTP response) is how api.js sees the network
        // being down, which is what a chapter read on a train hits.
        fail(err);
      },
    };
    chapterGates.push(entry);
    return gate;
  }

  // The reader prefetches the next chapter into the offline cache. Its request
  // is also the signal that a parked render finally ran to the end.
  if (url.pathname === "/api/works/demo/chapters/002-next") return Promise.resolve(json(NEXT_CHAPTER));
  if (url.pathname === "/api/works/demo/bookmarks") return Promise.resolve(json({ items: [] }));
  if (url.pathname === "/api/works/demo/favorite" && method === "PUT") {
    return Promise.resolve(json({ ok: true, slug: "demo", favorite: JSON.parse(init.body).favorite }));
  }
  if (url.pathname.startsWith("/api/progress/") && method === "PUT") {
    return Promise.resolve(json({ ok: true, updatedAt: new Date().toISOString() }));
  }
  if (url.pathname === "/api/bookmarks" && method === "POST") {
    return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${path}` } }, 404));
  }
  return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${path}` } }, 404));
}

globalThis.fetch = mockFetch;

// Imported last: everything it touches at module scope must exist by now.
const { navigate } = await import("../../src/ui/app.js");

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
      setTimeout(tick, 15);
    };
    tick();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inApp = (sel) => document.querySelectorAll(`#app ${sel}`).length;
const gridTitles = () => [...document.querySelectorAll("#app .library-grid .work-cell .w-title")].map((n) => n.textContent);
const selectionBars = () => document.querySelectorAll("body > .selection-bar").length;
const progressPuts = () => calls.filter((c) => c.method === "PUT" && c.path.startsWith("/api/progress/")).length;
const press = (key) =>
  document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

/** Each wait carries its own deadline; this only bounds a hung test. */
const T = { timeout: 10_000 };

test(
  "a chapter that arrives after the user went home leaves the live view, the listeners and the title alone",
  T,
  async () => {
    // The boot render is the reader, parked on its chapter request.
    await waitFor(() => chapterGates.length === 1, 3000, "the boot render is waiting on the chapter");
    assert.equal(location.pathname, "/w/demo/001-start");
    // app.js calls flushQueue() at boot: with an empty queue it must not fetch.
    assert.equal(localStorage.getItem("library.offlineQueue.v1"), null, "boot queued nothing");
    assert.ok(!calls.some((c) => c.method !== "GET"), "the boot flush issued no write");

    navigate("/");
    await waitFor(() => gridTitles().length === 1, 3000, "home view rendered");

    chapterGates[0].answer();
    // The reader's next-chapter prefetch is the last thing its body fires, so
    // seeing it means the late render ran the whole way through.
    await waitFor(() => calls.some((c) => c.path === "/api/works/demo/chapters/002-next"), 3000, "the late reader finished");
    await sleep(80);

    // (a) the home view still owns #app; the late reader painted into a node
    // that the shell had already detached.
    assert.equal(inApp(".reader-body"), 0, "the late reader did not repaint the reader over home");
    assert.equal(inApp(".reader-topbar"), 0, "and left no topbar behind");
    assert.deepEqual(gridTitles(), ["Demo Novel"], "home is still on screen");
    // (b) its body-level overlay was torn down instead of discarded.
    assert.equal(selectionBars(), 0, "the stale render's selection bar is not left on document.body");
    // (c) its global keydown listener is gone.
    for (const key of ["ArrowRight", "ArrowLeft", "h", "l", "j", "k", "t", "b", "m"]) press(key);
    await sleep(60);
    assert.equal(location.pathname, "/", "the abandoned reader's shortcuts no longer navigate or write");
    assert.ok(!calls.some((c) => c.method === "POST" && c.path === "/api/bookmarks"), "no bookmark was created from home");
    // (d) the tab still says what is on screen.
    assert.equal(document.title, "Serialstead", "the stale render did not rename the tab");
    // (e) releasing a render the user never saw must release its listeners
    // *without* flushing progress. A chapter that resolved after the user left
    // holds the opening position (`paragraphIndex: 0, scrollRatio: 0`); writing
    // that over the work's saved progress would move "Continue reading" to the
    // top of a chapter nobody read. Test 3 is the mirror image: leaving a fully
    // loaded reader still flushes.
    assert.equal(progressPuts(), 0, "the stale teardown wrote no reading progress");
  },
);

test(
  "a chapter that fails after the user went home leaves the home view and the scroll position alone",
  T,
  async () => {
    chapterMode = "defer";
    navigate("/w/demo/001-start");
    await waitFor(() => chapterGates.length === 2, 3000, "the second render is waiting on the chapter");
    navigate("/");
    await waitFor(() => gridTitles().length === 1, 3000, "home re-rendered");
    const scrollsBefore = scrolls.length;

    chapterGates[1].reject();
    await sleep(80);

    const appText = document.querySelector("#app").textContent;
    assert.doesNotMatch(appText, /Could not load chapter/, "the late failure's empty state stayed off the live view");
    assert.doesNotMatch(appText, /Something went wrong/, "and no shell error state replaced it");
    assert.deepEqual(gridTitles(), ["Demo Novel"], "home survived the late failure");
    assert.equal(document.title, "Serialstead", "the failed render left the title alone");
    assert.equal(scrolls.length, scrollsBefore, "a stale render does not scroll the live page");
  },
);

test(
  "a reader that wins the race still paints, still titles, and still tears itself down on the way out",
  T,
  async () => {
    chapterMode = "ready";
    navigate("/w/demo/001-start");
    await waitFor(() => inApp(".reader-body") === 1, 3000, "reader rendered");

    // One container per render: `#app` holds the shell's wrapper and the view
    // owns everything inside it.
    assert.equal(document.querySelectorAll("#app > *").length, 1, "the render paints into its own container");
    assert.equal(inApp("> div > .reader-body"), 1, "the view lives inside that container, not in #app itself");
    assert.equal(selectionBars(), 1, "the live reader owns a selection bar on document.body");
    assert.equal(document.title, "Start · Demo Novel", "the reader that is on screen does set the title");

    const putsBefore = progressPuts();
    navigate("/");
    await waitFor(() => gridTitles().length === 1, 3000, "home rendered");
    await sleep(80);

    assert.equal(inApp(".reader-body"), 0, "the reader left the page");
    assert.equal(selectionBars(), 0, "navigating away removes the selection bar");
    // The live teardown is called with no arguments, so it keeps the progress
    // flush that the stale one is barred from making.
    assert.ok(progressPuts() >= putsBefore + 1, "and the teardown still flushes reading progress");
    for (const key of ["ArrowRight", "l", "m"]) press(key);
    await sleep(60);
    assert.equal(location.pathname, "/", "the reader's shortcuts are gone with the view");
    assert.equal(document.title, "Serialstead", "home's title applied");
  },
);
