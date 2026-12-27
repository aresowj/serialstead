/**
 * The toolbar Highlight button must honor the highlight color the user picked.
 *
 * The selection bar's four color dots set `chosenColor` (amber/rose/sky/green)
 * and its own Highlight button posts that value. The toolbar's Highlight button
 * took the same live selection but reset `chosenColor = "amber"` on the way in,
 * so picking rose and then tapping the toolbar silently produced an amber
 * highlight: the fix deletes that one line, leaving the module default
 * (`let chosenColor = "amber"` at the top of the render) to cover the no-pick
 * case.
 *
 * Asserted here in jsdom against the real `renderReader`:
 *  (a) click the rose dot, then the toolbar Highlight → `POST /api/bookmarks`
 *      with `color: "rose"`, `kind: "highlight"`, and the anchor built from the
 *      real selection; the painted `<mark>` is rose too;
 *  (b) toolbar Highlight with no dot clicked → still `color: "amber"`, so the
 *      default survives the fix;
 *  (c) the selection bar's own Highlight posts the same rose, i.e. both entry
 *      points agree (the fix is the toolbar joining the bar, not the bar
 *      resetting like the toolbar used to).
 *
 * jsdom ships a working `Selection` (addRange / rangeCount / isCollapsed /
 * getRangeAt / toString / anchorNode), so the selection is driven with the real
 * DOM API rather than a stub; no other test in this directory mocks one.
 *
 * Same harness shape as the reader tests at the top of `ui.test.js` (which is
 * not modified here) and as `reader-undo.test.js`: globals installed before the
 * dynamic imports, the WORK/CHAPTER fixture shapes, `location` driven with
 * `history.replaceState`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const ORIGIN = "https://library.test";
/** The paragraph under test: `<p data-p-idx="2">Second paragraph.</p>`. */
const BLOCK_IDX = 2;
const PHRASE = "Second paragraph";
/** Offset of PHRASE inside the block's text node ("Second paragraph."). */
const PHRASE_START = 0;

const dom = new JSDOM(
  `<!doctype html><html><head><title>Library</title></head><body><div id="app"></div><div id="toast-region"></div></body></html>`,
  { url: `${ORIGIN}/w/demo/001-start`, pretendToBeVisual: true },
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
dom.window.scrollBy = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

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

/**
 * Anchored in paragraph 1 so the paragraph this test selects (index 2) still
 * holds a single unsplit text node — a pre-existing `<mark>` would fragment it.
 */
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
      char_offset: 0,
      scroll_ratio: 0.2,
      quote_exact: "distinctive",
      quote_prefix: "First paragraph with a ",
      quote_suffix: " phrase.",
      label: null,
      note: null,
      color: "amber",
      created_at: NOW,
      updated_at: NOW,
    },
  ],
};

// ---- Fake API -------------------------------------------------------------

const calls = [];
const server = {
  nextId: 99,
};

