/**
 * Home-view load race: a filter chip tapped while a page is in flight must end
 * with a grid fetched under the NEW filters (the stale response is dropped and a
 * fresh request runs once the in-flight one settles), successive taps must
 * coalesce onto one fetch of the final state, and `destroy()` must tear the
 * infinite-scroll observer down with the view.
 *
 * Kept separate from ui.test.js because the race needs a deferred-fetch harness
 * owning the module-level fixture state.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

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

/** jsdom ships no IntersectionObserver, so ui.test.js never wires the sentinel
 *  up at all. Here it is faked so both the trigger and the teardown are
 *  observable. */
const observers = [];
class FakeIntersectionObserver {
  constructor(callback, options = {}) {
    this.callback = callback;
    this.options = options;
    this.targets = [];
    this.disconnected = false;
    observers.push(this);
  }
  observe(target) {
    this.targets.push(target);
  }
  unobserve(target) {
    this.targets = this.targets.filter((t) => t !== target);
  }
  disconnect() {
    this.disconnected = true;
    this.targets = [];
  }
  takeRecords() {
    return [];
  }
  /** Test hook: report every observed target as intersecting (or not). */
  fire(isIntersecting = true) {
    this.callback(this.targets.map((target) => ({ isIntersecting, target })), this);
  }
}
dom.window.IntersectionObserver = FakeIntersectionObserver;
// The view constructs the bare global, which resolves in Node's realm, while the
// feature guard checks `window`; both must see the fake.
globalThis.IntersectionObserver = FakeIntersectionObserver;

/** A catalog item shaped like the Worker's `/api/works` answer. */
function work(slug, title, extra = {}) {
  return {
    id: slug.length,
    slug,
    title,
    author: "A. Writer",
    kind: "novel",
    status: "completed",
    summary: "",
    coverUrl: null,
    wordCountTotal: 1000,
    chapterCount: 3,
    tags: ["fantasy"],
    favorite: false,
    progress: null,
    ...extra,
  };
}

/**
 * Every grid request parks on a deferred so the test controls when — and with
 * what — it answers. The continue-reading and favorites-shelf reads answer
 * instantly and empty: `renderHome` awaits them together with the first page, so
 * only the grid may stay pending. They are the `limit=8` reads; the grid always
 * asks for `sort=updated&limit=24`.
 */
const gridRequests = [];

function resetFixtures() {
  gridRequests.length = 0;
  observers.length = 0;
  localStorage.clear();
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  history.replaceState({}, "", "/");
}

function respond(data, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
  );
}

function mockFetch(input, init = {}) {
  const raw = typeof input === "string" ? input : input.url;
  const url = new URL(raw, "https://library.test");
  const params = url.searchParams;

  if (url.pathname === "/api/taxonomy") return respond({ tags: [{ name: "fantasy", count: 1 }], collections: [] });
  if (url.pathname === "/api/works" && params.get("limit") === "8") return respond({ items: [], nextCursor: null });

  if (url.pathname === "/api/works") {
    let settle;
    const gate = new Promise((resolve) => {
      settle = resolve;
    });
    const entry = {
      path: url.pathname + url.search,
      params,
      answered: false,
      respond(payload, status = 200) {
        entry.answered = true;
        settle({ payload, status });
      },
    };
    gridRequests.push(entry);
    return gate.then(({ payload, status }) => respond(payload, status));
  }

  return respond({ error: { code: "not_found", message: `unmocked ${url.pathname}${url.search}` } }, 404);
}

globalThis.fetch = mockFetch;

const { loadPrefs } = await import("../../src/ui/lib/prefs.js");
const { renderHome } = await import("../../src/ui/views/home.js");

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 40));

/** The grid cells' titles. The favorites shelf and continue strip answer empty
 *  above, so every `.work-cell` on the page is a grid cell. */
function gridTitles() {
  return [...document.querySelectorAll(".library-grid .work-cell .w-title")].map((n) => n.textContent);
}

function chip(groupLabel, labelText) {
  const group = document.querySelector(`.chip-row[aria-label="${groupLabel}"]`);
  assert.ok(group, `the ${groupLabel} row is rendered`);
  const found = [...group.querySelectorAll(".chip")].find((c) => c.textContent.trim() === labelText);
  assert.ok(found, `${groupLabel} row has a "${labelText}" chip`);
  return found;
}

function render() {
  return renderHome(document.querySelector("#app"), { prefs: loadPrefs(), savePrefs: () => {} });
}

/** A parked deferred must fail the test, never hang the runner. */
const T = { timeout: 8000 };

