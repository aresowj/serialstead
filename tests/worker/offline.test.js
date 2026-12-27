/**
 * Offline reading support.
 *
 * Three layers are covered here:
 *   - src/ui/lib/queue.js  — the persisted write queue and its replay rules.
 *   - src/ui/lib/api.js    — the network-error hook that feeds it (and what it
 *                            deliberately refuses to defer).
 *   - src/ui/sw.js         — the content-cache policy, run in a VM sandbox with
 *                            a minimal CacheStorage stub.
 *
 * The reader wiring (next-chapter prefetch, offline banner) is exercised in
 * ui.test.js, which owns the jsdom view harness.
 */

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const QUEUE_KEY = "library.offlineQueue.v1";
const ORIGIN = "https://library.test";
const CONTENT_CACHE = "library-content-v1";

// queue.js reads localStorage as a page global, exactly as it does in the PWA.
const dom = new JSDOM(`<!doctype html><html><body></body></html>`, { url: `${ORIGIN}/` });
globalThis.localStorage = dom.window.localStorage;
// Every assertion in this file reads the English chrome, so pin the UI
// locale before any view module is imported. i18n reads its choice at
// import time; production defaults to Simplified Chinese.
globalThis.localStorage.setItem("library.locale.v1", JSON.stringify("en"));

const { enqueue, getQueue, flushQueue, isQueueable, queueOfflineWrite } = await import("../../src/ui/lib/queue.js");
const { api, ApiError } = await import("../../src/ui/lib/api.js");

/** No test may inherit another's pending writes. */
function resetQueue() {
  dom.window.localStorage.removeItem(QUEUE_KEY);
}

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const htmlResponse = (body = "<!doctype html><title>Sign in to Library</title>", status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

/** Replace global fetch with a recording stub; returns the call log. */
function stubFetch(handler) {
  const seen = [];
  globalThis.fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const call = {
      url,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: init.body,
      credentials: init.credentials,
      cache: init.cache,
    };
    seen.push(call);
    return handler(call, seen.length);
  };
  return seen;
}

const networkDown = () => Promise.reject(new TypeError("Failed to fetch"));

// ---------------------------------------------------------------------------
// queue.js
// ---------------------------------------------------------------------------

test("queue: persists {method, path, body, ts} JSON under the v1 key", () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { chapterId: 70, paragraphIndex: 3, scrollRatio: 0.42 });

  const raw = dom.window.localStorage.getItem(QUEUE_KEY);
  assert.ok(raw, "written to localStorage");
  const stored = JSON.parse(raw);
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0], {
    method: "PUT",
    path: "/api/progress/7",
    body: { chapterId: 70, paragraphIndex: 3, scrollRatio: 0.42 },
    ts: stored[0].ts,
  });
  assert.equal(typeof stored[0].ts, "number");
  assert.deepEqual(getQueue(), stored, "read back identical");
});

test("queue: only progress PUTs and bookmark PATCH/DELETE are deferrable", () => {
  assert.equal(isQueueable("PUT", "/api/progress/7"), true);
  assert.equal(isQueueable("PATCH", "/api/bookmarks/12"), true);
  assert.equal(isQueueable("DELETE", "/api/bookmarks/12"), true);
  // Creating a bookmark is never deferred: a highlight the server never saw
  // must not be reported as saved.
  assert.equal(isQueueable("POST", "/api/bookmarks"), false);
  assert.equal(isQueueable("PUT", "/api/progress/"), false);
  assert.equal(isQueueable("PUT", "/api/works/demo/tags"), false);
  assert.equal(isQueueable("PATCH", "/api/works/demo/chapters/70"), false);
  assert.equal(isQueueable("DELETE", "/api/chapters/70"), false);
  assert.equal(isQueueable("GET", "/api/works/demo/chapters/70"), false);

  resetQueue();
  assert.equal(queueOfflineWrite("POST", "/api/bookmarks", { kind: "highlight" }), false);
  assert.equal(queueOfflineWrite("PUT", "/api/progress/7", { scrollRatio: 0.1 }), true);
  assert.deepEqual(getQueue().map((e) => e.path), ["/api/progress/7"]);
});

