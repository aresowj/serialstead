import { isDemo, demoNotice } from "../demo.js";
/** Worker HTTP transport for the UI data-source seam. */

import { t } from "../i18n.js";
import { queueOfflineWrite } from "../queue.js";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** `fetch` rejected: there is no HTTP response at all (offline, DNS, reset). */
const isNetworkError = (err) => err instanceof TypeError || err?.name === "TypeError";

/** Copy for a write the queue refuses to defer, or a read with no cached copy. */
function offlineMessage(method, path) {
  if (method === "POST" && path.startsWith("/api/bookmarks")) return t("api.offline-highlight");
  if (method === "GET") return t("api.offline-read");
  return t("api.offline-write");
}

export async function request(method, path, body, options) {
  if (isDemo() && method !== "GET") {
    if (path.startsWith("/api/progress/")) return null;
    throw new ApiError(403, "read_only", demoNotice);
  }
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init = {
    method,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  if (options?.keepalive) init.keepalive = true;
  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    // Ack the deferrable writes optimistically; queue.js replays them on boot
    // and on the "online" event. Everything else surfaces as an offline error.
    if (queueOfflineWrite(method, path, body)) return { ok: true, queued: true };
    throw new ApiError(0, "offline", offlineMessage(method, path));
  }
  if (res.status === 204) return null;
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new ApiError(res.status, err.code ?? "http_error", err.message ?? t("api.request-failed", { status: res.status }));
  }
  return data;
}

/**
 * Fetch-like transport for queue.js replay. queue.js builds the same headers,
 * credentials and cache options that request() uses and passes them here.
 */
export function transport(path, init) {
  return fetch(path, init);
}

/** Map a stored media key (for example `covers/demo.svg`) to its proxy URL. */
export function mediaUrl(key) {
  return `/api/media/${String(key)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")}`;
}

/** The default DataSource implementation for the Worker + D1 + R2 edition. */
export const workerBackend = { request, mediaUrl, transport };

export default workerBackend;
