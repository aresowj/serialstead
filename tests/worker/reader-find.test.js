/**
 * In-chapter find bar.
 *
 * The reader's find bar is mounted in the reader shell, opened from the
 * toolbar or Ctrl/Cmd+F, and marks every case-insensitive occurrence in the
 * chapter with `<mark class="find-hit">` without changing textContent (so
 * bookmark anchors stay valid). Enter/Shift+Enter step with wrap-around,
 * Escape closes and returns focus to the article, and closing only unwraps the
 * find marks — bookmark highlights and transient `?q=` search hits survive.
 * A re-render while the bar is open re-applies the marks at the same index.
 *
 * Same jsdom harness shape as `reader-search-jump.test.js` and
 * `reader-color.test.js`: globals installed before the dynamic imports,
 * `location` driven with `history.replaceState`.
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
// Every assertion reads the English chrome; pin the UI locale before imports.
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

/** Every `scrollIntoView` call, so the active hit can be checked. */
const scrollIntoCalls = [];
dom.window.HTMLElement.prototype.scrollIntoView = function (options) {
  scrollIntoCalls.push({ node: this, options });
};

/**
 * Capture the 4s transient-highlight timer the reader arms for `?q=` links so
 * the test can assert opening Find cancels it without waiting four seconds.
 */
const SEARCH_HIT_HIGHLIGHT_MS = 4000;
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

// ---- Fixtures -------------------------------------------------------------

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

// ---- Fake API -------------------------------------------------------------

