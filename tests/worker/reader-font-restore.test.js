/**
 * A saved-position restore must survive the CJK webfont layout shift.
 *
 * The reader restores a scroll *ratio* (`?r=` or the server/local progress, see
 * the restore ladder in src/ui/views/reader.js) in the first animation frame
 * after the chapter renders. For a CJK work `ensureFonts` (src/ui/lib/fonts.js)
 * has only just asked for the webface at that point: when the face swaps in it
 * re-wraps the text, so `scrollHeight` changes and the ratio that was correct a
 * moment ago now measures against a layout nobody is looking at. The chapter
 * opens a screen away from "where you left off".
 *
 * So the ratio is remembered and re-applied once, after `document.fonts.ready`
 * resolves — unless the reader touched the page meanwhile (wheel, touchstart or
 * keydown; never `scroll`, because the restore itself scrolls) or the view was
 * torn down first, in which case the replay is dropped. A `?bm=` bookmark jump or
 * a `?q=` search hit targets a *block* and owns the position, so it is never
 * replayed by ratio, and an environment with no `document.fonts` simply keeps the
 * single restore.
 *
 * jsdom harness, same shape as tests/worker/reader-search-jump.test.js and the
 * reader tests in ui.test.js (neither is modified here): the fixture WORK/CHAPTER,
 * globals installed before the dynamic imports, `location` driven with
 * `history.replaceState`. `document.fonts` is stubbed with a promise the test
 * resolves by hand, and `documentElement.scrollHeight` is a knob so a reflow can
 * be simulated and the replayed `top` observed.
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

// jsdom lays the document out as a zero-height box, so `scrollToRatio` would bail
// on `scrollHeight - innerHeight <= 0` and no restore would be observable at all.
// Give the document a height it can scroll in — and keep it mutable, because the
// whole question is what happens when the face swap *changes* it.
const INITIAL_SCROLL_HEIGHT = 4000;
const SWAPPED_SCROLL_HEIGHT = 6000; // the taller layout once the webface is used
let docScrollHeight = INITIAL_SCROLL_HEIGHT;
Object.defineProperty(dom.window.document.documentElement, "scrollHeight", {
  configurable: true,
  get: () => docScrollHeight,
});
/** The `top` the reader must scroll to for `ratio` in the *current* layout. */
const ratioTop = (r) => Math.round((docScrollHeight - dom.window.innerHeight) * r);

/**
 * Stubs the font-loading API with a `ready` the test resolves by hand, so the
 * replay can be observed at a chosen moment (or never, for the teardown cases).
 */
function armFonts() {
  let resolve;
  const ready = new Promise((r) => {
    resolve = r;
  });
  setFonts({ ready });
  return { settle: () => resolve() };
}

function setFonts(value) {
  Object.defineProperty(dom.window.document, "fonts", { configurable: true, writable: true, value });
}

/** jsdom itself has no `document.fonts`: used as-is by the no-API test. */
function removeFonts() {
  delete dom.window.document.fonts;
}

const gesture = (type) => dom.window.dispatchEvent(new dom.window.Event(type, { bubbles: true }));

/** Lets the `fonts.ready` continuation (and any frame it chained) run. */
const aTick = () => new Promise((resolve) => setTimeout(resolve, 0));
const moreTicks = () => Promise.all([aTick(), aTick(), aTick()]);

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
      setTimeout(tick, 15);
    };
    tick();
  });
}

/**
 * Opens the reader at `/w/demo/001-start<queryString>` and waits for the first
 * restore to have run. `document.fonts` is left exactly as the caller set it, so
 * a test arms the stub *before* calling this.
 */
async function openReader(queryString) {
  scrolls.length = 0;
  docScrollHeight = INITIAL_SCROLL_HEIGHT;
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

/** Waits for the ratio restore the ladder schedules in an animation frame. */
async function waitForRestore() {
  await waitFor(() => scrolls.length >= 1, 3000, "the ratio restore ran");
  return scrolls.slice();
}

// ---- (a) the replay -------------------------------------------------------

test("a saved-progress ratio restore is re-applied once the webfonts have settled", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("");
  const before = await waitForRestore();

  assert.deepEqual(before, [{ top: ratioTop(0.25), behavior: "auto" }], "the chapter opened at the saved ratio");

  // The webface swaps in and re-wraps the text. The reader is now a screen off
  // where the saved ratio points, and that is exactly what the replay fixes.
  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  const afterSwap = ratioTop(0.25);
  fonts.settle();
  await aTick();

  assert.equal(scrolls.length, 2, "the restore is replayed exactly once");
  assert.equal(scrolls[1].behavior, "auto", "as an instant jump, like the original");
  assert.equal(scrolls[1].top, afterSwap, "measured against the layout the reader is looking at");
  assert.notEqual(scrolls[1].top, before[0].top, "which is a different place than the pre-swap top");

  await moreTicks();
  assert.equal(scrolls.length, 2, "and never a third time");
  cleanup();
});

