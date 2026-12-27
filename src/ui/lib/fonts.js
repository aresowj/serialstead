/**
 * Webfont loader.
 *
 * Chinese serif text does not come from here: the three faces in /fonts are
 * self-hosted (public/fonts/ATTRIBUTION.md) and declared in app.css, so they
 * work offline and on networks where fonts.gstatic.com is unreachable. This
 * module only covers what is still remote — Japanese, and the CJK gothic
 * (`sans`) choice.
 *
 * The CSS is fetched by script (not a <link rel="stylesheet">) so `style-src`
 * stays `'self' 'unsafe-inline'`; only `fonts.googleapis.com` (CSS) and
 * `fonts.gstatic.com` (woff2) are reachable, and both are added to the CSP.
 *
 * Cost model: Google's CJK families are split into ~100 contiguous codepoint
 * subsets, so a first visit transfers a few MB of woff2. Everything is
 * immutable at the gstatic URL, so the browser cache and the service worker
 * (`library-fonts` cache) make a second visit zero bytes. We request weight
 * 400 only: a second weight re-downloads every subset.
 *
 * Failure is invisible: the CSS variables fall back to regional system fonts.
 */

import { store } from "./dom.js";

const CSS_KEY = "library.fontcss.v1";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

const FAMILIES = {
  "zh-Hans": { serif: "Noto Serif SC", sans: "Noto Sans SC" },
  "zh-Hant": { serif: "Noto Serif TC", sans: "Noto Sans TC" },
  ja: { serif: "Noto Serif JP", sans: "Noto Sans JP" },
};

// Serif choices already satisfied by the self-hosted faces in app.css.
const HOSTED = {
  "zh-Hans": new Set(["serif", "song", "laosong"]),
  "zh-Hant": new Set(["serif", "song", "laosong"]),
};

const applied = new Map(); // key -> css text already injected
const inflight = new Map(); // key -> Promise<boolean>

function familyName(script, family) {
  const entry = FAMILIES[script];
  if (!entry) return null;
  // `song` and `laosong` prefer installed faces and only fall back to the
  // serif webfont, so they resolve to the same family here.
  return family === "sans" ? entry.sans : entry.serif;
}

function cssUrl(name) {
  const family = encodeURIComponent(name).replace(/%20/g, "+");
  return `https://fonts.googleapis.com/css2?family=${family}:wght@400&display=swap`;
}

function readCache() {
  const cache = store.get(CSS_KEY, {});
  return cache && typeof cache === "object" ? cache : {};
}

function writeCache(key, css) {
  const cache = readCache();
  cache[key] = { css, fetchedAt: Date.now() };
  // Drop entries older than the TTL so the blob cannot grow forever.
  const now = Date.now();
  for (const [k, value] of Object.entries(cache)) {
    if (!value || now - Number(value.fetchedAt || 0) > TTL_MS * 2) delete cache[k];
  }
  store.set(CSS_KEY, cache);
}

function inject(key, css) {
  if (!css || applied.get(key) === css) return;
  let style = document.querySelector("style[data-library-fonts]");
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("data-library-fonts", "");
    document.head.append(style);
  }
  // Replacing the whole sheet keeps the text deduplicated per family.
  applied.set(key, css);
  style.textContent = [...applied.values()].join("\n");
}

async function fetchCss(key, name) {
  try {
    const res = await fetch(cssUrl(name), { credentials: "omit", cache: "force-cache" });
    if (!res.ok) return null;
    const css = await res.text();
    if (!css.trim()) return null;
    writeCache(key, css);
    return css;
  } catch {
    return null;
  }
}

/**
 * Ensure the webfont for `script` + `family` is available.
 * Idempotent per (script, family); concurrent calls share one request.
 * @returns {Promise<boolean>} true when a stylesheet is in place.
 */
export async function ensureFonts(script, family = "serif", { webFonts = true } = {}) {
  // Hosted faces are part of the app shell: no remote stylesheet, no toggle.
  if (HOSTED[script]?.has(family)) return true;
  if (!webFonts) return false;
  const name = familyName(script, family);
  if (!name) return false;
  const key = `${name}:400`;

  if (applied.has(key)) return true;
  if (inflight.has(key)) return inflight.get(key);

  const cached = readCache()[key];
  const fresh = cached && Date.now() - Number(cached.fetchedAt || 0) < TTL_MS;
  if (cached?.css) inject(key, cached.css);

  const promise = (async () => {
    if (fresh) return true;
    const css = await fetchCss(key, name);
    if (css) {
      inject(key, css);
      return true;
    }
    // Stale-but-present: keep using it; otherwise the system stacks win.
    return Boolean(cached?.css);
  })().finally(() => inflight.delete(key));

  inflight.set(key, promise);
  return promise;
}

/** Test helper: forget injected sheets and in-memory state (not the cache). */
export function resetFonts() {
  applied.clear();
  inflight.clear();
  document.querySelector("style[data-library-fonts]")?.remove();
}

export function fontFamilies() {
  return FAMILIES;
}
