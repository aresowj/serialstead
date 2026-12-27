/**
 * Search view races.
 *
 * `src/ui/views/search.js` debounces the input by 320ms and issues one
 * `/api/search` at a time. The suite here holds every response open with a
 * deferred promise so the interleavings are deterministic: what the user types
 * while a request is in flight must still run once that request settles, and a
 * response the user has moved past must never reach the DOM.
 *
 * The happy paths (single query, status line, empty state, deep link,
 * "Load more") are kept here too as guards: the race fix may not cost them.
 *
 * jsdom harness: same globals as the top of tests/worker/ui.test.js (which
 * owns the broad view smoke tests), with `src/ui` imported after them.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const ORIGIN = "https://library.test";
/** The view's debounce is 320ms; these sleeps outlast it. */
const TYPE_WAIT = 420;
/** Long enough for the deferred response's promise chain to run. */
const SETTLE_WAIT = 25;

const dom = new JSDOM(`<!doctype html><html><head></head><body></body></html>`, {
  url: `${ORIGIN}/search`,
  pretendToBeVisual: true,
});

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
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
dom.window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });

/** Every `/api/search` made since the last `mount()`, in request order. */
const requests = [];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const path = new URL(url, ORIGIN).pathname + new URL(url, ORIGIN).search;
  if (!path.startsWith("/api/search")) {
    return Promise.resolve(json({ error: { code: "not_found", message: `unmocked ${path}` } }, 404));
  }
  const params = new URL(path, ORIGIN).searchParams;
  // The answer is a deferred: only the test decides when (and how) it lands.
  return new Promise((resolve) => {
    requests.push({
      q: params.get("q"),
      cursor: params.get("cursor"),
      answer: (payload) => resolve(json({ items: [], nextCursor: null, ...payload })),
      fail: (message = "search exploded") => resolve(json({ error: { code: "boom", message } }, 500)),
    });
  });
};

const { renderSearch } = await import("../../src/ui/views/search.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(SETTLE_WAIT);

/** Shaped like the Worker's answer; the titles carry their query so a stale
 *  response is unmistakable in the rendered list. */
const hit = (q, n) => ({
  workSlug: `work-${q}`,
  workTitle: `Work ${q}`,
  chapterSlug: `ch-${q}-${n}`,
  chapterTitle: `Chapter ${q} ${n}`,
  snippet: `text about ${q}`,
});
/** One `/api/search` answer: `count` chapters numbered from `first`. */
const page = (q, count, nextCursor = null, first = 1) => ({
  items: Array.from({ length: count }, (_, i) => hit(q, first + i)),
  nextCursor,
});

/** Fresh DOM + view; returns the `renderSearch` promise (its cleanup). */
function mount(options = {}) {
  document.body.innerHTML = `<div id="app"></div>`;
  requests.length = 0;
  return renderSearch(document.querySelector("#app"), options);
}

function type(value) {
  const input = document.querySelector('input[type="search"]');
  assert.ok(input, "the search input is rendered");
  input.value = value;
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

const hitTitles = () => [...document.querySelectorAll(".search-hit .sh-title")].map((n) => n.textContent);
const hitHrefs = () => [...document.querySelectorAll(".search-hit")].map((n) => n.getAttribute("href"));
const statusLine = () => document.querySelector(".page-sub").textContent;
const emptyTitle = () => document.querySelector(".empty h3")?.textContent ?? null;
const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
const loadMoreButton = () => document.querySelector(".load-more button") ?? null;

test("a query typed while a search is in flight runs when it settles", async () => {
  const cleanup = await mount();

  type("one");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1, "typing starts one search");
  assert.equal(requests[0].q, "one");

  // The in-flight window: the second query must be queued, not dropped.
  type("two");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1, "no second request while the first is pending");

  requests[0].answer(page("one", 1));
  await settle();
  assert.equal(requests.length, 2, "the queued query runs as soon as the in-flight one settles");
  assert.equal(requests[1].q, "two");
  assert.equal(requests[1].cursor, null, "a queued query is a fresh search, not a page");

  requests[1].answer(page("two", 2));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter two 1", "Chapter two 2"], "the newest query owns the results");
  assert.equal(statusLine(), "2 chapters matched");
  cleanup();
});

