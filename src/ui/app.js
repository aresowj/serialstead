/** App entry point: boots prefs, router, views, service worker. */

import { $, el, isStandalone } from "./lib/dom.js";
import { applyPrefs, applyTheme, loadPrefs, resolveTheme, savePrefs, typographyFor } from "./lib/prefs.js";
import { ensureFonts } from "./lib/fonts.js";
import { applyLocaleToDocument, localizeStaticMarkup, t } from "./lib/i18n.js";
import { isCjk } from "./lib/lang.js";
import { flushQueue } from "./lib/queue.js";
import { currentRoute, onNavigate, startRouter, navigate } from "./lib/router.js";
import { icon } from "./lib/icons.js";
import { renderHome } from "./views/home.js";
import { renderWork } from "./views/work.js";
import { renderReader } from "./views/reader.js";
import { renderSearch } from "./views/search.js";
import { renderBookmarks } from "./views/bookmarks.js";
import { renderImport } from "./views/import.js";
import { renderSettings } from "./views/settings.js";

const prefs = loadPrefs();
applyPrefs(prefs);
// The UI locale (not the reading script) owns <html lang> and the chrome copy.
// A stored choice was already read by the i18n module at import time; this
// mirrors it onto the document and translates the static shell markup that
// `index.html` ships (the skip link and the boot line), so a first paint is in
// the right language before the router renders anything.
applyLocaleToDocument();
localizeStaticMarkup();
// Preload the webfont only when the reader picked a script explicitly; a
// detected work loads its fonts in the reader once the body is known.
if (isCjk(prefs.typography.script)) {
  const { bucket } = typographyFor(prefs, prefs.typography.script);
  ensureFonts(prefs.typography.script, bucket.family, { webFonts: prefs.typography.webFonts });
}

// Follow system theme changes until the reader picks a theme explicitly.
const themeMq = window.matchMedia?.("(prefers-color-scheme: dark)");
themeMq?.addEventListener?.("change", () => {
  // A schedule owns the theme while it is set; the system must not fight it.
  if (prefs.themeSchedule) return;
  // `theme === null` is the "Auto" state: nothing picked yet, or the reader
  // chose Auto after picking a theme. A stored theme string ends the follow.
  if (prefs.theme != null) return;
  // The theme alone — applyPrefs() would also reset the reader's script bucket
  // mid-read (see syncThemeSchedule). applyTheme(null) reads prefers-color-scheme.
  applyTheme(resolveTheme(prefs));
});

// Scheduled dark mode: a single one-minute ticker, and only while a schedule
// is set. It re-applies the *theme* alone — applyPrefs() would also reset the
// reader's script bucket, which must not happen under a paragraph mid-read.
let themeTimer = null;
function syncThemeSchedule() {
  if (!prefs.themeSchedule) {
    if (themeTimer) {
      clearInterval(themeTimer);
      themeTimer = null;
    }
    return;
  }
  applyTheme(resolveTheme(prefs));
  if (!themeTimer) themeTimer = setInterval(() => applyTheme(resolveTheme(prefs)), 60_000);
}
syncThemeSchedule();

const app = $("#app");
let cleanup = null;
let renderToken = 0;

/**
 * Hand a finished render's teardown to the shell, or run it on the spot.
 *
 * Views return either a function (reader, search, bookmarks, import) or an
 * object with `destroy` (home). When a render lost the navigation race its node
 * is already detached, so the only thing left to do with what it grabbed while
 * it was awaited — window/document listeners, a selection bar appended to
 * `document.body` — is release it. Discarding the teardown instead leaks those
 * handlers into the next view: the reader kept answering Arrow/h/l/m from the
 * home page, turning chapters nobody was reading.
 *
 * A stale teardown is told it is stale. The reader's teardown ends by flushing
 * reading progress, and the progress a render that was never displayed holds is
 * the chapter's opening (`{paragraphIndex: 0, scrollRatio: 0}`) — writing that
 * over the work's real saved position would move "Continue reading" to page one
 * of a chapter the user abandoned while it loaded. So the flag suppresses the
 * flush while the listeners still go. The teardown the shell keeps for the
 * live render is called with no arguments on the next navigation, which is the
 * path that *should* flush.
 */
function adoptCleanup(result, token) {
  const fn = typeof result === "function" ? result : (result?.destroy ?? null);
  if (token === renderToken) {
    cleanup = typeof fn === "function" ? fn : null;
    return;
  }
  if (typeof fn === "function") {
    try {
      fn({ stale: true });
    } catch {
      /* ignore */
    }
  }
}

