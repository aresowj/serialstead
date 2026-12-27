/**
 * The work page's chapter TOC: type-to-filter, reading progress, and the
 * interaction between filtering and the combine/delete selection modes.
 *
 * The filter mirrors the reader drawer's: case-insensitive match on title or
 * chapter number, with volume headings still directly above their own chapters.
 * Typing while a selection mode is active must drop it, or a chapter hidden by
 * the filter would stay picked and a combine/delete would act on rows the
 * reader can no longer see.
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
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
// Pin English before importing view modules: i18n reads the choice on load.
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

/** Ten chapters across three volumes: enough for the filter bar to appear. */
const CHAPTERS = [
  { id: 101, slug: "001-dawn", title: "Dawn Over the Harbor", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 1200, updatedAt: "2026-11-01T10:00:00.000Z" },
  { id: 102, slug: "002-market", title: "The Silent Market", volumeNum: 1, volumeLabel: null, chapterNumber: 2, wordCount: 1300, updatedAt: "2026-11-02T10:00:00.000Z" },
  { id: 103, slug: "003-storm", title: "Storm at Sea", volumeNum: 1, volumeLabel: null, chapterNumber: 3, wordCount: 1100, updatedAt: "2026-11-03T10:00:00.000Z" },
  { id: 104, slug: "004-letter", title: "A Letter from Home", volumeNum: 2, volumeLabel: "The Deep", chapterNumber: 4, wordCount: 1400, updatedAt: "2026-11-04T10:00:00.000Z" },
  { id: 105, slug: "005-road", title: "The Long Road", volumeNum: 2, volumeLabel: "The Deep", chapterNumber: 5, wordCount: 1500, updatedAt: "2026-11-05T10:00:00.000Z" },
  { id: 106, slug: "006-night", title: "Night in the Harbor", volumeNum: 2, volumeLabel: "The Deep", chapterNumber: 6, wordCount: 1600, updatedAt: "2026-11-06T10:00:00.000Z" },
  { id: 107, slug: "007-winter", title: "Winter Light", volumeNum: 3, volumeLabel: null, chapterNumber: 7, wordCount: 1700, updatedAt: "2026-11-07T10:00:00.000Z" },
  { id: 108, slug: "008-return", title: "Return to the Harbor", volumeNum: 3, volumeLabel: null, chapterNumber: 8, wordCount: 1800, updatedAt: "2026-11-08T10:00:00.000Z" },
  { id: 109, slug: "009-gate", title: "The Final Gate", volumeNum: 3, volumeLabel: null, chapterNumber: 9, wordCount: 1900, updatedAt: "2026-11-09T10:00:00.000Z" },
  { id: 110, slug: "010-after", title: "Afterword", volumeNum: 3, volumeLabel: null, chapterNumber: 10, wordCount: 500, updatedAt: "2026-11-10T10:00:00.000Z" },
];

const WORK = {
  id: 7,
  slug: "demo",
  title: "Demo Novel",
  author: "A. Writer",
  kind: "novel",
  status: "ongoing",
  summary: "A demo.",
  lang: null,
  coverUrl: null,
  wordCountTotal: 14000,
  chapterCount: CHAPTERS.length,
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
    bookmarkCount: 0,
    ...overrides,
  };
}

let workDetail = detail();
const calls = [];

function mockFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  const parsed = new URL(url, "https://library.test");
  const path = parsed.pathname + parsed.search;
  calls.push({ path, method: init.method ?? "GET", body: init.body });
  const respond = (data, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));
  if (path === "/api/works/demo") return respond(workDetail);
  if (path === "/api/works/demo/chapters/reorder" && init.method === "POST") {
    return respond({ ok: true, chapters: [] });
  }
  return respond({ error: { code: "not_found", message: `unmocked ${path}` } }, 404);
}

globalThis.fetch = mockFetch;

const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderWork } = await import("../../src/ui/views/work.js");
const { startRouter } = await import("../../src/ui/lib/router.js");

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

function click(node) {
  const ev = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  node.dispatchEvent(ev);
  return ev;
}

