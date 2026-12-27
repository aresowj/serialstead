/**
 * Undo for a bookmark deleted from the reader's own bookmarks drawer.
 *
 * The drawer's trash button was a one-way door: `api.deleteBookmark()` → splice
 * → `rerenderChapterContent()` → `refreshDrawerBookmarks()` → toast, with the
 * chapter's highlight gone and no way back except re-selecting the passage. The
 * global feed (`src/ui/views/bookmarks.js` `toastDeleted`) already solved this
 * by recreating from the row it still held; the reader now does the same, and
 * because its rows are the live `bookmarks` array rather than a server page, the
 * restore has to put the row back *and* repaint the highlight marks.
 *
 * Asserted here in jsdom against the real `renderReader`:
 *  (a) delete → `DELETE /api/bookmarks/1`, the row leaves the drawer, its
 *      highlight leaves the paragraph, and the toast carries an Undo action that
 *      stays up for the full undo window (6s, not the 3.2s default);
 *  (b) Undo → `POST /api/bookmarks` with the deleted row's own fields mapped
 *      snake_case → camelCase, and the row is back in the drawer once, with its
 *      `<mark class="hl">` back in the paragraph it anchored to;
 *  (c) a failed restore → error toast, the bookmark stays deleted, nothing is
 *      spliced back a second time and no second POST is attempted.
 *
 * Same harness shape as the reader tests at the top of `ui.test.js` (which is
 * not modified here) and as `reader-search-jump.test.js`: globals installed
 * before the dynamic imports, the WORK/CHAPTER fixture shapes, `location`
 * driven with `history.replaceState`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const APP_CSS = readFileSync(new URL("../../src/ui/app.css", import.meta.url), "utf8");
const ORIGIN = "https://library.test";
/** `duration` of the delete toast in src/ui/views/reader.js `renderBookmarkList`. */
const UNDO_TOAST_MS = 6000;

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

/**
 * The undo window is only usable if the toast actually stays up for it, so the
 * 6s timer the reader arms is captured rather than waited out: a test can assert
 * one was armed (`undoTimers.length`) without sleeping.
 */
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
/** @type {{id: any, fn: Function, cleared: boolean}[]} */
let undoTimers = [];
globalThis.setTimeout = (fn, delay, ...args) => {
  const id = realSetTimeout(fn, delay, ...args);
  if (delay === UNDO_TOAST_MS) undoTimers.push({ id, fn, cleared: false });
  return id;
};
globalThis.clearTimeout = (id) => {
  for (const entry of undoTimers) if (entry.id === id) entry.cleared = true;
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

/**
 * The row under test, in the shape `GET /api/works/:slug/chapters/:slug`
 * answers: snake_case, anchored to version 700 (the chapter's active version) at
 * paragraph 1, quoting "distinctive". `color: "rose"` rather than the fixture's
 * "amber" so the recreate payload and the repainted `<mark>` cannot pass by
 * accident against a server that defaults both to amber.
 */
function bookmarkRow(over = {}) {
  return {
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
    label: "keep an eye on this",
    note: "recurring image",
    color: "rose",
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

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
  bookmarks: [bookmarkRow()],
};

// ---- Fake API -----------------------------------------------------------

const calls = [];
const server = {
  /** Rows `GET /api/works/demo/chapters/001-start` answers with. */
  rows: [],
  nextId: 99,
  /** Make `POST /api/bookmarks` answer the way the Worker does on failure. */
  failCreate: false,
};

function resetServer() {
  calls.length = 0;
  server.rows = [bookmarkRow()];
  server.nextId = 99;
  server.failCreate = false;
  undoTimers = [];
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
        bookmarkCount: server.rows.length,
      }),
    );
  }
  if (path === "/api/works/demo/chapters/001-start") {
    return Promise.resolve(json({ ...CHAPTER, bookmarks: server.rows.map((r) => ({ ...r })) }));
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
    if (server.failCreate) {
      return Promise.resolve(json({ error: { code: "bookmark_failed", message: "restore failed" } }, 500));
    }
    // Answers like the Worker: camelCase in, snake_case row out, fresh id.
    const b = JSON.parse(init.body);
    const created = bookmarkRow({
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
    });
    server.rows = [...server.rows, created];
    return Promise.resolve(json(created, 201));
  }
  const del = url.pathname.match(/^\/api\/bookmarks\/(\d+)$/);
  if (del && method === "DELETE") {
    server.rows = server.rows.filter((r) => r.id !== Number(del[1]));
    return Promise.resolve(json({ ok: true, id: Number(del[1]) }));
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
      realSetTimeout(tick, 15);
    };
    tick();
  });
}

