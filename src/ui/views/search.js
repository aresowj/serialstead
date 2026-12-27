/** Global search view. */

import { api } from "../lib/api.js";
import { $, debounce, el, formatCount } from "../lib/dom.js";
import { t, tn } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { navigate } from "../lib/router.js";
import { emptyState } from "../components.js";

export async function renderSearch(root, { initialQuery = "" }) {
  root.replaceChildren();
  const page = el("div", { class: "wrap" });

  const form = el("form", { class: "searchbar", role: "search", style: "margin-top:.6rem" });
  const input = el("input", {
    type: "search",
    enterkeyhint: "search",
    autocomplete: "off",
    placeholder: t("search.placeholder"),
    "aria-label": t("search.label"),
    value: initialQuery,
  });
  form.append(
    el("button", { class: "icon-btn", type: "button", "aria-label": t("search.back"), html: icon("back"), onclick: () => navigate("/") }),
    input,
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const q = input.value.trim();
    navigate(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
  });
  page.append(form);

  const status = el("p", { class: "page-sub", role: "status" });
  const results = el("div", {});
  page.append(status, results);
  root.append(page);

  let cursor = null;
  let query = "";
  // Bumped for every search that is asked for — the one in flight, and any
  // typed while it was. A response whose token is no longer the newest is
  // stale: the user has moved on, so it may not touch the rows, the status
  // line, or the pagination cursor. (Same idiom as `renderToken` in app.js.)
  let searchToken = 0;
  // The newest query typed while a request is in flight. Only the newest
  // matters; it runs as soon as that request settles.
  let pendingQuery = null;
  let loading = false;

  function hitNode(h) {
    const node = el("a", {
      class: "search-hit",
      href: `/w/${encodeURIComponent(h.workSlug)}/${encodeURIComponent(h.chapterSlug)}?q=${encodeURIComponent(query)}`,
    });
    node.append(
      el("div", { class: "sh-work" }, h.workTitle),
      el("div", { class: "sh-title" }, h.chapterTitle),
      // Snippet comes from FTS5 with <mark> markers; escape everything else.
      el("div", { class: "sh-snippet", html: safeSnippet(h.snippet) }),
    );
    return node;
  }

  async function runSearch(q, { append = false } = {}) {
    if (loading) {
      // A page is in flight. "Load more" is already fetching the next one, so a
      // second click adds nothing; a new query is queued, never dropped.
      if (append) return;
      pendingQuery = q;
      searchToken += 1;
      return;
    }
    const token = ++searchToken;
    loading = true;
    if (!append) {
      cursor = null;
      results.replaceChildren(el("div", { class: "skeleton", style: "height:5.5rem;margin-bottom:.5rem" }), el("div", { class: "skeleton", style: "height:5.5rem" }));
    }
    try {
      const data = await api.search({ q, cursor: cursor || undefined, limit: 20 });
      // A newer search was asked for while this one was on the wire. Its answer
      // (already queued above) owns the page, so this one is discarded.
      if (token !== searchToken) return;
      if (!append) results.replaceChildren();
      else results.querySelector(".load-more")?.remove();
      if (!append) {
        status.textContent = data.items.length
          ? tn("search.matched", data.items.length, { n: `${formatCount(data.items.length)}${data.nextCursor ? "+" : ""}` })
          : "";
      }
      for (const h of data.items) results.append(hitNode(h));
      cursor = data.nextCursor;
      if (!data.items.length && !append) {
        results.append(emptyState(t("search.no-matches"), t("search.no-matches-body", { q }), { iconName: "search" }));
        status.textContent = "";
      }
      if (cursor) {
        results.append(
          el("div", { class: "load-more" },
            el("button", { class: "btn", type: "button", onclick: () => runSearch(query, { append: true }) }, t("action.load-more")),
          ),
        );
      }
    } catch (err) {
      // The abandoned query's failure is not the current one's; the newer
      // search reports its own.
      if (token !== searchToken) return;
      if (append) {
        // A failed next page must not cost the rows already on screen: keep
        // them and put Retry where the Load more button was.
        results.querySelector(".load-more")?.remove();
        results.append(
          el("div", { class: "load-more" },
            el("p", { class: "page-sub" }, err.message),
            el("button", { class: "btn", type: "button", onclick: () => runSearch(q, { append: true }) }, t("action.retry")),
          ),
        );
        return;
      }
      results.replaceChildren(emptyState(t("search.failed"), err.message, {
        iconName: "alert",
        action: el("button", { class: "btn", type: "button", onclick: () => runSearch(q) }, t("action.retry")),
      }));
    } finally {
      loading = false;
      if (pendingQuery !== null) {
        const next = pendingQuery;
        pendingQuery = null;
        runSearch(next);
      }
    }
  }

  /**
   * Keep the address bar naming the query whose results are on screen. Without
   * this a typed search lives only in the view: Back from a hit (or a reload)
   * re-mounts `/search` with no `?q=`, so the results are gone.
   *
   * It runs with the debounced query, not on every keystroke, so the URL always
   * names the search that actually ran — the one a result link was clicked from.
   */
  function syncUrl(q) {
    const url = new URL(location.href);
    if (q) url.searchParams.set("q", q);
    else url.searchParams.delete("q");
    // Replace, not push: typing a query should not fill Back with every word.
    history.replaceState(history.state, "", url);
  }

  const debounced = debounce((q) => {
    query = q;
    syncUrl(q);
    if (!q) {
      // Retire the request in flight too — its rows must not reappear under an
      // emptied input.
      pendingQuery = null;
      searchToken += 1;
      results.replaceChildren();
      status.textContent = t("search.status");
      return;
    }
    runSearch(q);
  }, 320);

  input.addEventListener("input", () => debounced(input.value.trim()));

  if (initialQuery) {
    query = initialQuery;
    await runSearch(initialQuery);
  } else {
    status.textContent = t("search.status");
    input.focus();
  }
  return () => debounced.cancel();
}

/** FTS5 snippets contain only our own <mark> tags; strip any other HTML. */
function safeSnippet(snippet) {
  const escaped = String(snippet ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped.replace(/&lt;mark&gt;/g, "<mark>").replace(/&lt;\/mark&gt;/g, "</mark>");
}