test("a chip tapped mid-load refetches with the new filters and drops the stale page", T, async () => {
  resetFixtures();
  const home = render();

  // The first page is still in flight, drawn as skeletons.
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  assert.equal(gridRequests[0].params.get("kind"), null, "the initial page is unfiltered");
  assert.deepEqual(gridTitles(), []);

  chip("Filter by kind", "Novels").click();

  // The stale page has not answered yet, so nothing new may be on screen and no
  // second request may have been issued behind it.
  assert.equal(gridRequests.length, 1, "the queued reload waits for the in-flight page");
  assert.deepEqual(gridTitles(), [], "the chip shows skeletons, not the previous page");

  gridRequests[0].respond({ items: [work("stale", "Stale Response")], nextCursor: null });
  await waitFor(() => gridRequests.length === 2, 3000, "reload request for the new filters");
  const reload = gridRequests[1];
  assert.equal(reload.params.get("kind"), "novel", "the reload carries the tapped kind");
  assert.equal(reload.params.get("cursor"), null, "the reload restarts at the first page");
  assert.deepEqual(gridTitles(), [], "the stale response never reaches the grid");

  reload.respond({ items: [work("novel-one", "Novel One")], nextCursor: null });
  // The owed reload is its own chain, so it outlives `renderHome`'s await.
  await waitFor(() => gridTitles().length === 1, 3000, "filtered page rendered");
  await home;
  assert.deepEqual(gridTitles(), ["Novel One"], "the grid shows the new-filter page");
  assert.equal(gridRequests.length, 2, "one stale page, one page for the new filters");
});

test("successive chip taps coalesce into a single fetch of the final state", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");

  chip("Filter by kind", "Novels").click();
  chip("Filter by kind", "Articles").click();
  chip("Filter by status", "Ongoing").click();
  assert.equal(gridRequests.length, 1, "no fetch per tap while a page is in flight");

  gridRequests[0].respond({ items: [work("stale", "Stale Response")], nextCursor: "cursor-a" });
  await waitFor(() => gridRequests.length === 2, 3000, "coalesced reload");
  assert.equal(gridRequests[1].params.get("kind"), "article", "the fetch uses the last kind tapped");
  assert.equal(gridRequests[1].params.get("status"), "ongoing", "and the last status tapped");
  assert.equal(gridRequests[1].params.get("cursor"), null, "the queued reload restarts pagination");

  gridRequests[1].respond({ items: [work("article-one", "Article One")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "coalesced page rendered");
  await home;
  assert.deepEqual(gridTitles(), ["Article One"]);
  assert.equal(gridRequests.length, 2, "three taps, one extra fetch");
});

test("the first page renders and the Load more button appends the next one", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({ items: [work("one", "One")], nextCursor: "cursor-1" });
  await home;
  assert.deepEqual(gridTitles(), ["One"]);

  const more = [...document.querySelectorAll(".load-more .btn")].find((b) => b.textContent.trim() === "Load more");
  assert.ok(more, "an unfinished page offers Load more");
  more.click();
  await waitFor(() => gridRequests.length === 2, 3000, "load-more request");
  assert.equal(gridRequests[1].params.get("cursor"), "cursor-1", "the next page asks for the cursor");
  gridRequests[1].respond({ items: [work("two", "Two")], nextCursor: null });
  await waitFor(() => gridTitles().length === 2, 3000, "second page rendered");
  assert.deepEqual(gridTitles(), ["One", "Two"], "pages append instead of replacing");
  assert.equal(document.querySelectorAll(".load-more .btn").length, 0, "the finished list drops the button");
});