const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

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
  return cleanup;
}

/** Opens the reader's bookmarks drawer from the top bar and waits for the row. */
async function openBookmarksDrawer() {
  const cleanup = await openReader();
  click(document.querySelector('.reader-topbar [aria-label="Bookmarks"]'));
  await waitFor(() => document.querySelectorAll(".drawer-body .bm-item").length === 1, "drawer row");
  return cleanup;
}

const drawerRows = () => [...document.querySelectorAll(".drawer-body .bm-item")];
const drawerDeleteBtn = () => document.querySelector('.drawer-body .bm-item [aria-label="Delete bookmark"]');
const labels = () => drawerRows().map((r) => r.querySelector(".bm-label")?.textContent);
const toastNode = () => document.querySelector("#toast-region .toast");
const toastText = () => toastNode()?.textContent ?? "";
const undoBtn = () => document.querySelector("#toast-region .toast-action");
const highlightOf = (id) => document.querySelector(`.chapter-content mark.hl[data-bookmark-id="${id}"]`);
const posts = () => calls.filter((c) => c.method === "POST" && c.path === "/api/bookmarks");

// ---- (0) the row's tap target is a real button ---------------------------

test("a drawer row opens from a button, not a javascript: link", async () => {
  const cleanup = await openBookmarksDrawer();
  const row = drawerRows()[0];
  const open = row.querySelector(".bm-open");

  assert.ok(open, "every row has a whole-row opener");
  assert.equal(open.tagName, "BUTTON", "keyboard and middle-click behave like a button, not a URL");
  assert.equal(open.getAttribute("type"), "button");
  assert.equal(open.closest("li.bm-item"), row, "the opener covers its own row");
  assert.equal(row.querySelector('a[href^="javascript:"]'), null, "no javascript: URL is left in the drawer");
  assert.match(APP_CSS, /\.bm-item \.bm-open\s*\{[^}]*position:\s*absolute/, "the opener is the row overlay");
  assert.match(APP_CSS, /\.bm-item \.bm-actions\s*\{[^}]*z-index:\s*1/, "edit/delete stay above the overlay");

  click(open);
  assert.equal(document.querySelector(".drawer-sheet.is-open"), null, "opening a bookmark closes the drawer");
  // The jump itself is scheduled a beat after the close animation.
  await new Promise((resolve) => realSetTimeout(resolve, 300));
  cleanup();
});

// ---- (a) delete leaves a way back ----------------------------------------

test("deleting a bookmark from the drawer offers Undo on a 6s toast", async () => {
  const cleanup = await openBookmarksDrawer();
  assert.ok(highlightOf(1), "the row's highlight is on the page to begin with");

  click(drawerDeleteBtn());
  await waitFor(() => calls.some((c) => c.method === "DELETE"), "delete request");
  assert.equal(calls.find((c) => c.method === "DELETE").path, "/api/bookmarks/1", "the delete API call is unchanged");
  assert.equal(server.rows.length, 0, "the fake server really dropped it");

  await waitFor(() => drawerRows().length === 0, "row removed from the drawer");
  assert.match(toastText(), /Bookmark deleted/);
  assert.equal(highlightOf(1), null, "and the chapter's highlight was repainted away with it");

  const undo = await waitFor(() => undoBtn(), "undo action");
  assert.equal(undo.textContent, "Undo");
  assert.equal(undo.getAttribute("type"), "button", "it is a real button, not the row link");
  assert.equal(posts().length, 0, "offering an undo posts nothing on its own");

  // The default toast life is 3.2s; a 6s window is what makes the action
  // reachable after reading the row that just vanished.
  assert.equal(undoTimers.length, 1, "one undo-window timer armed, at exactly 6s");
  assert.equal(undoTimers[0].cleared, false, "and it is still running");

  cleanup();
});