test("?r=<ratio> gets the same replay", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("?r=0.4");
  const before = await waitForRestore();

  assert.deepEqual(before, [{ top: ratioTop(0.4), behavior: "auto" }], "the explicit ratio is applied in the first frame");

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  fonts.settle();
  await aTick();

  assert.equal(scrolls.length, 2, "the explicit ratio is replayed too");
  assert.equal(scrolls[1].top, ratioTop(0.4));
  cleanup();
});

test("an already-loaded face replays the same top and changes nothing", async () => {
  // `fonts.ready` resolves at once when there was nothing to wait for, so the
  // replay degenerates into re-applying the ratio in the same layout.
  setFonts({ ready: Promise.resolve() });
  const cleanup = await openReader("");
  const before = await waitForRestore();

  await moreTicks();

  assert.equal(scrolls.length, 2, "one extra scroll, no more");
  assert.equal(scrolls[1].top, before[0].top, "and it lands exactly where the restore already put the reader");
  cleanup();
});

// ---- (b) interaction cancels it ------------------------------------------

test("a wheel gesture before the fonts land cancels the replay", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("");
  const before = await waitForRestore();

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  gesture("wheel");
  fonts.settle();
  await moreTicks();

  assert.deepEqual(scrolls, before, "the reader keeps the position they scrolled to themselves");
  cleanup();
});

test("touchstart and keydown cancel it too, and the scroll event never does", async () => {
  for (const type of ["touchstart", "keydown"]) {
    const fonts = armFonts();
    const cleanup = await openReader("");
    const before = await waitForRestore();

    docScrollHeight = SWAPPED_SCROLL_HEIGHT;
    gesture(type);
    fonts.settle();
    await moreTicks();

    assert.deepEqual(scrolls, before, `the ${type} counts as the reader taking over`);

    // The restore's own scroll must not be mistaken for a gesture: a `scroll`
    // event arrives after it, while the replay is still owed.
    cleanup();
  }

  const fonts = armFonts();
  const cleanup = await openReader("");
  const before = await waitForRestore();

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  fonts.settle();
  await aTick();

  assert.equal(scrolls.length, before.length + 1, "scrolling is not an interaction — the replay still runs");
  cleanup();
});

// ---- (c) teardown cancels it ---------------------------------------------

test("leaving the reader before the fonts land cancels the replay", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("");
  const before = await waitForRestore();

  cleanup();

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  fonts.settle();
  await moreTicks();

  assert.deepEqual(scrolls, before, "no late scroll of the page the reader navigated to");
});

test("a stale teardown cancels it as well", async () => {
  // What the shell does with a render the user left before it finished.
  const fonts = armFonts();
  const cleanup = await openReader("");
  const before = await waitForRestore();

  document.querySelector("#app").remove();
  cleanup({ stale: true });

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  fonts.settle();
  await moreTicks();

  assert.deepEqual(scrolls, before, "the abandoned render releases the watch and scrolls nothing");
});

test("a gesture after teardown leaves nothing listening", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("");
  await waitForRestore();

  cleanup();

  // No replay to cancel, and the handler the view armed is gone: dispatching must
  // be inert rather than throwing on a torn-down render.
  assert.doesNotThrow(() => gesture("wheel"));
  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  fonts.settle();
  await moreTicks();
  assert.equal(scrolls.length, 1, "still only the original restore");
});

// ---- (d) block jumps own the position ------------------------------------

test("a ?bm= bookmark jump is never replayed by ratio", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("?bm=1");

  // The ladder still applies the saved ratio first, then the bookmark jump lands
  // on its block once the layout settles; only the jump may have the last word.
  await waitFor(() => scrolls.some((s) => s.behavior === "smooth"), 3000, "the bookmark jump landed");
  const before = scrolls.slice();
  assert.ok(before.length >= 2, "both the ratio restore and the bookmark jump ran");

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  fonts.settle();
  await moreTicks();

  assert.deepEqual(scrolls, before, "no ratio scroll is added after the bookmark jump");
  assert.equal(scrolls.at(-1).behavior, "smooth", "the reader ends on the bookmarked block");
  cleanup();
});

test("a ?q= search hit is never replayed by ratio", async () => {
  const fonts = armFonts();
  const cleanup = await openReader("?q=distinctive");

  await waitFor(() => scrolls.length >= 1, 3000, "the hit jump ran");
  assert.deepEqual(scrolls, [{ top: 0, behavior: "smooth" }], "the hit owns the position, not the saved ratio");

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  fonts.settle();
  await moreTicks();

  assert.equal(scrolls.length, 1, "and nothing is replayed onto it");
  cleanup();
});

// ---- (e) no font-loading API ---------------------------------------------

test("an environment without document.fonts keeps the single restore", async () => {
  removeFonts();
  const cleanup = await openReader("");
  const before = await waitForRestore();

  docScrollHeight = SWAPPED_SCROLL_HEIGHT;
  await moreTicks();

  assert.deepEqual(scrolls, before, "nothing to wait for, so nothing is replayed and nothing throws");
  cleanup();
});