async function renderWorkPage() {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  localStorage.clear();
  localStorage.setItem("library.locale.v1", JSON.stringify("en"));
  history.replaceState({}, "", "/w/demo");
  await renderWork(document.querySelector("#app"), "demo", { prefs: loadPrefs() });
  await waitFor(() => document.querySelector(".work-hero"), 3000, "work hero");
  return document.querySelector("#app");
}

function typeFilter(input, value) {
  input.value = value;
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

const tocRows = () => [...document.querySelectorAll(".toc-row")];
const rowTitles = () => tocRows().map((row) => row.querySelector(".t").textContent);

beforeEach(() => {
  workDetail = detail();
  localStorage.clear();
});

test("chapter filter narrows rows and keeps each volume heading over its own chapters", async () => {
  await renderWorkPage();
  const input = document.querySelector(".toc-filter-panel input.toc-filter");
  assert.ok(input, "a work with eight or more chapters gets a filter input");
  assert.equal(input.getAttribute("placeholder"), "Filter chapters…");
  assert.equal(input.getAttribute("aria-label"), "Filter chapters");
  assert.equal(tocRows().length, 10, "the unfiltered list shows every chapter");

  typeFilter(input, "hArBoR");
  assert.deepEqual(
    rowTitles(),
    ["Dawn Over the Harbor", "Night in the Harbor", "Return to the Harbor"],
    "matches title case-insensitively and drops the rest",
  );

  // Every visible row sits directly under the heading of its own volume.
  const expectedHeadings = ["Volume 1", "The Deep", "Volume 3"];
  const headings = tocRows().map((row) => {
    const heading = row.closest(".toc-row-wrap").previousElementSibling;
    assert.ok(heading?.classList.contains("toc-volume"), "the row's previous sibling is a volume heading");
    return heading.textContent;
  });
  assert.deepEqual(headings, expectedHeadings);
  assert.equal(document.querySelectorAll(".toc-volume").length, 3, "no extra volume heading survives");

  const count = document.querySelector(".toc-filter-count");
  assert.equal(count.hidden, false, "the match count is shown while a filter is active");
  assert.equal(count.textContent, "3 of 10 chapters");

  // Chapter numbers match too, not only titles.
  typeFilter(input, "10");
  assert.deepEqual(rowTitles(), ["Afterword"]);
  assert.equal(count.textContent, "1 of 10 chapters");

  // Clearing brings the whole list back and hides the count.
  typeFilter(input, "");
  assert.equal(tocRows().length, 10);
  assert.equal(count.hidden, true);
  assert.equal(count.textContent, "");
});

test("a filter with no matches shows an empty message and a clear action", async () => {
  await renderWorkPage();
  const input = document.querySelector(".toc-filter-panel input.toc-filter");
  typeFilter(input, "nothing-like-this");

  assert.equal(tocRows().length, 0);
  const empty = document.querySelector(".toc-filter-empty");
  assert.ok(empty, "the list is replaced by an empty message");
  assert.match(empty.querySelector(".toc-empty").textContent, /No chapters match “nothing-like-this”\./);
  const clear = empty.querySelector(".toc-filter-clear");
  assert.equal(clear.textContent, "Clear filter");
  assert.equal(document.querySelector(".toc-filter-count").textContent, "0 of 10 chapters");

  click(clear);
  assert.equal(input.value, "");
  assert.equal(tocRows().length, 10, "clearing restores every chapter");
  assert.equal(document.querySelector(".toc-filter-empty"), null);
});

test("a short work keeps the list without a filter bar", async () => {
  workDetail = detail({ chapters: CHAPTERS.slice(0, 7) });
  await renderWorkPage();
  assert.equal(document.querySelector(".toc-filter-panel"), null);
  assert.equal(tocRows().length, 7);
});

test("progress shows a chapter line and bar and marks earlier chapters read", async () => {
  workDetail = detail({
    progress: {
      chapterId: 106,
      chapterSlug: "006-night",
      paragraphIndex: 0,
      scrollRatio: 0.5,
      updatedAt: "2026-11-20T10:00:00.000Z",
    },
  });
  await renderWorkPage();

  // X = index 5 + 1 = 6; width = ((6 - 1) + 0.5) / 10 = 55%.
  assert.equal(document.querySelector(".toc-progress-line").textContent, "Chapter 6 of 10");
  const fill = document.querySelector(".toc-progress-fill");
  assert.ok(fill, "a thin progress fill is rendered");
  assert.ok(Math.abs(parseFloat(fill.style.width) - 55) < 0.01, `bar is 55% wide, got ${fill.style.width}`);
  const track = document.querySelector(".toc-progress-track");
  assert.equal(track.getAttribute("role"), "progressbar");
  assert.equal(track.getAttribute("aria-valuenow"), "55");

  const readRows = [...document.querySelectorAll(".toc-row.is-read")];
  assert.deepEqual(
    readRows.map((row) => row.querySelector(".t").textContent),
    ["Dawn Over the Harbor", "The Silent Market", "Storm at Sea", "A Letter from Home", "The Long Road"],
    "only the chapters before the current one are marked read",
  );
  for (const row of readRows) {
    const mark = row.querySelector(".toc-read-mark");
    assert.ok(mark, "each read row carries a check mark");
    assert.equal(mark.getAttribute("aria-hidden"), "true");
    assert.ok(mark.querySelector("svg"), "the mark draws the check glyph");
    assert.equal(row.querySelector(".sr-only")?.textContent, "Read", "the row has an accessible read label");
  }

  const current = document.querySelectorAll(".toc-row.is-current");
  assert.equal(current.length, 1);
  assert.equal(current[0].querySelector(".t").textContent, "Night in the Harbor");
  assert.equal(current[0].classList.contains("is-read"), false, "the current chapter is not marked read");
  assert.equal(current[0].getAttribute("aria-current"), "page");
  assert.equal(document.querySelectorAll(".toc-row.is-read .toc-read-mark").length, 5);
});

/** Long fixture: 250 chapters across three volumes, enough to need windows. */
function longChapters() {
  return Array.from({ length: 250 }, (_, i) => {
    const n = i + 1;
    const volumeNum = n <= 90 ? 1 : n <= 180 ? 2 : 3;
    return {
      id: 1000 + n,
      slug: `${String(n).padStart(3, "0")}-chapter`,
      title: n === 230 ? "Hidden Beyond the Window" : `Chapter ${n} Tale`,
      volumeNum,
      volumeLabel: volumeNum === 2 ? "The Deep" : null,
      chapterNumber: n,
      wordCount: 1000,
      updatedAt: "2026-11-01T10:00:00.000Z",
    };
  });
}

const showMoreButton = () => [...document.querySelectorAll(".load-more button")].find((b) => b.textContent === "Show more chapters");

test("long chapter list renders one window and appends the next with correct volume headings", async () => {
  workDetail = detail({ chapters: longChapters(), work: { ...WORK, chapterCount: 250 } });
  await renderWorkPage();

  assert.equal(tocRows().length, 100, "only the first window is rendered");
  assert.equal(tocRows()[0].querySelector(".t").textContent, "Chapter 1 Tale");
  assert.equal(tocRows()[99].querySelector(".t").textContent, "Chapter 100 Tale");
  assert.deepEqual(
    [...document.querySelectorAll(".toc-volume")].map((h) => h.textContent),
    ["Volume 1", "The Deep"],
    "the first window emits both volumes it spans",
  );
  const more = showMoreButton();
  assert.ok(more, "the show-more button is rendered while chapters remain");
  assert.equal(document.querySelector(".load-more").lastElementChild, more, "the button stays at the end of the list");

  click(more);
  assert.equal(tocRows().length, 200, "show more appends the next 100 rows");
  assert.equal(tocRows()[100].querySelector(".t").textContent, "Chapter 101 Tale");
  assert.equal(tocRows()[199].querySelector(".t").textContent, "Chapter 200 Tale");
  const headings = [...document.querySelectorAll(".toc-volume")];
  assert.deepEqual(
    headings.map((h) => h.textContent),
    ["Volume 1", "The Deep", "Volume 3"],
    "the mid-volume window does not repeat The Deep and adds Volume 3",
  );
  assert.equal(headings[1].nextElementSibling.querySelector(".n").textContent, "91");
  assert.equal(headings[2].nextElementSibling.querySelector(".n").textContent, "181");

  click(showMoreButton());
  assert.equal(tocRows().length, 250, "the last window finishes the list");
  assert.equal(showMoreButton(), undefined, "the button disappears once every row is rendered");
  assert.equal(document.querySelectorAll(".toc-volume").length, 3, "no volume heading is emitted twice");
});

test("a filter match beyond the first window is rendered through the windowed painter", async () => {
  workDetail = detail({ chapters: longChapters(), work: { ...WORK, chapterCount: 250 } });
  await renderWorkPage();
  const input = document.querySelector(".toc-filter-panel input.toc-filter");
  typeFilter(input, "Hidden Beyond the Window");

  assert.deepEqual(rowTitles(), ["Hidden Beyond the Window"]);
  assert.equal(document.querySelector(".toc-filter-count").textContent, "1 of 250 chapters");
  assert.equal(showMoreButton(), undefined, "a single match needs no show-more button");
  assert.equal(document.querySelectorAll(".toc-volume").length, 1);
});

test("filtering while a selection mode is active drops the mode and its picks", async () => {
  await renderWorkPage();
  const input = document.querySelector(".toc-filter-panel input.toc-filter");
  const toc = document.querySelector(".toc-section");
  const combineToggle = document.querySelector(".toc-combine-toggle");
  const combineBar = document.querySelector(".toc-combine-bar");
  const combineRun = combineBar.querySelector(".toc-combine-run");

  click(combineToggle);
  assert.equal(toc.classList.contains("is-combining"), true);
  assert.equal(combineBar.hidden, false);

  // Pick two chapters in the filtered set's path, then narrow the list.
  const picks = [...document.querySelectorAll(".toc-combine-pick")];
  picks[0].checked = true;
  picks[0].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  picks[1].checked = true;
  picks[1].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.equal(combineBar.querySelector(".page-sub").textContent, "2 selected");
  assert.equal(combineRun.disabled, false);

  typeFilter(input, "harbor");
  assert.equal(toc.classList.contains("is-combining"), false, "filtering exits the selection mode");
  assert.equal(combineBar.hidden, true);
  assert.equal(combineToggle.getAttribute("aria-pressed"), "false");
  assert.equal(combineBar.querySelector(".page-sub").textContent, "0 selected");
  assert.equal(combineRun.disabled, true);
  const remaining = [...document.querySelectorAll(".toc-combine-pick")];
  assert.equal(remaining.length, 3);
  assert.equal(remaining.every((pick) => !pick.checked), true, "no hidden or visible pick stays checked");
  assert.equal(remaining.every((pick) => pick.hidden), true);

  // The delete verb obeys the same rule.
  const deleteToggle = document.querySelector(".toc-delete-toggle");
  click(deleteToggle);
  const onePick = document.querySelector(".toc-combine-pick");
  onePick.checked = true;
  onePick.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  typeFilter(input, "storm");
  assert.equal(toc.classList.contains("is-combining"), false);
  assert.equal(combineBar.hidden, true);
  assert.equal(deleteToggle.getAttribute("aria-pressed"), "false");
  assert.equal(document.querySelectorAll(".toc-combine-pick:checked").length, 0);
  assert.deepEqual(rowTitles(), ["Storm at Sea"]);
});

test("TOC edit mode sorts chapters, moves them between volumes, and saves the labels", async () => {
  calls.length = 0;
  await renderWorkPage();
  const toc = document.querySelector(".toc-section");
  const toggle = document.querySelector(".toc-edit-toggle");
  assert.ok(toggle, "the TOC offers an edit-mode toggle");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(document.querySelector(".toc-edit-bar").hidden, true);

  click(toggle);
  assert.equal(toc.classList.contains("is-editing"), true);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(document.querySelector(".toc-edit-bar").hidden, false);
  assert.equal(document.querySelector(".toc-filter-panel input.toc-filter").disabled, true, "filtering is paused while arranging");
  assert.equal(document.querySelectorAll(".toc-move-up").length, 10);
  assert.equal(document.querySelectorAll(".toc-move-volume").length, 10);
  assert.equal(document.querySelectorAll(".toc-volume-label-input").length, 3);
  assert.equal(document.querySelector(".toc-combine-toggle").disabled, true);
  assert.equal(document.querySelector(".toc-delete-toggle").disabled, true);

  // First chapter is at the top of volume 1: up is inert, down swaps it.
  assert.equal(document.querySelectorAll(".toc-move-up")[0].disabled, true);
  click(document.querySelectorAll(".toc-move-down")[0]);
  assert.deepEqual(rowTitles().slice(0, 3), ["The Silent Market", "Dawn Over the Harbor", "Storm at Sea"]);
  assert.deepEqual(
    [...document.querySelectorAll(".toc-row .n")].slice(0, 3).map((n) => n.textContent),
    ["1", "2", "3"],
    "chapter numbers renumber after a move",
  );

  // Move the first chapter of volume 1 into volume 2 via the selector.
  const selects = () => [...document.querySelectorAll(".toc-move-volume")];
  selects()[0].value = "2";
  selects()[0].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.deepEqual(rowTitles().slice(0, 6), [
    "Dawn Over the Harbor",
    "Storm at Sea",
    "A Letter from Home",
    "The Long Road",
    "Night in the Harbor",
    "The Silent Market",
  ]);
  assert.equal(document.querySelectorAll(".toc-move-volume")[2].value, "2");
  assert.equal(document.querySelectorAll(".toc-move-volume")[5].value, "2", "the moved chapter now belongs to volume 2");

  // Rename volume 2's label; every chapter in it shares the new label.
  const labelInput = [...document.querySelectorAll(".toc-volume-edit")]
    .find((node) => node.querySelector(".toc-volume-num").textContent === "Volume 2")
    .querySelector(".toc-volume-label-input");
  labelInput.value = "New Deep";
  labelInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

  click(document.querySelector(".toc-edit-save"));
  await waitFor(() => calls.some((c) => c.path === "/api/works/demo/chapters/reorder" && c.method === "POST"), 3000, "reorder POST");
  const post = calls.filter((c) => c.path === "/api/works/demo/chapters/reorder").at(-1);
  const payload = JSON.parse(post.body);
  assert.deepEqual(payload.chapters.map((ch) => ch.id), [101, 103, 104, 105, 106, 102, 107, 108, 109, 110]);
  assert.deepEqual(payload.chapters.map((ch) => ch.volumeNum), [1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
  assert.equal(payload.chapters.find((ch) => ch.id === 102).volumeLabel, "New Deep");
  assert.ok(payload.chapters.filter((ch) => ch.volumeNum === 2).every((ch) => ch.volumeLabel === "New Deep"));
  assert.equal(payload.chapters.find((ch) => ch.id === 101).volumeLabel, null);

  // Cancel exits edit mode and puts the original rows and controls back.
  await renderWorkPage();
  const freshToc = document.querySelector(".toc-section");
  click(document.querySelector(".toc-edit-toggle"));
  click(document.querySelectorAll(".toc-move-down")[0]);
  click(document.querySelector(".toc-edit-cancel"));
  assert.equal(freshToc.classList.contains("is-editing"), false);
  assert.equal(document.querySelector(".toc-edit-bar").hidden, true);
  assert.equal(document.querySelectorAll(".toc-move-up").length, 0);
  assert.deepEqual(rowTitles()[0], "Dawn Over the Harbor", "unsaved reordering is discarded");
  assert.equal(document.querySelector(".toc-filter-panel input.toc-filter").disabled, false);
});