const calls = [];
let nextBookmarkId = 99;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(input, init = {}) {
  const raw = typeof input === "string" ? input : input.url;
  const url = new URL(raw, "https://library.test");
  const path = url.pathname;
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
  if (path === "/api/works/demo/chapters/001-start") return Promise.resolve(json(CHAPTER));
  if (path === "/api/works/demo/chapters/002-next") {
    return Promise.resolve(json({ ...CHAPTER, chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 }, prev: { slug: "001-start", title: "Start" }, next: null, bookmarks: [] }));
  }
  if (path.startsWith("/api/progress/")) return Promise.resolve(json({ ok: true, updatedAt: NOW }));
  if (path.endsWith("/bookmarks") && method === "GET") return Promise.resolve(json({ items: [], nextCursor: null }));
  if (path === "/api/bookmarks" && method === "POST") {
    const b = JSON.parse(init.body);
    return Promise.resolve(
      json(
        {
          id: nextBookmarkId++,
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
  if (path.startsWith("/api/bookmarks/") && method === "DELETE") {
    return Promise.resolve(json({ ok: true }));
  }
  return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${method} ${path}` } }, 404));
}

globalThis.fetch = mockFetch;

const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderReader } = await import("../../src/ui/views/reader.js");

// ---- Helpers --------------------------------------------------------------

function waitFor(predicate, timeout = 3000, label = "condition") {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start > timeout) return reject(new Error(`timeout waiting for UI: ${label}`));
      realSetTimeout(tick, 15);
    };
    tick();
  });
}

const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
const findKey = (key, init = {}) =>
  new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
const findMarks = () => [...document.querySelectorAll(".chapter-content mark.find-hit")];
const activeFindMarks = () => [...document.querySelectorAll(".chapter-content mark.find-hit.is-active")];
const searchMarks = () => [...document.querySelectorAll(".chapter-content mark.search-hit")];
const findBar = () => document.querySelector(".reader-find-bar");
const findInput = () => document.querySelector(".reader-find-bar input");
const findCount = () => document.querySelector(".reader-find-bar .find-count");
const findTool = () => document.querySelector('.reader-toolbar [aria-label="Find in chapter"]');
const prevBtn = () => document.querySelector(".reader-find-bar .find-prev");
const nextBtn = () => document.querySelector(".reader-find-bar .find-next");

function typeFind(value) {
  const input = findInput();
  input.value = value;
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function pressKey(target, key, init = {}) {
  const ev = findKey(key, init);
  target.dispatchEvent(ev);
  return ev;
}

function selectTextIn(blockIdx, phrase) {
  const block = document.querySelector(`.chapter-content [data-p-idx="${blockIdx}"]`);
  const walker = document.createTreeWalker(block, dom.window.NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const at = node.nodeValue.indexOf(phrase);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + phrase.length);
    const sel = dom.window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }
  throw new Error(`phrase not found in block ${blockIdx}: ${phrase}`);
}

/** Opens the reader at `/w/demo/001-start<query>` and waits for the body. */
async function openReader(queryString = "") {
  calls.length = 0;
  nextBookmarkId = 99;
  hitTimers = [];
  scrollIntoCalls.length = 0;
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

// ---- Tests ----------------------------------------------------------------

test("the toolbar Find button and Ctrl/Cmd+F open the bar; inputs keep browser find", async () => {
  const cleanup = await openReader();
  const article = document.querySelector(".reader-shell");

  assert.equal(findBar().hidden, true, "the find bar starts closed");
  assert.ok(findTool().querySelector("svg"), "the toolbar control reuses an icon");

  click(findTool());
  assert.equal(findBar().hidden, false, "clicking Find reveals the bar");
  assert.equal(document.activeElement, findInput(), "and focuses its input");
  assert.equal(findInput().type, "search", "a mobile search field");
  assert.equal(findInput().getAttribute("enterkeyhint"), "search");
  assert.equal(findTool().getAttribute("aria-pressed"), "true");

  // Escape closes and returns focus to the article.
  const esc = pressKey(findInput(), "Escape");
  assert.equal(esc.defaultPrevented, true);
  assert.equal(findBar().hidden, true, "Escape closes the bar");
  assert.equal(document.activeElement, article, "focus returns to the article");
  assert.equal(findTool().getAttribute("aria-pressed"), "false");

  // Ctrl+F is intercepted and opens the bar.
  const ctrlF = pressKey(document, "f", { ctrlKey: true });
  assert.equal(ctrlF.defaultPrevented, true, "Ctrl+F is hijacked by the reader");
  assert.equal(findBar().hidden, false, "Ctrl+F opens the find bar");
  assert.equal(document.activeElement, findInput(), "and focuses the input");
  click(document.querySelector(".reader-find-bar .find-close"));
  assert.equal(findBar().hidden, true, "the close button closes the bar");

  // Cmd+F does the same on Apple keyboards.
  const cmdF = pressKey(document, "f", { metaKey: true });
  assert.equal(cmdF.defaultPrevented, true, "Cmd+F is intercepted too");
  assert.equal(findBar().hidden, false);
  click(document.querySelector(".reader-find-bar .find-close"));

  // Inside an input the browser's own find is never hijacked.
  const other = document.createElement("input");
  document.body.append(other);
  other.focus();
  const inField = pressKey(other, "f", { ctrlKey: true });
  assert.equal(inField.defaultPrevented, false, "browser find survives inside an input");
  assert.equal(findBar().hidden, true, "and does not open the chapter bar");
  other.remove();

  cleanup();
});

test("typing marks every occurrence and Enter / Shift+Enter wrap with an active hit", async () => {
  const cleanup = await openReader();
  const content = document.querySelector(".chapter-content");
  const originalText = content.textContent;

  click(findTool());
  assert.equal(prevBtn().disabled, true, "navigation is disabled with no query");
  assert.equal(nextBtn().disabled, true);
  assert.equal(findCount().textContent, "0 / 0");

  scrollIntoCalls.length = 0;
  typeFind("PARAGRAPH");

  const marks = findMarks();
  assert.equal(marks.length, 2, "both occurrences are marked, case-insensitively");
  assert.deepEqual(marks.map((m) => m.textContent), ["paragraph", "paragraph"], "the source casing is kept");
  assert.equal(content.textContent, originalText, "marking preserves the chapter's exact text");
  assert.equal(findCount().textContent, "1 / 2", "the counter starts on the first hit");
  assert.equal(prevBtn().disabled, false);
  assert.equal(nextBtn().disabled, false);
  assert.equal(activeFindMarks().length, 1, "exactly one hit is active");
  assert.equal(activeFindMarks()[0], marks[0]);
  assert.equal(marks[0].closest("[data-p-idx]").dataset.pIdx, "1");
  assert.equal(scrollIntoCalls.at(-1).node, marks[0], "the active hit is scrolled to");
  assert.equal(scrollIntoCalls.at(-1).options.block, "center", "centered in the viewport");

  // Enter steps to the second match.
  const enter = pressKey(findInput(), "Enter");
  assert.equal(enter.defaultPrevented, true);
  assert.equal(findCount().textContent, "2 / 2");
  assert.equal(activeFindMarks()[0], marks[1], "the second mark becomes active");
  assert.equal(marks[0].classList.contains("is-active"), false);
  assert.equal(marks[1].closest("[data-p-idx]").dataset.pIdx, "2");
  assert.equal(scrollIntoCalls.at(-1).node, marks[1]);

  // Enter at the end wraps to the first match.
  pressKey(findInput(), "Enter");
  assert.equal(findCount().textContent, "1 / 2", "next wraps from the last hit to the first");
  assert.equal(activeFindMarks()[0], marks[0]);

  // Shift+Enter at the start wraps back to the last match.
  pressKey(findInput(), "Enter", { shiftKey: true });
  assert.equal(findCount().textContent, "2 / 2", "previous wraps from the first hit to the last");
  assert.equal(activeFindMarks()[0], marks[1]);

  // Buttons step the same way.
  click(nextBtn());
  assert.equal(findCount().textContent, "1 / 2");
  click(prevBtn());
  assert.equal(findCount().textContent, "2 / 2");

  // No matches clears the marks and disables navigation.
  typeFind("zzzz");
  assert.equal(findMarks().length, 0);
  assert.equal(findCount().textContent, "0 / 0");
  assert.equal(prevBtn().disabled, true, "prev disables when nothing matches");
  assert.equal(nextBtn().disabled, true, "next disables when nothing matches");
  pressKey(findInput(), "Enter");
  assert.equal(findCount().textContent, "0 / 0", "Enter is a no-op with no matches");

  cleanup();
});

test("closing removes only find marks, restores exact text, and leaves bookmark highlights", async () => {
  const cleanup = await openReader();
  const content = document.querySelector(".chapter-content");
  const originalText = content.textContent;

  click(findTool());
  typeFind("paragraph");
  assert.equal(findMarks().length, 2);
  assert.ok(
    document.querySelector('mark.find-hit').closest("mark.hl[data-bookmark-id=\"1\"]"),
    "a find hit inside a bookmark highlight stays nested in it",
  );

  pressKey(findInput(), "Escape");

  assert.equal(findMarks().length, 0, "every find mark is gone");
  assert.equal(content.textContent, originalText, "the chapter text is exactly restored");
  const bookmark = document.querySelector('mark.hl[data-bookmark-id="1"]');
  assert.ok(bookmark, "the bookmark highlight survives clearing");
  assert.equal(bookmark.textContent, "paragraph with", "with its own text intact");
  assert.equal(document.activeElement, document.querySelector(".reader-shell"));
  assert.equal(document.querySelectorAll(".chapter-content mark").length, 1, "only the bookmark mark remains");

  cleanup();
});

test("a re-render while find is open re-applies marks and keeps the active index", async () => {
  const cleanup = await openReader();

  click(findTool());
  typeFind("PARAGRAPH");
  // Enter once: the active hit is the second occurrence (paragraph 2).
  pressKey(findInput(), "Enter");
  assert.equal(findCount().textContent, "2 / 2");

  // Create a highlight on the untouched quote block, then Undo it — the undo
  // path rewrites the chapter body with rerenderChapterContent().
  selectTextIn(3, "quote");
  click(document.querySelector('.reader-toolbar [aria-label="Highlight selected text"]'));
  const undo = await waitFor(() => document.querySelector("#toast-region .toast-action"), 3000, "undo toast");
  click(undo);

  await waitFor(
    () =>
      calls.some((c) => c.method === "DELETE" && c.path === "/api/bookmarks/99") &&
      !document.querySelector('mark.hl[data-bookmark-id="99"]') &&
      findMarks().length === 2,
    3000,
    "re-render re-applied find marks",
  );

  const marks = findMarks();
  assert.equal(marks.length, 2, "both occurrences are marked again");
  assert.equal(findCount().textContent, "2 / 2", "the active index is kept");
  assert.equal(activeFindMarks().length, 1);
  assert.equal(activeFindMarks()[0], marks[1], "the second hit is still active");
  assert.equal(marks[1].closest("[data-p-idx]").dataset.pIdx, "2");
  assert.ok(document.querySelector('mark.hl[data-bookmark-id="1"]'), "existing bookmark highlight is re-applied too");

  cleanup();
});

test("opening find while ?q= transient hits are up unwraps them first", async () => {
  const cleanup = await openReader("?q=distinctive");

  await waitFor(() => searchMarks().length === 1, 3000, "the ?q= hit is marked");
  assert.equal(hitTimers.length, 1, "a transient highlight timer was armed");

  click(findTool());

  assert.equal(searchMarks().length, 0, "opening find removes the transient ?q= marks");
  assert.equal(hitTimers[0].cleared, true, "and cancels their unwrap timer");
  assert.ok(document.querySelector('mark.hl[data-bookmark-id="1"]'), "the bookmark highlight is untouched");

  typeFind("distinctive");
  assert.equal(findMarks().length, 1, "find marks the term itself");

  pressKey(findInput(), "Escape");
  assert.equal(findMarks().length, 0);
  assert.equal(searchMarks().length, 0, "the old transient marks do not return");
  assert.ok(document.querySelector('mark.hl[data-bookmark-id="1"]'));

  cleanup();
});
