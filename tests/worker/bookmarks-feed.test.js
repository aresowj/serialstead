/**
 * The global bookmarks feed and its two one-way doors.
 *
 * Deleting a row was irreversible from the UI, and a failed "Load more" threw
 * away every row already on screen. Both are asserted here against a jsdom
 * render of `src/ui/views/bookmarks.js` and a fake of the feed endpoints
 * (`GET/POST /api/bookmarks`, `DELETE /api/bookmarks/:id`) that paginates and
 * mutates like `listGlobalBookmarks` in src/worker/db.ts.
 *
 * The shared jsdom view harness lives in ui.test.js; this file repeats its
 * globals so the feed can be rendered without importing that suite's fixtures.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const APP_CSS = readFileSync(new URL("../../src/ui/app.css", import.meta.url), "utf8");
const ORIGIN = "https://library.test";

const dom = new JSDOM(
  `<!doctype html><html><head><title>Library</title></head><body><div id="app"></div><div id="toast-region"></div></body></html>`,
  { url: `${ORIGIN}/`, pretendToBeVisual: true },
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

/**
 * One feed item, in the shape `GET /api/bookmarks` answers: the snake_case
 * bookmark row plus the joined `workTitle`/`chapterTitle`/`workSlug`/
 * `chapterSlug` the row's meta line and click target read.
 */
function row(over = {}) {
  return {
    id: 12,
    work_id: 7,
    chapter_id: 70,
    version_id: 700,
    kind: "highlight",
    paragraph_index: 3,
    char_offset: 12,
    scroll_ratio: 0.42,
    quote_exact: "the sea was the colour of television, static",
    quote_prefix: "and behind them, the ",
    quote_suffix: " sky",
    label: `bookmark ${over.id ?? 12}`,
    note: "check the channel",
    color: "amber",
    created_at: "2026-11-01T10:00:00.000Z",
    updated_at: "2026-11-01T10:00:00.000Z",
    workSlug: "demo",
    workTitle: "Demo Novel",
    chapterSlug: "001-start",
    chapterTitle: "Start",
    ...over,
  };
}

const calls = [];

/**
 * The feed server. `pageSize` is the row count it answers with (the view asks
 * for 50; a test lowers it so a multi-page feed is two rows, not fifty), and
 * `failPage({ cursor })` decides which pages answer 500.
 */
const server = {
  rows: [],
  pageSize: 50,
  nextId: 100,
  failPage: () => false,
  failCreate: false,
  // `(n) => true` holds the n-th GET (1-based) until the test resolves it, so a
  // filter tap can race the answer already on the wire.
  defer: null,
};

const deferred = [];
let getCount = 0;

function resetServer(rows = []) {
  calls.length = 0;
  deferred.length = 0;
  getCount = 0;
  server.rows = rows;
  server.pageSize = 50;
  server.nextId = 100;
  server.failPage = () => false;
  server.failCreate = false;
  server.defer = null;
}

const jsonResponse = (data, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));

function pageResponse(url) {
  const cursor = url.searchParams.get("cursor");
  if (server.failPage({ cursor })) return jsonResponse({ error: { code: "bookmark_failed", message: "feed unavailable" } }, 500);
  // Offset cursor over created_at DESC, like the Worker's keyset page. The kind
  // and q filters narrow first, so the kinds/content paginate independently.
  const kind = url.searchParams.get("kind");
  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  let rows = kind ? server.rows.filter((r) => r.kind === kind) : server.rows;
  if (q) {
    rows = rows.filter((r) =>
      [r.label, r.note, r.quote_exact].some((field) => String(field ?? "").toLowerCase().includes(q)),
    );
  }
  const offset = Number(cursor ?? 0) || 0;
  const items = rows.slice(offset, offset + server.pageSize);
  const hasMore = offset + server.pageSize < rows.length;
  return jsonResponse({ items, nextCursor: hasMore ? String(offset + server.pageSize) : null });
}

