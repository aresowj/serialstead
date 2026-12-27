/**
 * The work page's "Bookmarks (N)" button.
 *
 * N counts every bookmark in the work, so the button must show them all. It used
 * to navigate to chapter 1 with `?drawer=bookmarks`, and the reader's drawer
 * filters to the current chapter — an empty tab for a work marked in later
 * chapters. These tests pin the sheet that replaced it: the whole work's list,
 * each row linked to its own chapter, plus the error and empty answers.
 */

import test, { beforeEach } from "node:test";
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

/** Two chapters, so a bookmark can be proven to land outside chapter 1. */
const CHAPTERS = [
  { id: 70, slug: "001-start", title: "Start", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 20, updatedAt: "2026-11-01T10:00:00.000Z" },
  { id: 71, slug: "003-market", title: "The Market", volumeNum: 1, volumeLabel: null, chapterNumber: 3, wordCount: 20, updatedAt: "2026-11-02T10:00:00.000Z" },
  { id: 72, slug: "012-return", title: "The Return", volumeNum: 2, volumeLabel: null, chapterNumber: 12, wordCount: 20, updatedAt: "2026-11-03T10:00:00.000Z" },
];

/** `GET /api/works/demo/bookmarks` answers: the work's marks, spread over
 *  chapters 3 and 12, i.e. none of them in the chapter the old code opened. The
 *  dates are relative to now so the meta line always reads "…h/d ago". */
function workBookmarks() {
  return [
    {
      id: 11,
      work_id: 7,
      chapter_id: 71,
      version_id: 710,
      kind: "highlight",
      paragraph_index: 2,
      char_offset: 6,
      scroll_ratio: 0,
      quote_exact: "the market smelled of cardamom",
      quote_prefix: "and ",
      quote_suffix: " and dust",
      label: "Smell",
      note: "Reuse this later.",
      color: "rose",
      created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      updated_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      chapterSlug: "003-market",
      chapterTitle: "The Market",
      volumeNum: 1,
      chapterNumber: 3,
      versionNum: 1,
    },
    {
      id: 12,
      work_id: 7,
      chapter_id: 72,
      version_id: 720,
      kind: "place",
      paragraph_index: 0,
      char_offset: 0,
      scroll_ratio: 0.4,
      quote_exact: null,
      quote_prefix: null,
      quote_suffix: null,
      label: null,
      note: null,
      color: null,
      created_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
      updated_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
      chapterSlug: "012-return",
      chapterTitle: "The Return",
      volumeNum: 2,
      chapterNumber: 12,
      versionNum: 2,
    },
  ];
}

/** The detail answer. `bookmarkCount` is the whole work's, as the Worker reports. */
const WORK = {
  id: 7,
  slug: "demo",
  title: "Demo Novel",
  author: "A. Writer",
  kind: "novel",
  status: "completed",
  summary: "A demo.",
  lang: null,
  coverUrl: null,
  wordCountTotal: 1200,
  chapterCount: 3,
  tags: ["fantasy"],
  favorite: false,
  origin: "cli",
  sourceUrl: null,
  sourceAdapter: null,
  lastFollowAt: null,
  followError: null,
};

function detail(overrides = {}) {
  return {
    work: WORK,
    tags: ["fantasy"],
    tagDetails: [{ name: "fantasy", fromCli: true, fromWeb: false }],
    collections: [],
    chapters: CHAPTERS,
    progress: null,
    bookmarkCount: 2,
    ...overrides,
  };
}

let workDetail = detail();
/** What the bookmarks endpoint answers; a test swaps in a failure or an empty page. */
let bookmarksAnswer = () => ({ items: workBookmarks() });
const calls = [];

function mockFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  const parsed = new URL(url, "https://library.test");
  const path = parsed.pathname + parsed.search;
  calls.push({ path, method: init.method ?? "GET" });
  const respond = (data, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));

  if (path === "/api/works/demo") return respond(workDetail);
  if (path === "/api/works/demo/bookmarks") {
    const outcome = bookmarksAnswer();
    return "error" in outcome ? respond(outcome, 500) : respond(outcome);
  }
  // The chapter the old button opened. A request here is the regression itself.
  if (path.startsWith("/api/works/demo/chapters/")) {
    return respond({
      work: workDetail.work,
      chapter: CHAPTERS[0],
      version: { id: 700, versionNum: 1, contentHash: "abc123", storageMode: "inline", wordCount: 40 },
      body: "# Start\n\nFirst paragraph.",
      prev: null,
      next: null,
      bookmarks: [],
    });
  }
  return respond({ error: { code: "not_found", message: `unmocked ${path}` } }, 404);
}

globalThis.fetch = mockFetch;

const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderWork } = await import("../../src/ui/views/work.js");
const { startRouter } = await import("../../src/ui/lib/router.js");

// Turns a row's href into a real pushState navigation, the way the running app
// does; without it jsdom would try to load the URL itself.
startRouter();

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

/** Dispatch a browser-like click: bubbles so the document-level router sees it,
 *  cancelable so `preventDefault()` (which the router calls) actually lands. */
function click(node) {
  const ev = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  node.dispatchEvent(ev);
  return ev;
}

/** Render the work page and return its "Bookmarks (N)" button. */
async function renderWorkPage() {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  history.replaceState({}, "", "/w/demo");
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");
  const button = [...document.querySelectorAll(".work-actions .btn")]
    .find((node) => /^Bookmarks \(\d+\)$/.test(node.textContent.trim()));
  assert.ok(button, 'the work-actions row keeps a "Bookmarks (N)" button');
  return button;
}

const openSheet = () => [...document.querySelectorAll(".drawer-sheet")]
  .find((node) => /^Bookmarks \(\d+\)$/.test(node.querySelector("h2")?.textContent ?? ""));

beforeEach(() => {
  calls.length = 0;
  workDetail = detail();
  bookmarksAnswer = () => ({ items: workBookmarks() });
});