test("Load more appends cards in place and a filter change replaces the grid", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({ items: [work("one", "One"), work("one-b", "One B")], nextCursor: "cursor-1" });
  await home;
  assert.deepEqual(gridTitles(), ["One", "One B"]);

  const oldCards = [...document.querySelectorAll(".library-grid .work-cell")];
  assert.equal(oldCards.length, 2, "page one rendered its two cards");
  const [firstCard, secondCard] = oldCards;

  const more = [...document.querySelectorAll(".load-more .btn")].find((b) => b.textContent.trim() === "Load more");
  assert.ok(more, "an unfinished list offers Load more");
  more.click();
  await waitFor(() => gridRequests.length === 2, 3000, "second page request");
  gridRequests[1].respond({ items: [work("two", "Two")], nextCursor: null });
  await waitFor(() => gridTitles().length === 3, 3000, "second page appended");

  const cardsAfter = [...document.querySelectorAll(".library-grid .work-cell")];
  assert.equal(cardsAfter.length, 3, "the grid holds page one plus page two");
  assert.equal(cardsAfter[0], firstCard, "page-one card is the same DOM node");
  assert.equal(cardsAfter[1], secondCard, "the rest of page one survives too");
  assert.deepEqual(gridTitles(), ["One", "One B", "Two"], "new page appended after old ones");

  chip("Filter by kind", "Novels").click();
  await waitFor(() => gridRequests.length === 3, 3000, "filtered reload request");
  assert.equal(gridRequests[2].params.get("cursor"), null, "filter change restarts pagination");
  gridRequests[2].respond({ items: [work("novel", "Novel One")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "filtered grid");
  assert.deepEqual(gridTitles(), ["Novel One"]);
  assert.equal(firstCard.isConnected, false, "the old page-one card was replaced");
  assert.equal(secondCard.isConnected, false, "and the rest of the old grid went with it");
  const replaced = document.querySelectorAll(".library-grid .work-cell");
  assert.equal(replaced.length, 1);
  assert.notEqual(replaced[0], firstCard, "the filtered grid was built fresh");
});

test("the scroll sentinel fetches the next page, once per intersection", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  const io = observers.at(-1);
  assert.ok(io && io.targets.length === 1, "the view observes its sentinel");
  gridRequests[0].respond({ items: [work("one", "One")], nextCursor: "cursor-1" });
  await home;

  io.fire(false);
  await tick();
  assert.equal(gridRequests.length, 1, "an off-screen sentinel fetches nothing");

  io.fire(true);
  await waitFor(() => gridRequests.length === 2, 3000, "sentinel request");
  assert.equal(gridRequests[1].params.get("cursor"), "cursor-1");
  gridRequests[1].respond({ items: [work("two", "Two")], nextCursor: null });
  await waitFor(() => gridTitles().length === 2, 3000, "sentinel page rendered");
  assert.deepEqual(gridTitles(), ["One", "Two"]);

  // The list is finished: the sentinel has no next page to ask for.
  await waitFor(() => document.querySelectorAll(".load-more .btn").length === 0, 3000, "button settled");
  const settled = gridRequests.length;
  io.fire(true);
  await tick();
  assert.equal(gridRequests.length, settled, "a done list does not refetch on scroll");
});

test("an in-flight page failing under old filters still retries with the new ones", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");

  chip("Quick filters", "Favorites").click();
  gridRequests[0].respond({ items: [work("stale", "Stale Response")], nextCursor: null });
  await waitFor(() => gridRequests.length === 2, 3000, "favorites reload");
  assert.equal(gridRequests[1].params.get("favorite"), "1", "the favorite filter survives the race");

  gridRequests[1].respond({ error: { code: "boom", message: "server said no" } }, 500);
  await waitFor(() => /Could not load library/.test(document.body.textContent), 3000, "error state");
  assert.match(document.body.textContent, /server said no/);

  const retry = [...document.querySelectorAll(".load-more .btn")].find((b) => b.textContent.trim() === "Retry");
  assert.ok(retry, "the error state offers Retry");
  retry.click();
  await waitFor(() => gridRequests.length === 3, 3000, "retry request");
  assert.equal(gridRequests[2].params.get("favorite"), "1", "retry keeps the selected filters");
  gridRequests[2].respond({ items: [work("starred", "Starred")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "retried page");
  assert.deepEqual(gridTitles(), ["Starred"]);
  await home;
});

test("destroy() disconnects the infinite-scroll observer and stops fetching", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  assert.equal(observers.length, 1, "the view owns exactly one observer");
  const io = observers[0];
  assert.equal(io.disconnected, false);

  // A navigation away while a reload is queued must not keep the machinery running.
  chip("Filter by kind", "Novels").click();
  gridRequests[0].respond({ items: [work("stale", "Stale Response")], nextCursor: null });
  const view = await home;
  assert.equal(typeof view.destroy, "function", "the view exposes destroy()");
  view.destroy();
  assert.equal(io.disconnected, true, "destroy disconnects the observer");
  assert.equal(io.targets.length, 0, "and stops observing the sentinel");

  const before = gridRequests.length;
  io.fire(true);
  await tick();
  assert.equal(gridRequests.length, before, "a destroyed view issues no more requests");
});