globalThis.fetch = (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
  const method = init.method ?? "GET";
  calls.push({ path: `${url.pathname}${url.search}`, method, body: init.body });

  if (url.pathname === "/api/bookmarks" && method === "GET") {
    getCount += 1;
    if (server.defer?.(getCount)) return new Promise((resolve) => deferred.push(() => resolve(pageResponse(url))));
    return pageResponse(url);
  }

  if (url.pathname === "/api/bookmarks" && method === "POST") {
    if (server.failCreate) return jsonResponse({ error: { code: "bookmark_failed", message: "restore failed" } }, 500);
    const b = JSON.parse(init.body);
    const created = row({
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
    // Newest first, the way the feed sorts.
    server.rows = [created, ...server.rows];
    return jsonResponse(created, 201);
  }

  const del = url.pathname.match(/^\/api\/bookmarks\/(\d+)$/);
  if (del && method === "DELETE") {
    server.rows = server.rows.filter((r) => r.id !== Number(del[1]));
    return jsonResponse({ ok: true, id: Number(del[1]) });
  }

  return jsonResponse({ error: { code: "not_found", message: `unmocked ${method} ${url.pathname}` } }, 404);
};

const { renderBookmarks } = await import("../../src/ui/views/bookmarks.js");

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

/** Fresh #app + #toast-region; every view renders into it. */
function mount() {
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  return document.querySelector("#app");
}

const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
/** Resolves a held GET; `fromEnd` picks the newest request first. */
function resolveDeferred(fromEnd = false) {
  const fn = fromEnd ? deferred.pop() : deferred.shift();
  assert.ok(fn, "a deferred fetch should be waiting");
  fn();
}
const feedRows = () => [...document.querySelectorAll(".bm-item")];
const pageButtons = () => [...document.querySelectorAll(".load-more button")].map((b) => b.textContent.trim());
const toastText = () => document.querySelector("#toast-region .toast")?.textContent ?? "";
const deleteBtn = (node) => node.querySelector('button[aria-label="Delete bookmark"]');
const labels = () => feedRows().map((r) => r.querySelector(".bm-label")?.textContent);

test("a feed row opens from a real button, not a clickable div", async () => {
  resetServer([row({ id: 12, label: "the sea" })]);
  await renderBookmarks(mount());
  const node = feedRows()[0];
  const open = node.querySelector(".bm-open");

  assert.ok(open, "every feed row has a whole-row opener");
  assert.equal(open.tagName, "BUTTON", "keyboard and middle-click behave like a button");
  assert.equal(open.getAttribute("type"), "button");
  assert.equal(open.closest(".bm-item"), node, "the opener covers its own row");
  assert.match(open.getAttribute("aria-label"), /the sea/, "the label names the bookmark");
  assert.doesNotMatch(node.getAttribute("style") ?? "", /cursor/, "no div click-target shim is left");
  assert.match(APP_CSS, /\.bm-item \.bm-open\s*\{[^}]*position:\s*absolute/, "the opener is the row overlay");
  assert.match(APP_CSS, /\.bm-item \.bm-actions\s*\{[^}]*z-index:\s*1/, "edit/delete stay above the overlay");
  assert.ok(node.querySelector('[aria-label="Edit bookmark"]'), "the row keeps its edit control");
  assert.ok(node.querySelector('[aria-label="Delete bookmark"]'), "the row keeps its delete control");

  click(open);
  assert.equal(window.location.pathname, "/w/demo/001-start", "the opener routes to the chapter");
  assert.equal(new URLSearchParams(window.location.search).get("bm"), "12", "with the bookmark to jump to");
});

test("deleting a bookmark offers Undo, and Undo recreates it from the retained row", async () => {
  const kept = row({ id: 11, label: "keep me" });
  const doomed = row({ id: 12, label: "drop me" });
  resetServer([kept, doomed]);
  await renderBookmarks(mount());
  assert.deepEqual(labels(), ["keep me", "drop me"]);

  click(deleteBtn(feedRows()[1]));
  await waitFor(() => calls.some((c) => c.method === "DELETE"), "delete request");
  assert.equal(calls.find((c) => c.method === "DELETE").path, "/api/bookmarks/12");
  await waitFor(() => feedRows().length === 1, "row removed");
  const undo = await waitFor(() => document.querySelector(".toast-action"), "undo action");
  assert.equal(undo.textContent, "Undo");
  assert.match(toastText(), /Bookmark deleted/);

  click(undo);
  await waitFor(() => calls.some((c) => c.method === "POST"), "restore POST");
  assert.equal(calls.find((c) => c.method === "POST").path, "/api/bookmarks");
  assert.deepEqual(JSON.parse(calls.find((c) => c.method === "POST").body), {
    workId: doomed.work_id,
    chapterId: doomed.chapter_id,
    versionId: doomed.version_id,
    kind: doomed.kind,
    paragraphIndex: doomed.paragraph_index,
    charOffset: doomed.char_offset,
    scrollRatio: doomed.scroll_ratio,
    quoteExact: doomed.quote_exact,
    quotePrefix: doomed.quote_prefix,
    quoteSuffix: doomed.quote_suffix,
    label: doomed.label,
    note: doomed.note,
    color: doomed.color,
  });

  // The undo reloads the feed rather than splicing the node back, so the
  // restored row lands in server order and nothing is listed twice.
  await waitFor(() => feedRows().length === 2, "reloaded feed");
  assert.equal(feedRows().length, 2, "the restored bookmark is back exactly once");
  assert.equal(new Set(labels()).size, 2, "no duplicate rows");
  await waitFor(() => /Bookmark restored/.test(toastText()), "restored toast");
});

test("a failed restore reports the error and leaves the bookmark deleted", async () => {
  resetServer([row({ id: 11, label: "keep me" }), row({ id: 12, label: "drop me" })]);
  await renderBookmarks(mount());
  click(deleteBtn(feedRows()[1]));
  await waitFor(() => calls.some((c) => c.method === "DELETE"), "delete request");
  const undo = await waitFor(() => document.querySelector(".toast-action"), "undo action");

  server.failCreate = true;
  click(undo);
  await waitFor(() => /restore failed/.test(toastText()), "restore error toast");
  assert.deepEqual(server.rows.map((r) => r.id), [11], "the bookmark stays deleted");
  assert.deepEqual(labels(), ["keep me"], "the deleted row is neither re-added nor duplicated");
});

test("the filter lives in the URL and comes back with the route", async () => {
  resetServer([
    row({ id: 1, kind: "highlight", label: "hl one" }),
    row({ id: 2, kind: "place", label: "place one" }),
  ]);
  window.history.replaceState({}, "", "/bookmarks?kind=place");
  await renderBookmarks(mount(), { kind: "place" });

  const chip = (name) => [...document.querySelectorAll(".chip-row .chip")].find((c) => c.textContent === name);
  assert.equal(chip("Places").getAttribute("aria-pressed"), "true", "the route's kind is the active chip");
  assert.deepEqual(labels(), ["place one"], "the first page is filtered by the route");

  click(chip("Highlights"));
  assert.equal(window.location.pathname, "/bookmarks");
  assert.equal(new URLSearchParams(window.location.search).get("kind"), "highlight", "the chip writes the URL in place");
  await waitFor(() => labels().join() === "hl one", "the highlight rows");

  click(chip("All"));
  assert.equal(window.location.search, "", "All drops the parameter");
  await waitFor(() => labels().length === 2, "the unfiltered rows");

  window.history.replaceState({}, "", "/");
});

test("a filter tapped mid-load wins over the stale response", async () => {
  resetServer([
    row({ id: 1, kind: "highlight", label: "hl one" }),
    row({ id: 2, kind: "place", label: "place one" }),
  ]);
  server.defer = (n) => n >= 2; // the initial page lands; filter fetches are held
  await renderBookmarks(mount());
  assert.deepEqual(labels().sort(), ["hl one", "place one"], "the unfiltered feed loads first");

  const chip = (name) => [...document.querySelectorAll(".chip-row .chip")].find((c) => c.textContent === name);
  click(chip("Highlights"));
  click(chip("Places"));

  await waitFor(() => deferred.length >= 1, "the first filter request is in flight");
  // Resolve the newest held request first. A feed with no guard has both
  // requests in flight, so this paints Places and the older Highlights answer
  // then overwrites it; a guarded feed settles the held page, discards it, and
  // only then asks for Places.
  resolveDeferred(true);
  await waitFor(() => deferred.length >= 1, "the winning filter is fetched");
  resolveDeferred(true);
  await waitFor(() => feedRows().length === 1, "one filtered row");
  assert.deepEqual(labels(), ["place one"], "the chip that won is the one painted");
});

test("a double-tapped Load more fetches one page, not two", async () => {
  // Six rows, two per page, so the second page is not the last one: a stolen
  // second fetch would append page one under a live cursor and duplicate it
  // instead of replacing an exhausted list.
  resetServer([1, 2, 3, 4, 5, 6].map((n) => row({ id: 10 + n, label: `row ${n}` })));
  server.pageSize = 2;
  await renderBookmarks(mount());
  assert.deepEqual(labels(), ["row 1", "row 2"]);

  const more = document.querySelector(".load-more button");
  click(more);
  click(more); // the second tap lands while the first request is on the wire
  await waitFor(() => feedRows().length >= 4, "the next page appended");
  assert.equal(calls.filter((c) => c.method === "GET").length, 2, "one page request, not two");
  assert.deepEqual(labels(), ["row 1", "row 2", "row 3", "row 4"], "no duplicated rows");
});

test("a failed Load more keeps the loaded rows and offers Retry", async () => {
  resetServer([1, 2, 3, 4, 5].map((n) => row({ id: 20 + n, label: `row ${n}` })));
  server.pageSize = 2;
  server.failPage = ({ cursor }) => Boolean(cursor);
  await renderBookmarks(mount());
  assert.deepEqual(labels(), ["row 1", "row 2"], "the first page renders");
  assert.deepEqual(pageButtons(), ["Load more"]);

  click(document.querySelector(".load-more button"));
  await waitFor(() => calls.filter((c) => c.method === "GET").length === 2, "page 2 request");
  assert.equal(calls.filter((c) => c.method === "GET")[1].path.includes("cursor=2"), true, "appended with a cursor");

  // Judge the DOM only once the failure has been handled — the empty state and
  // the toast are the two ways it can land, and the first is the bug.
  await waitFor(() => document.querySelector(".empty") || /feed unavailable/.test(toastText()), "page 2 failure handled");
  assert.deepEqual(labels(), ["row 1", "row 2"], "a failed append must not wipe the rows already on screen");
  assert.equal(document.querySelector(".empty"), null, "no empty state over a populated feed");
  assert.match(toastText(), /feed unavailable/);
  assert.equal(document.querySelector("#toast-region .toast").getAttribute("role"), "alert", "the failure is announced");
  assert.deepEqual(pageButtons(), ["Retry"]);

  server.failPage = () => false;
  click(document.querySelector(".load-more button"));
  await waitFor(() => feedRows().length === 4, "rows after retry");
  assert.deepEqual(labels(), ["row 1", "row 2", "row 3", "row 4"], "retry appends the page it lost");
  assert.deepEqual(pageButtons(), ["Load more"], "pagination resumes from the same cursor");
});

test("a failed initial load still answers with the error empty state", async () => {
  resetServer([row({ id: 31 })]);
  server.failPage = () => true;
  await renderBookmarks(mount());

  const empty = document.querySelector(".empty");
  assert.ok(empty, "the feed shows an empty state");
  assert.match(empty.textContent, /Could not load bookmarks/);
  assert.match(empty.textContent, /feed unavailable/);
  assert.equal(feedRows().length, 0);

  const retry = empty.querySelector(".empty-action button");
  assert.equal(retry.textContent, "Retry", "the dead end offers a way back");
  server.failPage = () => false;
  click(retry);
  await waitFor(() => feedRows().length === 1, "the retried feed loads");
  assert.deepEqual(labels(), ["bookmark 31"]);
});

test("an empty feed shows the no-bookmarks empty state, not an error", async () => {
  resetServer([]);
  await renderBookmarks(mount());
  assert.match(document.querySelector(".empty")?.textContent ?? "", /No bookmarks yet/);
  assert.equal(document.querySelector(".toast"), null, "an empty feed is not a failure");
});

test("typing a query debounces into a q filter and mirrors it in the URL", async () => {
  resetServer([
    row({ id: 1, kind: "highlight", label: "alpha note" }),
    row({ id: 2, kind: "highlight", label: "beta note", note: "about the harbor" }),
    row({ id: 3, kind: "place", label: "gamma", quote_exact: "the harbor at dawn" }),
  ]);
  window.history.replaceState({}, "", "/bookmarks");
  await renderBookmarks(mount());
  assert.deepEqual(labels(), ["alpha note", "beta note", "gamma"]);

  const input = document.querySelector('input[type="search"]');
  assert.ok(input, "the feed has a search field");
  input.value = "HARBOR";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitFor(() => calls.some((c) => c.method === "GET" && /q=HARBOR/.test(c.path)), "query fetch");
  assert.equal(new URLSearchParams(window.location.search).get("q"), "HARBOR", "the query is mirrored in the URL");
  await waitFor(() => labels().length === 2, "filtered rows");
  assert.deepEqual(labels(), ["beta note", "gamma"], "label, note and quote all match");

  const chip = (name) => [...document.querySelectorAll(".chip-row .chip")].find((c) => c.textContent === name);
  click(chip("Highlights"));
  await waitFor(() => labels().length === 1, "query + kind fetch");
  assert.deepEqual(labels(), ["beta note"], "the query combines with the kind chip");
  const lastGet = calls.filter((c) => c.method === "GET").at(-1);
  assert.match(lastGet.path, /q=HARBOR/);
  assert.match(lastGet.path, /kind=highlight/);
  const params = new URLSearchParams(window.location.search);
  assert.equal(params.get("q"), "HARBOR");
  assert.equal(params.get("kind"), "highlight");
  window.history.replaceState({}, "", "/");
});

test("a q in the URL restores the search field and filter on mount", async () => {
  resetServer([
    row({ id: 1, label: "alpha note" }),
    row({ id: 2, label: "beta note", note: "about the harbor" }),
  ]);
  window.history.replaceState({}, "", "/bookmarks?q=harbor");
  await renderBookmarks(mount());
  assert.equal(document.querySelector('input[type="search"]').value, "harbor");
  assert.deepEqual(labels(), ["beta note"]);
  window.history.replaceState({}, "", "/");
});

test("a stale search response answered after a newer query is discarded", async () => {
  resetServer([
    row({ id: 1, label: "alpha one" }),
    row({ id: 2, label: "beta one", note: "beta" }),
  ]);
  server.defer = (n) => n >= 2; // the initial page lands; query fetches are held
  window.history.replaceState({}, "", "/bookmarks");
  await renderBookmarks(mount());
  assert.deepEqual(labels(), ["alpha one", "beta one"]);
  const input = document.querySelector('input[type="search"]');

  input.value = "alpha";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitFor(() => deferred.length >= 1, "the first query request is in flight");

  input.value = "beta";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitFor(() => new URLSearchParams(window.location.search).get("q") === "beta", "the second query applied");

  // The older alpha answer lands after beta was chosen. A guarded feed drops
  // it and only then asks for beta; an unguarded one paints alpha first.
  resolveDeferred();
  await waitFor(() => deferred.length >= 1, "the winning query is fetched");
  resolveDeferred();
  await waitFor(() => labels().length === 1, "one filtered row");
  assert.deepEqual(labels(), ["beta one"], "the newer query's answer is the one painted");
  window.history.replaceState({}, "", "/");
});

test("Export walks every page of the current filter and downloads Markdown", async () => {
  resetServer([
    row({ id: 1, kind: "highlight", label: "keep one", note: "first", quote_exact: "quote one", color: "rose", created_at: "2026-11-05T10:00:00.000Z", workTitle: "Alpha", chapterTitle: "Ch 1" }),
    row({ id: 2, kind: "highlight", label: "keep two", note: "second", quote_exact: "quote two", color: "sky", created_at: "2026-11-04T10:00:00.000Z", workTitle: "Alpha", chapterTitle: "Ch 1" }),
    row({ id: 3, kind: "highlight", label: "keep three", note: "third", quote_exact: "quote three", color: "green", created_at: "2026-11-03T10:00:00.000Z", workTitle: "Alpha", chapterTitle: "Ch 2" }),
    row({ id: 4, kind: "highlight", label: "keep four", note: "fourth", quote_exact: "quote four", color: "amber", created_at: "2026-11-02T10:00:00.000Z", workTitle: "Beta", chapterTitle: "Start" }),
    row({ id: 5, kind: "highlight", label: "keep five", note: "fifth", quote_exact: "quote five", color: "rose", created_at: "2026-11-01T10:00:00.000Z", workTitle: "Beta", chapterTitle: "Start" }),
    row({ id: 6, kind: "place", label: "keep place", note: "wrong kind", workTitle: "Gamma", chapterTitle: "Other" }),
  ]);
  server.pageSize = 2;
  window.history.replaceState({}, "", "/bookmarks?kind=highlight&q=keep");

  let blob = null;
  let filename = null;
  let href = null;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origClick = dom.window.HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (value) => {
    blob = value;
    return "blob:bookmarks-export";
  };
  URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = function () {
    filename = this.getAttribute("download");
    href = this.getAttribute("href");
  };
  try {
    await renderBookmarks(mount(), { kind: "highlight" });
    assert.deepEqual(labels(), ["keep one", "keep two"], "the first filtered page loads");
    calls.length = 0;

    const exportBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Export");
    assert.ok(exportBtn, "the feed has an Export button");
    click(exportBtn);
    assert.equal(exportBtn.disabled, true, "Export is disabled while it runs");
    await waitFor(() => /Exported 5 bookmarks/.test(toastText()), "export toast");
    assert.equal(exportBtn.disabled, false, "Export is re-enabled afterward");

    const gets = calls.filter((c) => c.method === "GET");
    assert.equal(gets.length, 3, "export walked all three pages");
    for (const c of gets) {
      assert.match(c.path, /q=keep/);
      assert.match(c.path, /kind=highlight/);
    }
    assert.deepEqual(
      gets.map((c) => new URLSearchParams(c.path.split("?")[1]).get("cursor")),
      [null, "2", "4"],
      "each page is fetched with the previous page's cursor",
    );

    assert.equal(href, "blob:bookmarks-export");
    assert.match(filename, /^bookmarks-\d{4}-\d{2}-\d{2}\.md$/);
    const text = await blob.text();
    assert.match(text, /^# Bookmarks/);
    assert.ok(text.indexOf("## Alpha") < text.indexOf("## Beta"), "works are grouped and ordered");
    assert.match(text, /### Ch 1[\s\S]*### Ch 2/);
    assert.match(text, /### Start/);
    assert.match(text, /> quote one/);
    assert.match(text, /\*\*Note:\*\* first/);
    assert.match(text, /\*\*Label:\*\* keep one/);
    assert.match(text, /\*\*Color:\*\* rose/);
    assert.match(text, /\*\*Date:\*\* 2026-11-05/);
    assert.doesNotMatch(text, /keep place/, "only the current filter is exported");
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    dom.window.HTMLAnchorElement.prototype.click = origClick;
    window.history.replaceState({}, "", "/");
  }
});