test("intermediate queries coalesce into the newest one", async () => {
  const cleanup = await mount();

  type("one");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1);
  type("two");
  type("three");
  type("four");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1, "still only the first request in flight");

  requests[0].answer(page("one", 1));
  await settle();
  assert.equal(requests.length, 2, "one follow-up request, not one per keystroke");
  assert.equal(requests[1].q, "four", "only the newest pending query matters");

  requests[1].answer(page("four", 1));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter four 1"]);
  cleanup();
});

test("a superseded response never touches the results, status, or empty state", async () => {
  const cleanup = await mount();

  type("one");
  await sleep(TYPE_WAIT);
  type("two");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1);
  assert.ok(document.querySelector(".skeleton"), "the fresh search shows its skeleton");

  requests[0].answer(page("one", 3));
  await settle();
  assert.deepEqual(hitTitles(), [], "the stale page is discarded, not painted");
  assert.notEqual(emptyTitle(), "No matches", "a stale answer cannot invent an empty state");
  assert.doesNotMatch(statusLine(), /3 chapters/, "the stale count never reaches the status line");

  assert.equal(requests.length, 2, "the queued query still ran");
  assert.equal(requests[1].q, "two");
  requests[1].answer(page("two", 1));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter two 1"]);
  assert.equal(statusLine(), "1 chapter matched");
  cleanup();
});

test("a superseded failure does not replace the results with an error state", async () => {
  const cleanup = await mount();

  type("one");
  await sleep(TYPE_WAIT);
  type("two");
  await sleep(TYPE_WAIT);

  requests[0].fail("offline — this text is not cached on this device yet");
  await settle();
  assert.notEqual(emptyTitle(), "Search failed", "the abandoned query cannot show its error");

  requests[1].answer(page("two", 1));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter two 1"]);
  assert.equal(emptyTitle(), null);
  cleanup();
});

test("clearing the input while a search is in flight abandons that search", async () => {
  const cleanup = await mount();

  type("one");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1);

  type("");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 1, "an empty query asks for nothing");
  assert.equal(statusLine(), "Type to search across every active chapter.");

  requests[0].answer(page("one", 2));
  await settle();
  assert.deepEqual(hitTitles(), [], "the abandoned response does not come back");
  assert.equal(statusLine(), "Type to search across every active chapter.");
  cleanup();
});

test("a single query and load-more still work end to end", async () => {
  const view = mount({ initialQuery: "one" });
  await settle();
  assert.equal(requests.length, 1, "the ?q= deep link searches on mount");
  assert.equal(requests[0].q, "one");

  requests[0].answer(page("one", 2, "cursor-2"));
  // `renderSearch` awaits the deep-link search, so this also proves the DOM is
  // painted before the assertions run.
  const cleanup = await view;
  assert.deepEqual(hitTitles(), ["Chapter one 1", "Chapter one 2"]);
  assert.equal(statusLine(), "2+ chapters matched", "a next cursor is promised as `+`");
  assert.ok(document.querySelector(".skeleton") === null, "the skeleton is replaced");
  assert.deepEqual(hitHrefs(), ["/w/work-one/ch-one-1?q=one", "/w/work-one/ch-one-2?q=one"]);

  const more = loadMoreButton();
  assert.ok(more, "a next cursor renders the Load more button");
  click(more);
  await settle();
  assert.equal(requests.length, 2, "load-more fetches the next page");
  assert.equal(requests[1].q, "one");
  assert.equal(requests[1].cursor, "cursor-2");

  requests[1].answer(page("one", 1, "cursor-3", 3));
  await settle();
  assert.deepEqual(
    hitTitles(),
    ["Chapter one 1", "Chapter one 2", "Chapter one 3"],
    "the next page appends to the first",
  );
  assert.ok(loadMoreButton(), "there is a button again for the new cursor");
  assert.equal(statusLine(), "2+ chapters matched", "an append does not rewrite the count");

  cleanup();
});