test("queue: progress coalesces to one entry per path, newest body wins", () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.1 });
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.5 });
  enqueue("PUT", "/api/progress/9", { scrollRatio: 0.9 });
  const q = getQueue();
  assert.deepEqual(q.map((e) => e.path), ["/api/progress/7", "/api/progress/9"]);
  assert.deepEqual(q[0].body, { scrollRatio: 0.5 });
});

test("queue: bookmark edits keep their order and never coalesce", () => {
  resetQueue();
  enqueue("PATCH", "/api/bookmarks/3", { note: "first" });
  enqueue("DELETE", "/api/bookmarks/4");
  enqueue("PATCH", "/api/bookmarks/3", { note: "second" });
  const q = getQueue();
  assert.deepEqual(q.map((e) => `${e.method} ${e.path}`), [
    "PATCH /api/bookmarks/3",
    "DELETE /api/bookmarks/4",
    "PATCH /api/bookmarks/3",
  ]);
  assert.deepEqual(q[2].body, { note: "second" });
  assert.equal(q[1].body, null, "a DELETE is queued without a body");
});

test("queue: corrupt storage reads as empty and is never replayed", async () => {
  const seen = stubFetch(() => Promise.resolve(jsonResponse({ ok: true })));
  dom.window.localStorage.setItem(QUEUE_KEY, "{not json");
  assert.deepEqual(getQueue(), []);
  assert.equal(await flushQueue(), 0);
  dom.window.localStorage.setItem(QUEUE_KEY, JSON.stringify({ method: "PUT", path: "/api/progress/7" }));
  assert.deepEqual(getQueue(), []);
  assert.equal(await flushQueue(), 0);
  assert.equal(seen.length, 0, "nothing is sent for unreadable state");
});

test("queue: flush replays one at a time, oldest first, with api.js credentials", async () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.3 });
  enqueue("PATCH", "/api/bookmarks/3", { note: "n" });
  enqueue("DELETE", "/api/bookmarks/4");

  let inFlight = 0;
  let maxInFlight = 0;
  const seen = stubFetch(async (call) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    return jsonResponse({ ok: true });
  });

  assert.equal(await flushQueue(), 3);
  assert.deepEqual(
    seen.map((c) => `${c.method} ${c.url}`),
    ["PUT /api/progress/7", "PATCH /api/bookmarks/3", "DELETE /api/bookmarks/4"],
  );
  assert.equal(maxInFlight, 1, "entries are replayed sequentially");
  assert.equal(getQueue().length, 0);
  assert.equal(dom.window.localStorage.getItem(QUEUE_KEY), null, "an empty queue leaves no key behind");

  for (const call of seen) {
    assert.equal(call.headers.Accept, "application/json");
    assert.equal(call.credentials, "same-origin");
    assert.equal(call.cache, "no-store");
  }
  assert.equal(seen[0].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(seen[0].body), { scrollRatio: 0.3 });
  assert.equal(seen[2].body, undefined, "a replayed DELETE sends no body");
  assert.equal(seen[2].headers["Content-Type"], undefined);
});

test("queue: last-write-wins survives a coalesce-then-flush", async () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.1 });
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.77 });
  const seen = stubFetch(() => Promise.resolve(jsonResponse({ ok: true })));
  await flushQueue();
  assert.equal(seen.length, 1);
  assert.deepEqual(JSON.parse(seen[0].body), { scrollRatio: 0.77 });
});

test("queue: flush stops at 401 and at 403, keeping every entry", async () => {
  for (const status of [401, 403]) {
    resetQueue();
    enqueue("PUT", "/api/progress/7", { scrollRatio: 0.3 });
    enqueue("PATCH", "/api/bookmarks/3", { note: "n" });
    const seen = stubFetch(() =>
      Promise.resolve(jsonResponse({ error: { code: "unauthorized", message: "sign in again" } }, status)),
    );
    assert.equal(await flushQueue(), 0, `status ${status} sends nothing`);
    assert.equal(seen.length, 1, `status ${status} does not attempt the rest`);
    assert.equal(getQueue().length, 2, `status ${status} discards nothing`);
  }
});

