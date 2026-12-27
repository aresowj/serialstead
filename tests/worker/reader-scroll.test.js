/**
 * Scrolling the reader must not do per-frame work beyond updating the bar.
 *
 * The throttled scroll frame used to scan the chapter for `[data-p-idx]` and
 * measure every block to resolve the paragraph index, read `scrollHeight` again
 * from the local write path, and rewrite localStorage on almost every frame.
 *
 * Asserted here in jsdom against the real `renderReader`:
 *  (a) a scroll burst spanning many animation frames produces one debounced
 *      local snapshot, not one write per frame;
 *  (b) the debounced progress PUT still carries the paragraph index matching the
 *      final scroll position;
 *  (c) pagehide, visibilitychange-hidden and view teardown flush the pending
 *      snapshot (and progress) so the last position is never lost;
 *  (d) the toolbar still hides scrolling down and reveals scrolling up / at the
 *      chapter bottom.
 *
 * Same harness shape as `reader-search-jump.test.js`: jsdom has no layout, so
 * `window.innerHeight`, `window.scrollY`, `documentElement.scrollHeight` and the
 * blocks' `getBoundingClientRect()` are stubbed. `scrollHeight` and block rect
 * calls are counted to prove the per-frame layout work is gone.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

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

dom.window.matchMedia = () => ({
  matches: false,
  media: "",
  addEventListener() {},
  removeEventListener() {},
});

/** Every `window.scrollTo` the reader issues, in order, with its arguments. */
const scrolls = [];
dom.window.scrollTo = (options) => scrolls.push(options ?? {});
dom.window.scrollBy = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

// ---- Layout stubs ---------------------------------------------------------

const INNER_HEIGHT = 800;
const DOC_SCROLL_HEIGHT = 4000;
const MAX_SCROLL = DOC_SCROLL_HEIGHT - INNER_HEIGHT; // 3200

let scrollY = 0;
Object.defineProperty(dom.window, "scrollY", { configurable: true, get: () => scrollY });
Object.defineProperty(dom.window, "innerHeight", { configurable: true, get: () => INNER_HEIGHT });

let scrollHeightReads = 0;
Object.defineProperty(dom.window.document.documentElement, "scrollHeight", {
  configurable: true,
  get: () => {
    scrollHeightReads++;
    return DOC_SCROLL_HEIGHT;
  },
});

// Six blocks (0..5) in fixed 300px slots; their viewport rect moves with scrollY.
// The token-list index calculation in reader.js uses anchorY = min(innerHeight *
// 0.28, 200) = 200.
const BLOCK_SLOT = 300;
const ANCHOR_Y = Math.min(INNER_HEIGHT * 0.28, 200);
const RECT = (top, height) => ({
  top,
  bottom: top + height,
  left: 0,
  right: 0,
  width: 0,
  height,
  x: 0,
  y: top,
  toJSON() {},
});
const blockRectCalls = [];
dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
  const idxAttr = this.getAttribute?.("data-p-idx");
  if (idxAttr == null || !this.closest?.(".chapter-content")) return RECT(0, 0);
  const idx = Number(idxAttr);
  const top = idx * BLOCK_SLOT - scrollY;
  const bottom = top + BLOCK_SLOT;
  blockRectCalls.push({ idx, top, bottom });
  return RECT(top, BLOCK_SLOT);
};

/** The paragraph index `topVisibleBlockIndex()` must resolve at a scrollY. */
function expectedVisibleIndex(y) {
  for (let idx = 0; idx <= 5; idx++) {
    const top = idx * BLOCK_SLOT - y;
    const bottom = top + BLOCK_SLOT;
    if (bottom < ANCHOR_Y) continue;
    return idx;
  }
  // Mirrors the loop's initial `best = nodes[0]`.
  return 0;
}

// Spy on localStorage snapshots for the chapter's progress key. Wrapping the
// Storage prototype catches the reader's global `localStorage` calls.
const PROGRESS_KEY = "library.read.demo.001-start";
const localWrites = [];
const realSetItem = dom.window.Storage.prototype.setItem;
dom.window.Storage.prototype.setItem = function (key, value) {
  if (key === PROGRESS_KEY) localWrites.push({ value, at: Date.now() });
  return realSetItem.call(this, key, value);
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
  ],
};

const NEXT_CHAPTER = {
  ...CHAPTER,
  chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 },
  prev: { slug: "001-start", title: "Start" },
  next: null,
};