// ---- (b) undo restores the row and its highlight -------------------------

test("Undo recreates the bookmark from the retained row, highlight and all", async () => {
  const cleanup = await openBookmarksDrawer();
  click(drawerDeleteBtn());
  const undo = await waitFor(() => undoBtn(), "undo action");

  click(undo);
  await waitFor(() => posts().length === 1, "restore POST");
  assert.equal(posts().length, 1, "one click, one create");

  // The payload is the deleted row's own anchor, mapped camelCase for the API.
  assert.deepEqual(JSON.parse(posts()[0].body), {
    workId: 7,
    chapterId: 70,
    versionId: 700,
    kind: "highlight",
    paragraphIndex: 1,
    charOffset: 0,
    scrollRatio: 0.2,
    quoteExact: "distinctive",
    quotePrefix: "First paragraph with a ",
    quoteSuffix: " phrase.",
    label: "keep an eye on this",
    note: "recurring image",
    color: "rose",
  });

  await waitFor(() => drawerRows().length === 1, "row back in the drawer");
  assert.deepEqual(labels(), ["keep an eye on this"], "the restored row is listed exactly once");
  assert.ok(highlightOf(99), "the recreated highlight is painted back into the chapter");
  assert.equal(highlightOf(99).textContent, "distinctive", "wrapping the quoted passage, not a guess");
  assert.equal(highlightOf(99).dataset.color, "rose", "with the deleted row's own color");
  assert.equal(
    highlightOf(99).closest("[data-p-idx]").dataset.pIdx,
    "1",
    "anchored to the paragraph it was made in",
  );
  assert.match(document.querySelector(".drawer-body .bm-item").textContent, /“distinctive”/, "the quote survived the round trip");
  await waitFor(() => /Bookmark restored/.test(toastText()), "restored toast");
  assert.equal(highlightOf(1), null, "the old id is not resurrected as a second mark");

  cleanup();
});

test("the restored row is treated as the current version, not flagged stale", async () => {
  const cleanup = await openBookmarksDrawer();
  click(drawerDeleteBtn());
  const undo = await waitFor(() => undoBtn(), "undo action");
  click(undo);
  await waitFor(() => drawerRows().length === 1, "row restored");

  // The server answers the create without a version_num; the reader stamps the
  // version it is reading, the way createPlaceBookmark/commitHighlight do, so
  // the row keeps its exact anchor instead of wearing "older version".
  const item = document.querySelector(".drawer-body .bm-item");
  assert.equal(item.classList.contains("stale"), false, "no stale styling on a row anchored to this version");
  assert.equal(item.querySelector(".bm-badge"), null, "and no older-version badge");
  assert.ok(highlightOf(99), "so its highlight rendered at its own offset rather than falling back");

  cleanup();
});

// ---- (c) a failed restore stays deleted ----------------------------------

test("a failed restore reports the error and leaves the bookmark deleted", async () => {
  const cleanup = await openBookmarksDrawer();
  click(drawerDeleteBtn());
  const undo = await waitFor(() => undoBtn(), "undo action");
  await waitFor(() => drawerRows().length === 0, "row gone");

  server.failCreate = true;
  click(undo);
  await waitFor(() => /restore failed/.test(toastText()), "restore error toast");

  assert.equal(toastNode().getAttribute("role"), "alert", "the failure is announced");
  assert.equal(posts().length, 1, "a failed create is not retried behind the toast");
  assert.deepEqual(server.rows.map((r) => r.id), [], "the bookmark stays deleted on the server");
  assert.equal(drawerRows().length === 0, true, "no row reappeared in the drawer");
  assert.ok(document.querySelector(".drawer-body .empty"), "the drawer is back on its empty state");
  assert.equal(highlightOf(1), null, "and the chapter keeps no orphan highlight");
  assert.equal(highlightOf(99), null, "nor a highlight for a row that was never created");

  cleanup();
});