test("queue: flush stops on a network error and keeps what is left", async () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.3 });
  enqueue("PATCH", "/api/bookmarks/3", { note: "n" });
  const seen = stubFetch((call, n) => (n === 1 ? Promise.resolve(jsonResponse({ ok: true })) : networkDown()));
  assert.equal(await flushQueue(), 1, "the write the server accepted is counted");
  assert.equal(seen.length, 2);
  assert.deepEqual(getQueue().map((e) => e.path), ["/api/bookmarks/3"]);
});

test("queue: a dead row (404) is dropped so it cannot wedge the queue", async () => {
  resetQueue();
  enqueue("PATCH", "/api/bookmarks/3", { note: "n" });
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.3 });
  const seen = stubFetch((call) =>
    Promise.resolve(call.url === "/api/bookmarks/3" ? jsonResponse({ error: { code: "not_found" } }, 404) : jsonResponse({ ok: true })),
  );
  assert.equal(await flushQueue(), 1);
  assert.equal(seen.length, 2, "the pass continued past the missing row");
  assert.equal(getQueue().length, 0);
});

test("queue: a 5xx is treated as transient and halts the pass", async () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.3 });
  enqueue("PUT", "/api/progress/9", { scrollRatio: 0.4 });
  const seen = stubFetch(() => Promise.resolve(jsonResponse({ error: { code: "internal_error" } }, 500)));
  assert.equal(await flushQueue(), 0);
  assert.equal(seen.length, 1, "no point hammering a failing origin");
  assert.equal(getQueue().length, 2);
});

test("queue: concurrent flushes do not double-send", async () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.3 });
  let calls = 0;
  stubFetch(async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 10));
    return jsonResponse({ ok: true });
  });
  const results = await Promise.all([flushQueue(), flushQueue()]);
  assert.equal(calls, 1);
  assert.deepEqual(results.sort(), [0, 1]);
  assert.equal(getQueue().length, 0);
});

// ---------------------------------------------------------------------------
// api.js network-error hook
// ---------------------------------------------------------------------------

test("api: an offline progress PUT is acked and queued instead of throwing", async () => {
  resetQueue();
  stubFetch(networkDown);
  const ack = await api.progress(7, { chapterId: 70, paragraphIndex: 2, scrollRatio: 0.5 });
  assert.deepEqual(ack, { ok: true, queued: true });
  const q = getQueue();
  assert.equal(q.length, 1);
  assert.equal(q[0].method, "PUT");
  assert.equal(q[0].path, "/api/progress/7");
  assert.deepEqual(q[0].body, { chapterId: 70, paragraphIndex: 2, scrollRatio: 0.5 });
});

test("api: repeated offline progress writes coalesce to the newest", async () => {
  resetQueue();
  stubFetch(networkDown);
  for (const ratio of [0.1, 0.2, 0.95]) await api.progress(7, { scrollRatio: ratio });
  const q = getQueue();
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].body, { scrollRatio: 0.95 });
});

test("api: offline bookmark edits queue, but creating a highlight throws", async () => {
  resetQueue();
  stubFetch(networkDown);
  assert.deepEqual(await api.patchBookmark(3, { note: "later" }), { ok: true, queued: true });
  assert.deepEqual(await api.deleteBookmark(4), { ok: true, queued: true });
  await assert.rejects(() => api.createBookmark({ workId: 7, kind: "highlight", quoteExact: "x" }), (err) => {
    assert.ok(err instanceof ApiError, "ApiError, so the reader toast path works");
    assert.equal(err.status, 0);
    assert.equal(err.code, "offline");
    assert.match(err.message, /Offline .*highlights need a connection/);
    return true;
  });
  assert.deepEqual(getQueue().map((e) => `${e.method} ${e.path}`), ["PATCH /api/bookmarks/3", "DELETE /api/bookmarks/4"]);
});