test('the "Bookmarks (N)" button opens the whole work\'s list, not chapter 1', async () => {
  const button = await renderWorkPage();
  assert.equal(button.textContent.trim(), "Bookmarks (2)", "the label and count are unchanged");

  const chapterFetches = () => calls.filter((c) => c.path.startsWith("/api/works/demo/chapters/"));
  click(button);

  // The sheet is on screen before the response lands, with a skeleton in it.
  const sheet = openSheet();
  assert.ok(sheet, "clicking opens a sheet rather than navigating away");
  assert.equal(sheet.getAttribute("role"), "dialog");
  assert.equal(sheet.getAttribute("aria-label"), "Bookmarks (2)");
  assert.equal(sheet.querySelector("h2").textContent, "Bookmarks (2)");
  assert.ok(sheet.querySelector(".skeleton"), "the sheet shows a skeleton while loading");
  assert.equal(sheet.querySelector(".bm-list"), null, "no list before the response");

  await waitFor(() => sheet.querySelectorAll(".bm-item").length === 2, 3000, "both bookmarks");
  assert.equal(calls.filter((c) => c.path === "/api/works/demo/bookmarks").length, 1, "asks the work endpoint");
  assert.equal(chapterFetches().length, 0, "no chapter is fetched to show its bookmarks");
  assert.equal(location.pathname + location.search, "/w/demo", "the old jump to chapter 1 is gone: the URL is untouched");
  assert.equal(document.querySelector('[href*="drawer="]'), null, "nothing on the page points at the reader's drawer");

  // Every bookmark of the work, including the ones outside chapter 1.
  const rows = [...sheet.querySelectorAll(".bm-item")];
  assert.equal(rows.length, 2, "both bookmarks are listed, not one chapter's");
  assert.match(rows[0].querySelector(".bm-quote").textContent, /^“the market smelled of cardamom”$/);
  assert.equal(rows[0].querySelector(".bm-label").textContent, "Smell");
  assert.equal(rows[0].querySelector(".bm-note").textContent, "Reuse this later.");
  assert.equal(rows[1].querySelector(".bm-quote"), null, "a place mark has no quote to show");
  assert.equal(rows[0].getAttribute("data-color"), "rose");
  assert.equal(rows[1].getAttribute("data-color"), "amber", "a missing colour falls back to amber");
  assert.ok(rows.every((row) => row.querySelector(".bm-swatch")), "each row carries its swatch");
  assert.equal(rows[0].querySelector(".bm-meta span").textContent, "The Market", "the meta line names the chapter");
  assert.match(rows[0].querySelector(".bm-meta").textContent, /h ago/, "and how long ago it was saved");

  // Each row goes straight to its own bookmark, not to chapter 1.
  assert.deepEqual(
    rows.map((row) => row.querySelector("a").getAttribute("href")),
    ["/w/demo/003-market?bm=11", "/w/demo/012-return?bm=12"],
  );
  assert.equal(rows.every((row) => !/drawer=/.test(row.querySelector("a").getAttribute("href"))), true);
  assert.equal(sheet.querySelectorAll(".bm-actions").length, 0, "no edit/delete controls in this sheet");

  // Whole-row tap: the link is an overlay stretched over the card. jsdom does no
  // hit-testing, so the declarations are asserted as well as the DOM shape.
  for (const row of rows) {
    const link = row.querySelector("a");
    assert.match(link.getAttribute("style"), /position:\s*absolute/);
    assert.match(link.getAttribute("style"), /inset:\s*0/);
    assert.equal(link.closest("li.bm-item"), row, "the link covers its own row");
  }
  const css = readFileSync(path.join(ROOT, "src/ui/app.css"), "utf8");
  assert.match(css, /\.bm-item\s*\{[^}]*position:\s*relative/, "the row is the overlay's containing block");

  // Following a row navigates the reader to that bookmark and drops the sheet.
  const rowEvent = click(rows[1].querySelector("a"));
  assert.equal(rowEvent.defaultPrevented, true, "the router claims the row, so the browser never loads a page");
  assert.equal(location.pathname + location.search, "/w/demo/012-return?bm=12", "the router follows the row");
  assert.equal(sheet.classList.contains("is-open"), false, "the sheet closes on the way out");
  await waitFor(() => !document.querySelector(".drawer-sheet.is-open"), 3000, "sheet removed");
});

test("a failed bookmarks request shows an empty state instead of an empty sheet", async () => {
  bookmarksAnswer = () => ({ error: { code: "boom", message: "bookmark list unavailable" } });
  const button = await renderWorkPage();
  click(button);

  const sheet = openSheet();
  assert.ok(sheet.querySelector(".skeleton"), "loading first");
  await waitFor(() => sheet.querySelector(".empty"), 3000, "empty state");
  assert.match(sheet.querySelector(".empty h3").textContent, /Could not load bookmarks/);
  assert.match(sheet.querySelector(".empty p").textContent, /bookmark list unavailable/);
  assert.equal(sheet.querySelector(".bm-list"), null);
});

test("a work whose bookmarks are all gone shows an empty state", async () => {
  bookmarksAnswer = () => ({ items: [] });
  const button = await renderWorkPage();
  click(button);

  const sheet = openSheet();
  await waitFor(() => sheet.querySelector(".empty"), 3000, "empty state");
  assert.match(sheet.querySelector(".empty h3").textContent, /No bookmarks/);
  assert.equal(sheet.querySelector(".bm-list"), null);
});

test("the button is absent when the work has no bookmarks", async () => {
  workDetail = detail({ bookmarkCount: 0 });
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  history.replaceState({}, "", "/w/demo");
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");

  assert.equal(
    [...document.querySelectorAll(".work-actions button")].some((node) => /Bookmarks/.test(node.textContent)),
    false,
  );
  assert.equal(calls.some((c) => c.path === "/api/works/demo/bookmarks"), false, "nothing prefetched");
});