async function render(route) {
  const token = ++renderToken;
  if (typeof cleanup === "function") {
    try {
      cleanup();
    } catch {
      /* ignore */
    }
    cleanup = null;
  }

  // Every render paints into its own container. A view that resolves after the
  // user navigated away then fills a node that `#app` no longer holds, instead
  // of repainting over the live view.
  const container = el("div");
  app.replaceChildren(container);

  const ctx = {
    prefs,
    savePrefs: (p) => savePrefs(p),
    // Tab titles belong to the render that still owns the screen; a late one
    // must not rename the tab out from under the view that won the race.
    setTitle: (t) => {
      if (token === renderToken) document.title = t;
    },
  };
  // Only the shelf can honour a restored offset: its view repaints the pages it
  // had loaded. Every other view re-fetches and restores its own place (the
  // reader from saved progress), so a stale offset would only fight it.
  const restoreScroll =
    route.name === "home" || route.name === "library" ? (route.restoreScroll ?? null) : null;
  const restoreShelf = restoreScroll != null;
  const scrollY = restoreScroll ?? (route.keepScroll ? window.scrollY : 0);
  // Script-specific stacks only apply inside the reader; the shell is Latin.
  if (route.name !== "reader") applyPrefs(prefs, "latin");
  // The sheet can turn the schedule on or off without reloading: (re)arm the
  // ticker on every navigation so a freshly set window starts counting.
  syncThemeSchedule();

  try {
    if (route.name === "reader") {
      // The reader owns its title: it only knows the chapter and work names once
      // the data is in, so it calls `ctx.setTitle` itself.
      const fn = await renderReader(container, { ...ctx, slug: route.params.slug, chapter: route.params.chapter });
      adoptCleanup(fn, token);
    } else if (route.name === "work") {
      await renderWork(container, route.params.slug, { prefs, setTitle: ctx.setTitle });
    } else if (route.name === "import") {
      // `search` carries a Web Share Target hand-off (`/import?url=…`).
      const fn = await renderImport(container, { prefs, search: route.search });
      adoptCleanup(fn, token);
      ctx.setTitle(t("title.import"));
    } else if (route.name === "settings") {
      const fn = await renderSettings(container);
      adoptCleanup(fn, token);
      ctx.setTitle(t("title.settings"));
    } else if (route.name === "library") {
      const fn = await renderHome(container, { prefs, savePrefs, initialQuery: route.search?.get("q") ?? "", restoreShelf });
      adoptCleanup(fn, token);
      ctx.setTitle(t("title.home"));
    } else if (route.name === "bookmarks") {
      const fn = await renderBookmarks(container, { kind: route.search?.get("kind") ?? "" });
      adoptCleanup(fn, token);
      ctx.setTitle(t("title.bookmarks"));
    } else if (route.name === "search") {
      const fn = await renderSearch(container, { initialQuery: route.search?.get("q") ?? "" });
      adoptCleanup(fn, token);
      ctx.setTitle(t("title.search"));
    } else {
      const fn = await renderHome(container, { prefs, savePrefs, initialQuery: route.search?.get("q") ?? "", restoreShelf });
      adoptCleanup(fn, token);
      ctx.setTitle(t("title.home"));
    }
  } catch (err) {
    console.error(err);
    // Into this render's container: a stale render failing must not overwrite
    // the view the user is actually looking at.
    container.replaceChildren(
      el("div", { class: "wrap" }, el("div", { class: "empty" }, el("span", { html: icon("alert") }), el("h3", {}, t("app.error-title")), el("p", {}, err.message ?? t("app.error-unknown")))),
    );
  }

  // Only the render that still owns the screen may move the page.
  if (token !== renderToken) return;
  if (restoreScroll != null) window.scrollTo({ top: restoreScroll, behavior: "auto" });
  else if (route.keepScroll) window.scrollTo({ top: scrollY, behavior: "auto" });
  else if (!route.hash) window.scrollTo({ top: 0, behavior: "auto" });
}

onNavigate(render);
startRouter();

// Replay whatever the offline queue held back. Silent on failure: the entries
// stay put and the next boot or "online" event tries again.
const retryQueue = () => {
  flushQueue().catch(() => {});
};
retryQueue();
window.addEventListener("online", retryQueue);

// Register the service worker (installability + offline shell).
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* private mode / unsupported — fine */
    });
  });
}

// iOS Safari: show a one-time hint about adding to Home Screen.
if (!isStandalone() && /iP(hone|ad|od)/.test(navigator.userAgent)) {
  const shown = localStorage.getItem("library.iosHint.v1");
  if (!shown) {
    setTimeout(() => {
      const hint = el("div", { class: "toast", role: "status" },
        t("app.add-to-home"),
        el("button", {
          class: "toast-action",
          type: "button",
          onclick: () => {
            hint.remove();
            localStorage.setItem("library.iosHint.v1", "1");
          },
        }, t("app.got-it")),
      );
      $("#toast-region")?.append(hint);
      setTimeout(() => hint.remove(), 9000);
    }, 2600);
  }
}

export { navigate, currentRoute };