test("api: an HTTP error response is never queued — the server did answer", async () => {
  resetQueue();
  stubFetch(() => Promise.resolve(jsonResponse({ error: { code: "internal_error", message: "boom" } }, 500)));
  await assert.rejects(
    () => api.progress(7, { scrollRatio: 0.2 }),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 500);
      assert.equal(err.code, "internal_error");
      return true;
    },
    "a 500 still throws ApiError",
  );
  await assert.rejects(() => api.patchBookmark(3, { note: "x" }), ApiError);
  assert.equal(getQueue().length, 0);
});

test("api: offline reads throw a clear error and touch no queue", async () => {
  resetQueue();
  stubFetch(networkDown);
  await assert.rejects(
    () => api.chapter("demo", "001-start"),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 0);
      assert.equal(err.code, "offline");
      assert.match(err.message, /^Offline /);
      return true;
    },
    "reads surface an offline message, not 'Failed to fetch'",
  );
  assert.equal(getQueue().length, 0);
});

test("api: a non-network rejection (abort) propagates untouched", async () => {
  resetQueue();
  const aborted = new Error("The user aborted a request.");
  aborted.name = "AbortError";
  stubFetch(() => Promise.reject(aborted));
  await assert.rejects(() => api.progress(7, { scrollRatio: 0.2 }), (err) => err === aborted);
  assert.equal(getQueue().length, 0);
});

// ---------------------------------------------------------------------------
// sw.js content cache
// ---------------------------------------------------------------------------

const SW_SRC = readFileSync(path.join(ROOT, "src/ui/sw.js"), "utf8");

/**
 * Run sw.js in a fresh VM with the smallest plausible ServiceWorkerGlobalScope:
 * self/location, a Map-backed CacheStorage, fetch, and the Response/Request
 * classes it constructs.
 */
function loadSw(fetchImpl) {
  const handlers = {};
  const buckets = new Map(); // cache name -> Map(key -> {body, status, statusText, headers})
  const keyOf = (req) => {
    const url = new URL(typeof req === "string" ? req : req.url);
    return url.origin + url.pathname;
  };
  const revive = (entry) =>
    new Response(entry.body, { status: entry.status, statusText: entry.statusText, headers: entry.headers });

  function bucket(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  }

  const caches = {
    async open(name) {
      const map = bucket(name);
      return {
        async put(req, res) {
          const body = await res.clone().text();
          // Cache.put() removes matching entries and appends, so a re-put moves
          // the entry to the back of the eviction order. Map.set() keeps the
          // original position, hence the explicit delete.
          const key = keyOf(req);
          map.delete(key);
          map.set(key, { body, status: res.status, statusText: res.statusText, headers: Object.fromEntries(res.headers.entries()) });
        },
        async match(req) {
          const entry = map.get(keyOf(req));
          return entry ? revive(entry) : undefined;
        },
        async keys() {
          return [...map.keys()].map((key) => new Request(key));
        },
        async delete(req) {
          return map.delete(keyOf(req));
        },
        async addAll(urls) {
          return Promise.all(urls.map(() => undefined));
        },
      };
    },
    async keys() {
      return [...buckets.keys()];
    },
    async delete(name) {
      return buckets.delete(name);
    },
    async match(req) {
      for (const map of buckets.values()) {
        const entry = map.get(keyOf(req));
        if (entry) return revive(entry);
      }
      return undefined;
    },
  };

  const self = {
    addEventListener: (type, fn) => {
      handlers[type] = fn;
    },
    location: { origin: ORIGIN },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };

  vm.runInNewContext(
    SW_SRC,
    { self, caches, fetch: fetchImpl, Request, Response, URL, Headers, console, setTimeout, TextEncoder, TextDecoder },
    { filename: "src/ui/sw.js" },
  );

  return {
    handlers,
    buckets,
    contentKeys: () => [...(buckets.get(CONTENT_CACHE)?.keys() ?? [])],
    /** Dispatch a fetch event; returns {intercepted, res}. */
    async dispatch(urlOrPath, init = {}) {
      const url = urlOrPath.startsWith("/") ? ORIGIN + urlOrPath : urlOrPath;
      const waits = [];
      let responded = null;
      handlers.fetch({
        request: new Request(url, init),
        respondWith: (p) => {
          responded = p;
        },
        waitUntil: (p) => waits.push(p),
      });
      if (!responded) return { intercepted: false };
      const res = await responded;
      await Promise.all(waits.map((w) => Promise.resolve(w).catch(() => {})));
      return { intercepted: true, res };
    },
  };
}

