/*
 * Service worker: installability, fast shell boot, offline reading.
 *
 * This is a single-user library: every byte is the owner's own writing on their
 * own device, so caching it is not a privacy leak — it is the point. Three
 * caches, three lifetimes:
 *
 *   - SHELL_CACHE: the static app shell (HTML/CSS/JS/icons), network-first with
 *     a cached fallback, versioned so a deploy invalidates it.
 *   - FONT_CACHE: CJK faces (Google Fonts plus the self-hosted /fonts files).
 *     Cache-first forever; the URLs are immutable and carry no user data.
 *   - CONTENT_CACHE: reading content — the work detail and chapter bodies, i.e.
 *     GET /api/works/<slug> and GET /api/works/<slug>/chapters/<chapterSlug>.
 *     Network-first, capped at 60 entries, and only `application/json` is
 *     stored: an expired Access session redirects to a 200 HTML login page,
 *     which must never be mistaken for chapter text.
 *
 * Everything else dynamic stays uncached — the works list and search (they go
 * stale as soon as anything is edited), bookmarks, versions, media, and every
 * write. Bookmarks and progress have their own offline story: lib/queue.js
 * defers the edits client-side and replays them.
 */

const VERSION = "v059bf14fb91d3d";
const SHELL_CACHE = `library-shell-${VERSION}`;
const FONT_CACHE = "library-fonts-0d0f16ab";
const CONTENT_CACHE = "library-content-v1";
const CONTENT_CACHE_LIMIT = 60;
const SHELL_ASSETS = ["/", "/assets/app.css", "/assets/app.js", "/favicon.svg"];

const FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

/**
 * The two content routes, exactly: /api/works/<slug> and
 * /api/works/<slug>/chapters/<chapterSlug>. Nothing else lives at those shapes
 * (list, bookmarks, versions, tags, favorite, cover and media all have more
 * segments or a different prefix), and neither takes a query string.
 */
function isContentPath(url) {
  if (url.origin !== self.location.origin || url.search) return false;
  const parts = url.pathname.split("/");
  if (parts[1] !== "api" || parts[2] !== "works" || !parts[3]) return false;
  if (parts.length === 4) return true;
  return parts.length === 6 && parts[4] === "chapters" && Boolean(parts[5]);
}

const isJson = (res) => (res.headers.get("content-type") ?? "").includes("application/json");

/** Put, then trim to the newest CONTENT_CACHE_LIMIT entries. */
async function putCapped(req, res) {
  const cache = await caches.open(CONTENT_CACHE);
  await cache.put(req, res);
  const stored = await cache.keys();
  if (stored.length <= CONTENT_CACHE_LIMIT) return;
  // keys() is insertion-ordered, oldest first; a re-put moves an entry to the
  // back, so this is a least-recently-written trim.
  const stale = stored.slice(0, stored.length - CONTENT_CACHE_LIMIT);
  await Promise.all(stale.map((entry) => cache.delete(entry)));
}

/** Network-first chapter/work fetch with the cached copy as the offline answer. */
async function contentResponse(req) {
  let res = null;
  try {
    res = await fetch(req);
  } catch {
    res = null; // offline: fall through to the cache
  }
  if (res && res.ok && isJson(res)) {
    // The response goes to the page; the clone is what the cache keeps.
    const copy = res.clone();
    return putCapped(req, copy)
      .catch(() => undefined)
      .then(() => res);
  }
  // Network failed, non-2xx, or an HTML login page in place of JSON: prefer the
  // last cached copy of this exact resource over handing the app garbage.
  const cached = await (await caches.open(CONTENT_CACHE)).match(req);
  if (cached) return cached;
  if (res) return res;
  return new Response(
    JSON.stringify({ error: { code: "offline", message: "Offline — this chapter is not cached on this device yet." } }),
    { status: 504, headers: { "Content-Type": "application/json" } },
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== FONT_CACHE && k !== CONTENT_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Google Fonts: cache-first forever (gstatic URLs are immutable). A reload
  // after the first CJK visit must not touch the network for fonts.
  if (FONT_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(FONT_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          if (res.ok || res.type === "opaque") cache.put(req, res.clone());
          return res;
        } catch {
          return new Response("", { status: 504, statusText: "Font unavailable offline" });
        }
      }),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Self-hosted fonts: cache-first in the long-lived font cache. Keeping them
  // out of SHELL_CACHE means a deploy does not re-download several MB.
  if (url.pathname.startsWith("/fonts/")) {
    event.respondWith(
      caches.open(FONT_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          // An expired Access session redirects to the login page, which fetch
          // follows into a 200 HTML body. Never let that become a "font".
          const type = res.headers.get("content-type") || "";
          if (res.ok && type.startsWith("font/")) cache.put(req, res.clone());
          return res;
        } catch {
          return new Response("", { status: 504, statusText: "Font unavailable offline" });
        }
      }),
    );
    return;
  }

  // Reading content: network-first, cached for the next offline read.
  if (isContentPath(url)) {
    event.respondWith(contentResponse(req));
    return;
  }

  // Never cache anything dynamic.
  if (url.pathname.startsWith("/api/") || url.pathname === "/manifest.webmanifest" || url.pathname === "/sw.js") {
    return;
  }

  const isStatic = url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/") || url.pathname === "/favicon.svg";
  if (isStatic) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then(
        (cached) =>
          cached ??
          fetch(req).then((res) => {
            if (res.ok) {
              // Cache without the ?v=hash query so offline navigation still
              // matches after the HTML is served from the shell cache.
              const key = new Request(url.origin + url.pathname);
              const copy = res.clone();
              caches.open(SHELL_CACHE).then((cache) => cache.put(key, copy));
            }
            return res;
          }),
      ),
    );
    return;
  }

  // Navigation: network-first so the private shell is always fresh, with a
  // cached shell as an offline fallback.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(async () => {
        const cached = await caches.match("/");
        return cached ?? new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
      }),
    );
  }
});
