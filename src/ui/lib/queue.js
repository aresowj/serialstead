/**
 * Offline write queue.
 *
 * Reads work offline through the service worker's content cache. Writes that
 * are safe to defer live here: reading progress and edits to an existing
 * bookmark. Both are small, replayable in order, and idempotent per resource,
 * so a page turn on a train never loses position.
 *
 * Bookmark *creation* is deliberately not queued: a highlight that never
 * reached the server would be reported as saved, and there is no way to
 * reconcile a made-up id afterwards. It fails loudly instead.
 *
 * Storage is `localStorage` so a reload (or a crash mid-read) keeps the queue.
 */

const KEY = "library.offlineQueue.v1";

/** The only requests this module will ever defer. Everything else throws. */
const QUEUEABLE = [
  { method: "PUT", pattern: /^\/api\/progress\/[^/?]+$/ },
  { method: "PATCH", pattern: /^\/api\/bookmarks\/[^/?]+$/ },
  { method: "DELETE", pattern: /^\/api\/bookmarks\/[^/?]+$/ },
];

const pathnameOf = (path) => path.split("?")[0];

export function isQueueable(method, path) {
  const pathname = pathnameOf(path);
  return QUEUEABLE.some((r) => r.method === method && r.pattern.test(pathname));
}

function isProgress(method, path) {
  return method === "PUT" && pathnameOf(path).startsWith("/api/progress/");
}

function readRaw() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Garbage from an older shape, or a hand-edited store, is dropped rather
    // than replayed.
    return parsed.filter((e) => e && typeof e.path === "string" && typeof e.method === "string");
  } catch {
    return [];
  }
}

function writeRaw(list) {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode / quota exceeded: the queue degrades to best-effort */
  }
}

/** The pending entries, oldest first. */
export function getQueue() {
  return readRaw();
}

/**
 * Record one deferred write as `{ method, path, body, ts }`.
 *
 * Progress coalesces: at most one queued entry per path, the newest body wins
 * (re-reading the same paragraph 200 times must not store 200 PUTs). Bookmark
 * edits are distinct operations, so they keep their order.
 */
export function enqueue(method, path, body) {
  const entry = { method, path, body: body === undefined ? null : body, ts: Date.now() };
  const list = readRaw();
  if (isProgress(method, path)) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].path === path) list.splice(i, 1);
    }
  }
  list.push(entry);
  writeRaw(list);
  return entry;
}

/**
 * The api.js hook: called only when `fetch` itself rejected (no HTTP response).
 * Returns true when the write was queued and can be acked optimistically.
 */
export function queueOfflineWrite(method, path, body) {
  if (!isQueueable(method, path)) return false;
  enqueue(method, path, body);
  return true;
}

let flushing = false;
let transport = null;

/**
 * Inject the fetch-like transport used to replay queued writes. The data
 * source seam (data/index.js) calls this when it selects a backend; queue.js
 * stays free of imports from api.js/data so the dependency points one way.
 */
export function setTransport(fn) {
  if (typeof fn !== "function") throw new TypeError("queue transport must be a function");
  transport = fn;
}

/**
 * Replay the queue oldest-first through the injected transport (same headers
 * and credentials as api.js, and no queue hook, so this cannot recurse into
 * itself).
 *
 * An entry is removed only when the server accepted it. The pass stops — and
 * the remaining entries stay queued — on a network error (still offline), on
 * 401/403 (the Access session expired; signing in again has to come first), or
 * on any other transient failure. A 404/410 means the row is gone for good, so
 * that single entry is dropped rather than wedging the queue forever.
 *
 * Resolves to the number of entries the server accepted. Failures are silent:
 * the queue is the record, and the next boot or "online" event retries it.
 */
export async function flushQueue() {
  if (flushing) return 0;
  flushing = true;
  let sent = 0;
  try {
    for (;;) {
      const list = readRaw();
      if (!list.length) break;
      const rest = list.slice(1);
      let res = null;
      try {
        res = await send(list[0]);
      } catch {
        break; // still offline
      }
      if (res.status === 401 || res.status === 403) break;
      if (res.status === 404 || res.status === 410) {
        writeRaw(rest);
        continue;
      }
      if (!res.ok) break;
      writeRaw(rest);
      sent++;
    }
  } finally {
    flushing = false;
  }
  return sent;
}

async function send(entry) {
  const headers = { Accept: "application/json" };
  const body = entry.body ?? null;
  if (body !== null) headers["Content-Type"] = "application/json";
  if (!transport) throw new Error("queue transport is not configured");
  return transport(entry.path, {
    method: entry.method,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    body: body === null ? undefined : JSON.stringify(body),
  });
}