const chapterPath = (n) => `/api/works/demo/chapters/ch${String(n).padStart(3, "0")}`;

test("sw: a 200 JSON chapter is served and stored in the content cache", async () => {
  const payload = { work: { slug: "demo" }, chapter: { slug: "ch001" }, body: "text" };
  let online = true;
  const sw = loadSw(() => (online ? jsonResponse(payload) : networkDown()));

  const first = await sw.dispatch(chapterPath(1));
  assert.ok(first.intercepted, "the chapter route is intercepted");
  assert.equal(first.res.status, 200);
  assert.deepEqual(sw.contentKeys(), [`${ORIGIN}${chapterPath(1)}`]);

  online = false;
  const second = await sw.dispatch(chapterPath(1));
  assert.ok(second.intercepted);
  assert.equal(second.res.status, 200);
  assert.deepEqual(await second.res.json(), payload, "the cached copy answers with no network");
});

test("sw: the work detail route is cached too", async () => {
  const sw = loadSw(() => jsonResponse({ work: { slug: "demo" }, chapters: [] }));
  const res = await sw.dispatch("/api/works/demo");
  assert.ok(res.intercepted);
  assert.deepEqual(sw.contentKeys(), [`${ORIGIN}/api/works/demo`]);
});

test("sw: an Access login page (200 HTML) never enters the content cache", async () => {
  const sw = loadSw(() => htmlResponse());
  const res = await sw.dispatch(chapterPath(1));
  assert.ok(res.intercepted, "the route is still content");
  assert.match(await res.res.text(), /Sign in/, "the page is passed through untouched");
  assert.deepEqual(sw.contentKeys(), [], "HTML is not chapter text");
});

test("sw: a non-JSON 200 still prefers the cached chapter over the login page", async () => {
  let mode = "json";
  const sw = loadSw(() => (mode === "json" ? jsonResponse({ body: "fresh" }) : htmlResponse()));
  await sw.dispatch(chapterPath(2));
  mode = "html";
  const res = await sw.dispatch(chapterPath(2));
  assert.deepEqual(await res.res.json(), { body: "fresh" }, "an expired session must not blank the reader");
});

test("sw: offline with nothing cached answers a JSON 504 the app can surface", async () => {
  const sw = loadSw(() => networkDown());
  const res = await sw.dispatch(chapterPath(9));
  assert.equal(res.res.status, 504);
  assert.match(res.res.headers.get("content-type"), /application\/json/);
  const body = await res.res.json();
  assert.equal(body.error.code, "offline");
  assert.match(body.error.message, /Offline/);
});

test("sw: a 500 falls back to the cached copy, and passes through when uncached", async () => {
  let mode = "ok";
  const sw = loadSw(() => (mode === "ok" ? jsonResponse({ cached: true }) : jsonResponse({ error: { code: "internal_error", message: "boom" } }, 500)));
  await sw.dispatch("/api/works/demo");
  mode = "err";
  const hit = await sw.dispatch("/api/works/demo");
  assert.equal(hit.res.status, 200, "the cached copy wins over an error page");
  assert.deepEqual(await hit.res.json(), { cached: true });
  const miss = await sw.dispatch("/api/works/other");
  assert.equal(miss.res.status, 500, "with nothing cached the server error is honest");
});

