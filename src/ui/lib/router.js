/** Tiny history-API router (no dependencies). */

const listeners = new Set();
let current = null;

export function parsePath(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (!parts.length) return { name: "home", params: {} };
  if (parts[0] === "w" && parts.length >= 2) {
    const slug = decodeURIComponent(parts[1]);
    if (!parts[2]) return { name: "work", params: { slug } };
    return { name: "reader", params: { slug, chapter: decodeURIComponent(parts[2]) } };
  }
  if (parts[0] === "library") return { name: "library", params: {} };
  if (parts[0] === "bookmarks") return { name: "bookmarks", params: {} };
  if (parts[0] === "search") return { name: "search", params: {} };
  if (parts[0] === "import") return { name: "import", params: {} };
  if (parts[0] === "settings") return { name: "settings", params: {} };
  return { name: "home", params: {} };
}

export function currentRoute() {
  return current;
}

/**
 * Scroll offsets by URL, recorded as the reader leaves a view.
 *
 * The app owns scrolling (`window.scrollTo` after each render), so a
 * same-document history pop cannot use the browser's own scroll restoration.
 * Back would land at the top of a view it just re-fetched — losing the place in
 * a long shelf. `navigate` stores the offset of the entry being left, and the
 * popstate handler hands the target entry's offset to the render.
 */
const scrollPositions = new Map();

const urlKey = (url = location.href) => {
  const parsed = new URL(url, location.origin);
  return parsed.pathname + parsed.search;
};

export function navigate(to, { replace = false, scroll = true } = {}) {
  const url = new URL(to, location.origin);
  const samePath = url.pathname === location.pathname && url.search === location.search;
  if (samePath && !replace) {
    dispatch(true);
    return;
  }
  scrollPositions.set(urlKey(), window.scrollY);
  if (replace) history.replaceState({}, "", url);
  else history.pushState({}, "", url);
  dispatch(scroll);
}

function dispatch(scroll, restoreScroll = null) {
  const route = parsePath(location.pathname);
  route.search = new URLSearchParams(location.search);
  route.hash = location.hash;
  if (current && !scroll) route.keepScroll = true;
  if (restoreScroll != null) route.restoreScroll = restoreScroll;
  current = route;
  for (const fn of listeners) fn(route);
}

export function onNavigate(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function startRouter() {
  window.addEventListener("popstate", () => dispatch(true, scrollPositions.get(urlKey()) ?? null));
  document.addEventListener("click", (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const anchor = ev.target.closest?.("a[href]");
    if (!anchor) return;
    if (anchor.target && anchor.target !== "_self") return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#") || /^[a-z]+:/i.test(href)) return;
    if (!href.startsWith("/")) return;
    ev.preventDefault();
    navigate(href);
  });
  dispatch(true);
}