/** Progress PUTs seen by the fetch mock (both `api.progress` and pagehide). */
const progressPuts = [];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(input, init = {}) {
  const raw = typeof input === "string" ? input : input.url;
  const path = new URL(raw, "https://library.test").pathname;
  const method = init.method ?? "GET";
  if (path === "/api/works/demo" && method === "GET") {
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
        bookmarkCount: 1,
      }),
    );
  }
  if (path === "/api/works/demo/chapters/001-start" && method === "GET") return Promise.resolve(json(CHAPTER));
  if (path === "/api/works/demo/chapters/002-next" && method === "GET") return Promise.resolve(json(NEXT_CHAPTER));
  if (path === `/api/progress/${WORK.id}` && method === "PUT") {
    progressPuts.push({ body: init.body, keepalive: init.keepalive === true });
    return Promise.resolve(json({ ok: true, updatedAt: NOW }));
  }
  if (path.endsWith("/bookmarks")) return Promise.resolve(json({ items: [], nextCursor: null }));
  return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${method} ${path}` } }, 404));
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
      setTimeout(tick, 15);
    };
    tick();
  });
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function openReader() {
  scrollY = 0;
  scrolls.length = 0;
  progressPuts.length = 0;
  localWrites.length = 0;
  scrollHeightReads = 0;
  blockRectCalls.length = 0;
  dom.window.history.replaceState({}, "", "/w/demo/001-start");
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.removeItem(PROGRESS_KEY);
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "001-start",
    prefs: loadPrefs(),
    savePrefs: () => {},
  });
  await waitFor(
    () => document.querySelectorAll(".chapter-content [data-p-idx]").length >= 6,
    3000,
    "blocks rendered",
  );
  return cleanup;
}

// ---- Tests ----------------------------------------------------------------

test("scroll frames do one layout read, defer paragraph lookup, and coalesce local snapshots", async () => {
  const cleanup = await openReader();
  try {
    // Let the initial restore frame and its rAF settle before counting.
    await tick(30);

    // One scroll frame: exactly one scrollHeight read, no block measurement,
    // and no snapshot write yet (the local writer is debounced).
    const readsBefore = scrollHeightReads;
    blockRectCalls.length = 0;
    scrollY = 300;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(scrollHeightReads - readsBefore, 1, "the scroll frame reads scrollHeight once");
    assert.equal(blockRectCalls.length, 0, "the scroll frame does not resolve the paragraph index");
    assert.equal(localWrites.length, 0, "the scroll frame does not serialize localStorage");

    // A burst across many animation frames still writes one debounced snapshot.
    localWrites.length = 0;
    progressPuts.length = 0;
    blockRectCalls.length = 0;
    const readsStart = scrollHeightReads;
    const FRAMES = 12;
    for (let i = 1; i <= FRAMES; i++) {
      scrollY = 100 + i * 90; // ends at 1180
      dom.window.dispatchEvent(new dom.window.Event("scroll"));
      await tick(12);
    }
    assert.equal(scrollHeightReads - readsStart, FRAMES, "one scrollHeight read per scroll frame");
    assert.equal(blockRectCalls.length, 0, "paragraph measurement stays out of the scroll frames");
    assert.equal(localWrites.length, 0, "no per-frame local snapshot during the burst");

    // The debounce windows (900ms progress, 1000ms local) are still open.
    await tick(150);
    assert.equal(localWrites.length, 0, "still waiting for the local debounce");
    assert.equal(progressPuts.length, 0, "still waiting for the progress debounce");
    assert.equal(blockRectCalls.length, 0, "no paragraph measurement until a consumer runs");

    await waitFor(
      () => progressPuts.length >= 1 && localWrites.length >= 1,
      2500,
      "debounced progress PUT and local snapshot",
    );

    const expectedIndex = expectedVisibleIndex(scrollY); // 4
    const expectedRatio = scrollY / MAX_SCROLL; // 0.36875
    assert.equal(expectedIndex, 4);
    assert.equal(progressPuts.length, 1, "one debounced progress PUT for the burst");
    assert.deepEqual(JSON.parse(progressPuts[0].body), {
      chapterId: 70,
      paragraphIndex: expectedIndex,
      scrollRatio: Number(expectedRatio.toFixed(4)),
    });
    assert.equal(progressPuts[0].keepalive, false, "debounced progress uses the normal PUT path");

    assert.equal(localWrites.length, 1, "one debounced local snapshot for the burst, not one per frame");
    const snapshot = JSON.parse(localWrites[0].value);
    assert.equal(snapshot.paragraphIndex, expectedIndex, "snapshot measures the final top block");
    assert.equal(snapshot.scrollRatio, expectedRatio, "snapshot reuses the scroll frame's ratio");
    assert.equal(typeof snapshot.at, "number");
  } finally {
    cleanup();
  }
});

test("pagehide flushes the pending local snapshot and keepalive progress with the current position", async () => {
  const cleanup = await openReader();
  try {
    await tick(30);
    localWrites.length = 0;
    progressPuts.length = 0;
    blockRectCalls.length = 0;

    scrollY = 600;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(localWrites.length, 0, "the snapshot is still debounced before pagehide");
    assert.equal(progressPuts.length, 0, "and the progress PUT has not fired yet");

    dom.window.dispatchEvent(new dom.window.Event("pagehide"));

    const expectedIndex = expectedVisibleIndex(600); // 2
    assert.equal(expectedIndex, 2);
    assert.equal(localWrites.length, 1, "pagehide flushes the pending snapshot");
    const snapshot = JSON.parse(localWrites[0].value);
    assert.equal(snapshot.paragraphIndex, expectedIndex);
    assert.equal(snapshot.scrollRatio, 600 / MAX_SCROLL);

    assert.equal(progressPuts.length, 1, "pagehide sends one keepalive progress PUT");
    assert.equal(progressPuts[0].keepalive, true);
    assert.deepEqual(JSON.parse(progressPuts[0].body), {
      chapterId: 70,
      paragraphIndex: expectedIndex,
      scrollRatio: Number((600 / MAX_SCROLL).toFixed(4)),
    });
  } finally {
    cleanup();
  }
});

test("visibilitychange hidden flushes the pending local snapshot", async () => {
  const cleanup = await openReader();
  const desc = Object.getOwnPropertyDescriptor(dom.window.document, "visibilityState");
  try {
    await tick(30);
    localWrites.length = 0;
    scrollY = 600;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(localWrites.length, 0, "the snapshot is still debounced before the tab hides");

    Object.defineProperty(dom.window.document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));

    assert.equal(localWrites.length, 1, "hiding the tab flushes the pending snapshot");
    const snapshot = JSON.parse(localWrites[0].value);
    assert.equal(snapshot.paragraphIndex, expectedVisibleIndex(600));
    assert.equal(snapshot.scrollRatio, 600 / MAX_SCROLL);
  } finally {
    if (desc) Object.defineProperty(dom.window.document, "visibilityState", desc);
    else delete dom.window.document.visibilityState;
    cleanup();
  }
});

test("view cleanup flushes the last snapshot and progress, and cancels pending timers", async () => {
  const cleanup = await openReader();
  await tick(30);
  localWrites.length = 0;
  progressPuts.length = 0;
  scrollY = 1200;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  await tick(20);
  assert.equal(localWrites.length, 0, "snapshot is pending when the view is torn down");

  cleanup();

  const expectedIndex = expectedVisibleIndex(1200); // 4
  assert.equal(expectedIndex, 4);
  assert.equal(localWrites.length, 1, "teardown flushes the pending snapshot");
  const snapshot = JSON.parse(localWrites[0].value);
  assert.equal(snapshot.paragraphIndex, expectedIndex);
  assert.equal(snapshot.scrollRatio, 1200 / MAX_SCROLL);

  await waitFor(() => progressPuts.length >= 1, 500, "teardown progress PUT");
  assert.equal(progressPuts.length, 1);
  assert.deepEqual(JSON.parse(progressPuts[0].body), {
    chapterId: 70,
    paragraphIndex: expectedIndex,
    scrollRatio: Number((1200 / MAX_SCROLL).toFixed(4)),
  });

  // Neither debounce may fire into the next view.
  await tick(1100);
  assert.equal(localWrites.length, 1, "no late local snapshot after teardown");
  assert.equal(progressPuts.length, 1, "no late progress PUT after teardown");
});

test("toolbar still hides scrolling down and reveals scrolling up and near the chapter bottom", async () => {
  const cleanup = await openReader();
  try {
    // The reader suppresses toolbar hiding for the first 1.2s after restore.
    await tick(1300);
    const toolbar = document.querySelector(".reader-toolbar");
    assert.ok(toolbar, "toolbar rendered");
    assert.equal(toolbar.classList.contains("is-hidden"), false, "starts visible");

    scrollY = 500;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(toolbar.classList.contains("is-hidden"), true, "hides when scrolling down past 160px");

    scrollY = 450;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(toolbar.classList.contains("is-hidden"), false, "reveals when scrolling up");

    scrollY = 800;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(toolbar.classList.contains("is-hidden"), true, "hides again on a downward step");

    scrollY = 3180; // ratio 0.99375 > 0.985
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick(20);
    assert.equal(toolbar.classList.contains("is-hidden"), false, "reveals near the chapter bottom");
  } finally {
    cleanup();
  }
});