test("the sort control refetches in the chosen order and remembers it", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({ items: [work("one", "One")], nextCursor: null });
  await home;

  const select = document.querySelector(".sort-select");
  assert.ok(select, "the shelf offers a sort control");
  assert.equal(select.value, "updated", "the default order is the existing one");
  select.value = "id";
  select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

  await waitFor(() => gridRequests.length === 2, 3000, "sorted request");
  assert.equal(gridRequests[1].params.get("sort"), "id", "the chosen order reaches the API");
  gridRequests[1].respond({ items: [work("old", "Old")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "sorted page");
  assert.deepEqual(gridTitles(), ["Old"]);
  assert.equal(JSON.parse(localStorage.getItem("library.filters.v1")).sort, "id", "the order is remembered");
});

test("a restored shelf repaints its loaded pages without refetching page one", T, async () => {
  resetFixtures();
  const first = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({ items: [work("one", "One")], nextCursor: "cursor-1" });
  const view = await first;
  assert.deepEqual(gridTitles(), ["One"]);

  const more = document.querySelector(".load-more .btn");
  assert.ok(more, "the unfinished list offers Load more");
  more.click();
  await waitFor(() => gridRequests.length === 2, 3000, "second page request");
  gridRequests[1].respond({ items: [work("two", "Two")], nextCursor: null });
  await waitFor(() => gridTitles().length === 2, 3000, "two pages painted");

  view.destroy();
  const before = gridRequests.length;
  const restored = renderHome(document.querySelector("#app"), { prefs: loadPrefs(), restoreShelf: true });
  assert.equal(gridRequests.length, before, "a restored shelf asks for no page");
  assert.deepEqual(gridTitles(), ["One", "Two"], "both pages are back immediately");
  assert.equal(document.querySelectorAll(".library-grid .skeleton").length, 0, "no skeletons over a restored shelf");
  assert.equal(document.querySelectorAll(".load-more .btn").length, 0, "a finished list stays finished");

  const second = await restored;
  second.destroy();
});

function shelfSearchInput() {
  const input = document.querySelector(".searchbar input");
  assert.ok(input, "the shelf renders a search input");
  return input;
}

function typeQuery(value) {
  const input = shelfSearchInput();
  input.value = value;
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

test("initialQuery seeds both the search box and the q filter on mount", T, async () => {
  resetFixtures();
  const home = renderHome(document.querySelector("#app"), {
    prefs: loadPrefs(),
    savePrefs: () => {},
    initialQuery: "alp",
  });
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  assert.equal(shelfSearchInput().value, "alp", "the route query fills the input");
  assert.equal(gridRequests[0].params.get("q"), "alp", "and filters the first page");
  gridRequests[0].respond({ items: [work("alpha", "Alpha Story")], nextCursor: null });
  const view = await home;
  assert.deepEqual(gridTitles(), ["Alpha Story"]);
  view.destroy();
});

test("typing in the shelf search debounces, sends q, and narrows the grid", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({
    items: [work("alpha", "Alpha Story"), work("beta", "Beta Story")],
    nextCursor: null,
  });
  await home;
  assert.deepEqual(gridTitles(), ["Alpha Story", "Beta Story"]);

  typeQuery("alp");
  assert.equal(gridRequests.length, 1, "typing within the debounce window sends nothing yet");
  await waitFor(() => gridRequests.length === 2, 3000, "debounced query request");
  const filtered = gridRequests[1];
  assert.equal(filtered.params.get("q"), "alp", "the typed text reaches the API as q");
  assert.equal(filtered.params.get("cursor"), null, "filtering restarts at the first page");
  assert.equal(JSON.parse(localStorage.getItem("library.filters.v1")).q, "alp", "the query persists with the filters");
  filtered.respond({ items: [work("alpha", "Alpha Story")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "narrowed grid");
  assert.deepEqual(gridTitles(), ["Alpha Story"], "only the matching work remains");
  (await home).destroy();
});

test("clearing the shelf search restores the unfiltered list", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({
    items: [work("alpha", "Alpha Story"), work("beta", "Beta Story")],
    nextCursor: null,
  });
  await home;

  typeQuery("alp");
  await waitFor(() => gridRequests.length === 2, 3000, "debounced query request");
  gridRequests[1].respond({ items: [work("alpha", "Alpha Story")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "filtered grid");

  const clear = document.querySelector(".searchbar .search-clear");
  assert.ok(clear, "the search bar offers a clear control");
  assert.equal(clear.classList.contains("hide"), false, "it is visible while a query is typed");
  clear.click();
  assert.equal(shelfSearchInput().value, "", "clearing empties the input");
  await waitFor(() => gridRequests.length === 3, 3000, "unfiltered reload");
  assert.equal(gridRequests[2].params.get("q"), null, "clearing drops q from the API call");
  gridRequests[2].respond({
    items: [work("alpha", "Alpha Story"), work("beta", "Beta Story")],
    nextCursor: null,
  });
  await waitFor(() => gridTitles().length === 2, 3000, "unfiltered grid");
  assert.deepEqual(gridTitles(), ["Alpha Story", "Beta Story"], "the whole shelf is back");
  assert.equal(JSON.parse(localStorage.getItem("library.filters.v1")).q, "", "the cleared query is persisted");
  assert.equal(clear.classList.contains("hide"), true, "the clear control hides on an empty input");
  (await home).destroy();
});

test("a stale page answered after a newer q is discarded", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({
    items: [work("alpha", "Alpha Story"), work("beta", "Beta Story")],
    nextCursor: null,
  });
  await home;

  typeQuery("a");
  await waitFor(() => gridRequests.length === 2, 3000, "first query request");
  const stale = gridRequests[1];
  assert.equal(stale.params.get("q"), "a");

  typeQuery("alp");
  // Wait past the debounce so the reload for the newer query is queued behind
  // the request still in flight.
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(gridRequests.length, 2, "the newer query waits for the in-flight page");

  stale.respond({ items: [work("stale", "Stale Alpha")], nextCursor: "cursor-stale" });
  await waitFor(() => gridRequests.length === 3, 3000, "reload for the newer query");
  assert.equal(gridRequests[2].params.get("q"), "alp", "the queued reload carries the newest query");
  assert.deepEqual(gridTitles(), [], "the stale page never paints");
  gridRequests[2].respond({ items: [work("alpha", "Alpha Story")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "newest query page rendered");
  assert.deepEqual(gridTitles(), ["Alpha Story"]);
  (await home).destroy();
});

test("the shelf query lives in the URL and drives the filtered hint", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({ items: [work("one", "One")], nextCursor: null });
  const view = await home;

  const hint = document.querySelector(".search-hint");
  assert.ok(hint, "the search bar carries a filter hint");
  assert.equal(hint.classList.contains("hide"), true, "the hint stays hidden without a query");
  assert.equal(new URLSearchParams(location.search).get("q"), null, "the initial URL has no q");

  typeQuery("alp");
  await waitFor(() => gridRequests.length === 2, 3000, "debounced query request");
  assert.equal(new URLSearchParams(location.search).get("q"), "alp", "typing writes q into the URL");
  assert.equal(hint.classList.contains("hide"), false, "a query shows the filtered hint");
  assert.match(hint.textContent, /Enter/, "the hint mentions Enter full-text search");
  gridRequests[1].respond({ items: [work("alpha", "Alpha Story")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "filtered grid rendered");

  typeQuery("");
  await waitFor(() => gridRequests.length === 3, 3000, "cleared query reload");
  assert.equal(new URLSearchParams(location.search).get("q"), null, "clearing removes q from the URL");
  assert.equal(hint.classList.contains("hide"), true, "clearing hides the hint");
  assert.equal(JSON.parse(localStorage.getItem("library.filters.v1")).q, "", "clearing persists an empty q");
  gridRequests[2].respond({ items: [work("one", "One")], nextCursor: null });
  await waitFor(() => gridTitles().length === 1, 3000, "unfiltered grid rendered");
  view.destroy();
});

test("Enter in the shelf search opens full-text search and cancels the pending filter", T, async () => {
  resetFixtures();
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  gridRequests[0].respond({ items: [work("one", "One")], nextCursor: null });
  const view = await home;

  typeQuery("dune");
  const form = document.querySelector(".searchbar");
  assert.ok(form, "the shelf renders its search form");
  form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  assert.equal(location.pathname, "/search", "submit navigates to the search view");
  assert.equal(new URLSearchParams(location.search).get("q"), "dune", "carrying the typed query");

  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(gridRequests.length, 1, "submit cancels the debounced shelf refetch");
  view.destroy();
});

test("a saved q seeds the search box, hint and first request", T, async () => {
  resetFixtures();
  localStorage.setItem("library.filters.v1", JSON.stringify({ q: "saved" }));
  const home = render();
  await waitFor(() => gridRequests.length === 1, 3000, "first page request");
  assert.equal(shelfSearchInput().value, "saved", "the saved query fills the search box");
  assert.equal(gridRequests[0].params.get("q"), "saved", "and filters the first page");
  assert.equal(document.querySelector(".search-hint").classList.contains("hide"), false, "the hint is shown");
  gridRequests[0].respond({ items: [work("s", "Saved Work")], nextCursor: null });
  const view = await home;
  assert.deepEqual(gridTitles(), ["Saved Work"]);
  view.destroy();
});
