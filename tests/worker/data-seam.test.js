/**
 * Data-source seam: the Worker backend keeps api.js's behavior, the backend
 * can be swapped, and queue.js replays through the injected transport.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const QUEUE_KEY = "library.offlineQueue.v1";
const dom = new JSDOM(`<!doctype html><html><body></body></html>`, { url: "https://library.test/" });
globalThis.localStorage = dom.window.localStorage;
globalThis.localStorage.setItem("library.locale.v1", JSON.stringify("en"));

const { api, ApiError } = await import("../../src/ui/lib/api.js");
const worker = await import("../../src/ui/lib/data/worker-api.js");
const { getDataSource, selectDataSource } = await import("../../src/ui/lib/data/index.js");
const { enqueue, getQueue, flushQueue, setTransport } = await import("../../src/ui/lib/queue.js");

function resetQueue() {
  dom.window.localStorage.removeItem(QUEUE_KEY);
}

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler) {
  const seen = [];
  globalThis.fetch = (input, init = {}) => {
    const call = {
      url: typeof input === "string" ? input : input.url,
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

test("data seam: api.js and worker-api.js share ApiError and the worker backend is the default", () => {
  assert.equal(ApiError, worker.ApiError);
  assert.equal(getDataSource(), worker.workerBackend);
  assert.equal(typeof getDataSource().request, "function");
  assert.equal(typeof getDataSource().mediaUrl, "function");
});

test("worker backend: request sends JSON with the same fetch options and parses the response", async () => {
  const seen = stubFetch(() => Promise.resolve(jsonResponse({ items: [1] })));
  const result = await api.works({ q: "demo", limit: 5, offset: "" });
  assert.deepEqual(result, { items: [1] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/api/works?q=demo&limit=5");
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].credentials, "same-origin");
  assert.equal(seen[0].cache, "no-store");
  assert.equal(seen[0].headers.Accept, "application/json");
  assert.equal(seen[0].headers["Content-Type"], undefined);
});

test("worker backend: 204 is null and HTTP errors map to ApiError status/code/message", async () => {
  stubFetch(() => Promise.resolve(new Response(null, { status: 204 })));
  assert.equal(await worker.request("DELETE", "/api/works/demo"), null);

  stubFetch(() =>
    Promise.resolve(jsonResponse({ error: { code: "bad_body", message: "nope" } }, 400)),
  );
  await assert.rejects(
    () => worker.request("POST", "/api/works", { title: "x" }),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 400);
      assert.equal(err.code, "bad_body");
      assert.equal(err.message, "nope");
      return true;
    },
  );
});

test("worker backend: mediaUrl encodes each key segment", () => {
  assert.equal(worker.mediaUrl("covers/a b.svg"), "/api/media/covers/a%20b.svg");
  assert.equal(worker.mediaUrl("ai/1/2.png"), "/api/media/ai/1/2.png");
});

test("data seam: selectDataSource routes every api method to the selected backend", async () => {
  const calls = [];
  const custom = {
    mediaUrl: (key) => `local://${key}`,
    request: (method, path, body) => {
      calls.push({ method, path, body });
      return Promise.resolve({ ok: true, path });
    },
  };
  try {
    assert.equal(selectDataSource(custom), custom);
    assert.equal(getDataSource(), custom);
    assert.equal(custom.mediaUrl("covers/x.svg"), "local://covers/x.svg");
    assert.deepEqual(await api.progress(7, { chapterId: 70, scrollRatio: 0.5 }), {
      ok: true,
      path: "/api/progress/7",
    });
    assert.deepEqual(await api.chapter("demo", "001-start"), {
      ok: true,
      path: "/api/works/demo/chapters/001-start",
    });
    assert.deepEqual(calls, [
      { method: "PUT", path: "/api/progress/7", body: { chapterId: 70, scrollRatio: 0.5 } },
      { method: "GET", path: "/api/works/demo/chapters/001-start", body: undefined },
    ]);
  } finally {
    selectDataSource(worker.workerBackend);
  }
});

test("data seam: selectDataSource rejects an object missing the DataSource interface", () => {
  assert.throws(() => selectDataSource({ request() {} }), TypeError);
  assert.throws(() => selectDataSource({ mediaUrl: () => "" }), TypeError);
  assert.equal(getDataSource(), worker.workerBackend);
});

test("data seam: queue replay uses the worker transport by default", async () => {
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.4 });
  const seen = stubFetch(() => Promise.resolve(jsonResponse({ ok: true })));
  assert.equal(await flushQueue(), 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/api/progress/7");
  assert.equal(seen[0].method, "PUT");
  assert.equal(seen[0].credentials, "same-origin");
  assert.equal(seen[0].cache, "no-store");
});

test("data seam: selecting a backend injects its transport and bypasses raw fetch for replay", async () => {
  resetQueue();
  const sent = [];
  const custom = {
    mediaUrl: (key) => key,
    request: () => Promise.resolve(null),
    transport: (path, init) => {
      sent.push({ path, ...init });
      const status = path === "/api/bookmarks/3" ? 404 : 200;
      return Promise.resolve(jsonResponse({ ok: true }, status));
    },
  };
  try {
    selectDataSource(custom);
    enqueue("PATCH", "/api/bookmarks/3", { note: "n" });
    enqueue("PUT", "/api/progress/7", { scrollRatio: 0.4 });
    globalThis.fetch = () => {
      throw new Error("raw fetch must not be called");
    };
    assert.equal(await flushQueue(), 1, "the 404 entry is dropped and the next entry succeeds");
    assert.deepEqual(sent.map((c) => `${c.method} ${c.path}`), [
      "PATCH /api/bookmarks/3",
      "PUT /api/progress/7",
    ]);
    assert.equal(getQueue().length, 0);
  } finally {
    selectDataSource(worker.workerBackend);
  }
});

test("queue: setTransport validates and a failing transport keeps entries queued", async () => {
  assert.throws(() => setTransport(null), TypeError);
  resetQueue();
  enqueue("PUT", "/api/progress/7", { scrollRatio: 0.4 });
  setTransport(() => Promise.reject(new TypeError("Failed to fetch")));
  assert.equal(await flushQueue(), 0);
  assert.equal(getQueue().length, 1);
  stubFetch(() => Promise.resolve(jsonResponse({ ok: true })));
  setTransport(worker.transport);
  assert.equal(await flushQueue(), 1);
  assert.equal(getQueue().length, 0);
});