function resetServer() {
  calls.length = 0;
  server.nextId = 99;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(input, init = {}) {
  const raw = typeof input === "string" ? input : input.url;
  const url = new URL(raw, ORIGIN);
  const path = `${url.pathname}${url.search}`;
  const method = init.method ?? "GET";
  calls.push({ path, method, body: init.body });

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
        bookmarkCount: CHAPTER.bookmarks.length,
      }),
    );
  }
  if (path === "/api/works/demo/chapters/001-start") {
    return Promise.resolve(json(CHAPTER));
  }
  // The reader prefetches the next chapter into the offline cache.
  if (path === "/api/works/demo/chapters/002-next") {
    return Promise.resolve(
      json({
        ...CHAPTER,
        chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 },
        prev: { slug: "001-start", title: "Start" },
        next: null,
        bookmarks: [],
      }),
    );
  }
  if (path.startsWith("/api/progress/")) return Promise.resolve(json({ ok: true, updatedAt: NOW }));
  if (path === "/api/bookmarks" && method === "POST") {
    // Answers like the Worker: camelCase in, snake_case row out, fresh id.
    const b = JSON.parse(init.body);
    return Promise.resolve(
      json(
        {
          id: server.nextId++,
          work_id: b.workId,
          chapter_id: b.chapterId,
          version_id: b.versionId,
          kind: b.kind,
          paragraph_index: b.paragraphIndex,
          char_offset: b.charOffset,
          scroll_ratio: b.scrollRatio,
          quote_exact: b.quoteExact,
          quote_prefix: b.quotePrefix,
          quote_suffix: b.quoteSuffix,
          label: b.label,
          note: b.note,
          color: b.color,
          created_at: NOW,
          updated_at: NOW,
        },
        201,
      ),
    );
  }
  if (url.pathname === "/api/works/demo/bookmarks" || url.pathname === "/api/bookmarks") {
    return Promise.resolve(json({ items: [], nextCursor: null }));
  }
  return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${method} ${path}` } }, 404));
}

globalThis.fetch = mockFetch;

// Imported last: the view modules read `window`/`document` at module scope.
const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderReader } = await import("../../src/ui/views/reader.js");

// ---- Helpers --------------------------------------------------------------

function waitFor(predicate, label = "condition", timeout = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (err) {
        return reject(err);
      }
      if (value) return resolve(value);
      if (Date.now() - start > timeout) return reject(new Error(`timeout waiting for UI: ${label}`));
      setTimeout(tick, 15);
    };
    tick();
  });
}

const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

const selectionBars = () => [...document.querySelectorAll("body > .selection-bar")];
const hlToolBtn = () => document.querySelector('.reader-toolbar [aria-label="Highlight selected text"]');
const colorDot = (color) => document.querySelector(`body > .selection-bar .color-dot[data-color="${color}"]`);
const barHighlightBtn = () =>
  [...document.querySelectorAll("body > .selection-bar button")].find((b) => b.textContent === "Highlight");
const posts = () => calls.filter((c) => c.method === "POST" && c.path === "/api/bookmarks");
const postedColor = () => JSON.parse(posts()[0].body).color;
const paintedMark = () => document.querySelector(`.chapter-content [data-p-idx="${BLOCK_IDX}"] mark.hl`);
const toastNode = () => document.querySelector("#toast-region .toast");

/** Opens the reader on the demo chapter and waits for the body to render. */
async function openReader() {
  resetServer();
  dom.window.history.replaceState({}, "", "/w/demo/001-start");
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.removeItem("library.read.demo.001-start");
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "001-start",
    prefs: loadPrefs(),
    savePrefs: () => {},
  });
  await waitFor(() => document.querySelectorAll("[data-p-idx]").length >= 6, "blocks rendered");
  assert.equal(selectionBars().length, 1, "the live reader owns exactly one selection bar");
  return cleanup;
}

/**
 * Selects PHRASE in the chapter's paragraph 2 with jsdom's real Selection API,
 * the way `selectionchange` would: a non-collapsed range whose container text
 * nodes are inside `.chapter-content`, so `selectionToAnchor` builds a genuine
 * anchor from it.
 */
function selectPhrase() {
  const block = document.querySelector(`.chapter-content [data-p-idx="${BLOCK_IDX}"]`);
  // A committed highlight wraps the phrase in <mark>, splitting the text node, so
  // the phrase's node is found by content rather than by position.
  const textNode = [...block.querySelectorAll("*"), block]
    .flatMap((n) => [...n.childNodes])
    .find((n) => n.nodeType === 3 && n.textContent.includes(PHRASE));
  assert.ok(textNode, "the paragraph has a text node holding the phrase to select from");
  const at = textNode.textContent.indexOf(PHRASE);
  const range = document.createRange();
  range.setStart(textNode, at);
  range.setEnd(textNode, at + PHRASE.length);
  const sel = dom.window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  assert.equal(sel.isCollapsed, false, "the range is a real selection in jsdom");
  assert.equal(sel.toString(), PHRASE);
  return sel;
}

// ---- (a) the pick survives the toolbar button -----------------------------

test("toolbar Highlight posts the color picked on the selection bar", async () => {
  const cleanup = await openReader();
  selectPhrase();

  click(colorDot("rose"));
  assert.equal(colorDot("rose").getAttribute("aria-pressed"), "true", "the rose dot reads as selected");
  assert.equal(colorDot("amber").getAttribute("aria-pressed"), "false", "and the default dot released");

  click(hlToolBtn());
  await waitFor(() => posts().length === 1, "highlight POST");
  assert.equal(posts().length, 1, "one click, one create");

  const body = JSON.parse(posts()[0].body);
  assert.equal(body.color, "rose", "the toolbar Highlight posts the picked color, not amber");
  assert.equal(body.kind, "highlight", "and it is still a plain highlight, not a note");
  // The anchor still comes from the live selection, so only the color changed.
  assert.equal(body.paragraphIndex, BLOCK_IDX, "anchored to the paragraph the selection is in");
  assert.equal(body.charOffset, PHRASE_START, "at the selection's start offset");
  assert.equal(body.quoteExact, PHRASE, "quoting the selected text");
  assert.equal(body.note, null, "no note on the toolbar path");
  assert.equal(body.workId, 7);
  assert.equal(body.chapterId, 70);
  assert.equal(body.versionId, 700);

  await waitFor(() => paintedMark(), "highlight painted");
  assert.equal(paintedMark().textContent, PHRASE, "wrapped in the selected passage");
  assert.equal(paintedMark().dataset.color, "rose", "painted in the picked color too");
  assert.match(toastNode().textContent, /Highlight saved/);

  cleanup();
});

// ---- (b) the default is still amber --------------------------------------

test("toolbar Highlight with no color pick still posts amber", async () => {
  const cleanup = await openReader();
  selectPhrase();

  // No dot clicked: the amber dot starts pressed, so the default is unchanged.
  assert.equal(colorDot("amber").getAttribute("aria-pressed"), "true", "amber is the preselected dot");

  click(hlToolBtn());
  await waitFor(() => posts().length === 1, "highlight POST");
  assert.equal(postedColor(), "amber", "dropping the reset keeps the module default");

  await waitFor(() => paintedMark(), "highlight painted");
  assert.equal(paintedMark().dataset.color, "amber", "painted amber as well");
  assert.equal(JSON.parse(posts()[0].body).kind, "highlight");

  cleanup();
});

// ---- (c) both Highlight buttons agree ------------------------------------

test("the selection bar's Highlight posts the same picked color", async () => {
  const cleanup = await openReader();
  selectPhrase();

  // Drives the bar through its own path: the debounced selectionchange handler
  // is what normally opens it and stashes `pendingSelection`.
  document.dispatchEvent(new dom.window.Event("selectionchange"));
  await waitFor(() => selectionBars()[0].classList.contains("is-open"), "selection bar opened");

  click(colorDot("rose"));
  click(barHighlightBtn());
  await waitFor(() => posts().length === 1, "highlight POST");

  assert.equal(postedColor(), "rose", "the bar always honored the pick...");
  // The bar's commit ran hideSelectionBar(), which dropped the ranges; the
  // toolbar path reads the live selection, so a second one has to exist.
  selectPhrase();
  click(hlToolBtn());
  await waitFor(() => posts().length === 2, "toolbar highlight POST");
  assert.equal(JSON.parse(posts()[1].body).color, "rose", "...and the toolbar now matches it");
  assert.equal(JSON.parse(posts()[1].body).kind, "highlight", "still a plain highlight");

  cleanup();
});