test("sw: every other API route goes to the network and is not cached", async () => {
  let hits = 0;
  const sw = loadSw(() => {
    hits += 1;
    return jsonResponse({ items: [] });
  });
  const paths = [
    "/api/works",
    "/api/works?q=demo&limit=20",
    "/api/works/demo/bookmarks",
    "/api/works/demo/chapters",
    "/api/works/demo/chapters/001-start/versions",
    "/api/works/demo/chapters/001-start/versions/3",
    "/api/works/demo/chapters/001-start/split",
    "/api/works/demo/favorite",
    "/api/works/demo/tags",
    "/api/works/demo/cover",
    "/api/works/demo/",
    "/api/works//chapters//x",
    "/api/works/demo/chapters/001-start/extra",
    "/api/bookmarks",
    "/api/bookmarks/12",
    "/api/search?q=x",
    "/api/taxonomy",
    "/api/media/covers/demo.svg",
    "/api/progress/7",
    // the two content shapes, but with a query string
    "/api/works/demo?raw=1",
    "/api/works/demo/chapters/001-start?raw=1",
  ];
  for (const p of paths) {
    const res = await sw.dispatch(p);
    assert.equal(res.intercepted, false, `${p} must not be intercepted`);
  }
  // A different origin, and a non-GET method on a content route.
  assert.equal((await sw.dispatch("https://elsewhere.test/api/works/demo")).intercepted, false, "cross-origin");
  assert.equal((await sw.dispatch(chapterPath(1), { method: "POST" })).intercepted, false, "POST is not a read");
  assert.equal(hits, 0, "nothing was answered by the intercept path");
  assert.deepEqual(sw.contentKeys(), [], "no stray entries in the content cache");
});

test("sw: the content cache holds 60 entries and drops the oldest", async () => {
  const sw = loadSw((req) => jsonResponse({ url: req.url }));
  for (let i = 1; i <= 61; i++) await sw.dispatch(chapterPath(i));

  let keys = sw.contentKeys();
  assert.equal(keys.length, 60, "capped at 60 entries");
  assert.ok(!keys.includes(`${ORIGIN}${chapterPath(1)}`), "the oldest entry is evicted");
  assert.ok(keys.includes(`${ORIGIN}${chapterPath(2)}`), "the second oldest survives");
  assert.ok(keys.includes(`${ORIGIN}${chapterPath(61)}`), "the newest survives");

  // Re-reading a chapter moves it to the back of the eviction order.
  await sw.dispatch(chapterPath(2));
  await sw.dispatch(chapterPath(62));
  keys = sw.contentKeys();
  assert.equal(keys.length, 60);
  assert.ok(keys.includes(`${ORIGIN}${chapterPath(2)}`), "a re-read entry is not the oldest any more");
  assert.ok(!keys.includes(`${ORIGIN}${chapterPath(3)}`), "the next-oldest pays for it instead");
});

test("sw: activate keeps the content cache and drops the rest", async () => {
  const sw = loadSw(() => jsonResponse({ ok: true }));
  await sw.dispatch("/api/works/demo");
  sw.buckets.set("library-shell-v1", new Map());
  sw.buckets.set("library-fonts", new Map());
  sw.buckets.set("library-shell-v0", new Map());
  sw.buckets.set("library-experiment", new Map());

  const waits = [];
  sw.handlers.activate({ waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);

  assert.ok(sw.buckets.has(CONTENT_CACHE), "CONTENT_CACHE must be in the activate keep list");
  assert.equal(sw.contentKeys().length, 1, "and its entries survive");
  assert.ok(sw.buckets.has("library-shell-v1"), "current shell kept");
  assert.ok(sw.buckets.has("library-fonts"), "fonts kept");
  assert.ok(!sw.buckets.has("library-shell-v0"), "stale shell deleted");
  assert.ok(!sw.buckets.has("library-experiment"), "unknown cache deleted");
});