test("a search with no matches still shows the empty state", async () => {
  const view = mount({ initialQuery: "zzz" });
  await settle();
  requests[0].answer({ items: [], nextCursor: null });
  const cleanup = await view;
  assert.equal(emptyTitle(), "No matches");
  assert.equal(statusLine(), "");
  assert.equal(loadMoreButton(), null);
  cleanup();
});

test("an append that goes stale is discarded and cannot clobber the cursor", async () => {
  const view = mount({ initialQuery: "one" });
  await settle();
  requests[0].answer(page("one", 2, "cursor-2"));
  const cleanup = await view;
  assert.deepEqual(hitTitles(), ["Chapter one 1", "Chapter one 2"]);

  click(loadMoreButton());
  await settle();
  assert.equal(requests.length, 2);

  // The user moves on to a new query while page 2 is still in flight.
  type("two");
  await sleep(TYPE_WAIT);
  assert.equal(requests.length, 2, "the new query waits behind the in-flight append");

  requests[1].answer(page("one", 2, "cursor-3", 3));
  await settle();
  assert.ok(!hitTitles().includes("Chapter one 3"), "the stale page is not appended");
  assert.ok(document.querySelector(".skeleton"), "the queued query took over the results");

  assert.equal(requests.length, 3, "the queued query ran when the append settled");
  assert.equal(requests[2].q, "two");
  assert.equal(requests[2].cursor, null, "the discarded append left the cursor alone");

  requests[2].answer(page("two", 1));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter two 1"]);
  assert.equal(statusLine(), "1 chapter matched");
  cleanup();
});

test("a failed first search offers Retry and recovers", async () => {
  const view = mount({ initialQuery: "one" });
  await settle();
  requests[0].fail("offline — try again");
  const cleanup = await view;

  const empty = document.querySelector(".empty");
  assert.match(empty.textContent, /Search failed/);
  assert.match(empty.textContent, /offline/);
  const retry = empty.querySelector(".empty-action button");
  assert.equal(retry.textContent, "Retry", "the dead end offers a way back");

  click(retry);
  await settle();
  assert.equal(requests.length, 2, "Retry asks again");
  assert.equal(requests[1].q, "one");
  requests[1].answer(page("one", 1));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter one 1"]);
  assert.equal(emptyTitle(), null);
  cleanup();
});

test("the query that ran is written to the URL, and clearing it drops the parameter", async () => {
  window.history.replaceState({}, "", "/search");
  const cleanup = await mount();

  type("gate");
  await sleep(TYPE_WAIT);
  assert.equal(requests[0].q, "gate");
  assert.equal(
    new URLSearchParams(window.location.search).get("q"),
    "gate",
    "a result link now carries the address that can restore these results",
  );

  type("gatehouse");
  await sleep(TYPE_WAIT);
  assert.equal(
    new URLSearchParams(window.location.search).get("q"),
    "gatehouse",
    "the debounced URL follows the query, not every keystroke",
  );

  type("");
  await sleep(TYPE_WAIT);
  assert.equal(new URLSearchParams(window.location.search).get("q"), null, "an emptied box drops ?q=");
  cleanup();
});

test("a failed Load more keeps the results and offers Retry on the same cursor", async () => {
  const view = mount({ initialQuery: "one" });
  await settle();
  requests[0].answer(page("one", 2, "cursor-2"));
  const cleanup = await view;
  assert.deepEqual(hitTitles(), ["Chapter one 1", "Chapter one 2"]);

  click(loadMoreButton());
  await settle();
  assert.equal(requests[1].cursor, "cursor-2");
  requests[1].fail("page exploded");
  await settle();

  assert.deepEqual(hitTitles(), ["Chapter one 1", "Chapter one 2"], "the loaded rows survive");
  assert.equal(emptyTitle(), null, "no error state replaces the results");
  assert.match(document.querySelector(".load-more .page-sub").textContent, /page exploded/);
  const retry = loadMoreButton();
  assert.equal(retry.textContent, "Retry");

  click(retry);
  await settle();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].cursor, "cursor-2", "Retry asks for the page that failed");
  requests[2].answer(page("one", 2, null, 3));
  await settle();
  assert.deepEqual(hitTitles(), ["Chapter one 1", "Chapter one 2", "Chapter one 3", "Chapter one 4"]);
  cleanup();
});
