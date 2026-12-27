/** Global bookmarks feed. */

import { api } from "../lib/api.js";
import { debounce, downloadText, el, formatRelative } from "../lib/dom.js";
import { t } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { navigate } from "../lib/router.js";
import { emptyState, sheet, toast } from "../components.js";

/** How many pages the export walk may fetch before it stops and says so. */
const EXPORT_MAX_PAGES = 100;

/** One Markdown document for the export: works, then chapters, then entries. */
function bookmarksMarkdown(items) {
  // Insertion order keeps the feed's newest-first order inside each group.
  const works = new Map();
  for (const bm of items) {
    if (!works.has(bm.workTitle)) works.set(bm.workTitle, new Map());
    const chapters = works.get(bm.workTitle);
    if (!chapters.has(bm.chapterTitle)) chapters.set(bm.chapterTitle, []);
    chapters.get(bm.chapterTitle).push(bm);
  }
  const lines = ["# Bookmarks", ""];
  for (const [workTitle, chapters] of works) {
    lines.push(`## ${workTitle}`, "");
    for (const [chapterTitle, entries] of chapters) {
      lines.push(`### ${chapterTitle}`, "");
      for (const bm of entries) {
        if (bm.quote_exact) lines.push(`> ${String(bm.quote_exact).replace(/\n/g, "\n> ")}`, "");
        if (bm.label) lines.push(`- **Label:** ${bm.label}`);
        if (bm.note) lines.push(`- **Note:** ${bm.note}`);
        lines.push(`- **Color:** ${bm.color || "amber"}`);
        lines.push(`- **Date:** ${String(bm.created_at ?? "").slice(0, 10)}`);
        lines.push("");
      }
    }
  }
  return lines.join("\n");
}

export async function renderBookmarks(root, { kind: initialKind = "", q: initialQ = null } = {}) {
  root.replaceChildren();
  const page = el("div", { class: "wrap" });

  const exportBtn = el("button", { class: "btn btn-sm", type: "button", onclick: () => exportAll() }, t("bookmarks.export"));
  const head = el(
    "header",
    { style: "display:flex;align-items:center;gap:.5rem;padding-top:.4rem;margin-bottom:.6rem" },
    el("button", { class: "icon-btn", type: "button", "aria-label": t("nav.back-to-library"), html: icon("back"), onclick: () => navigate("/") }),
    el("h1", { class: "page-title", style: "font-size:1.45rem;margin:0;flex:1" }, t("bookmarks.title")),
    exportBtn,
  );
  page.append(head);

  const filters = el("div", { class: "chip-row", role: "group", "aria-label": t("bookmarks.filter") });
  const kindOptions = () => [
    { value: "", label: t("bookmarks.all") },
    { value: "highlight", label: t("bookmarks.highlights") },
    { value: "place", label: t("bookmarks.places") },
  ];
  // The shell hands the view the `?kind=` of the route, so Back from a bookmark
  // returns to the filter the reader left; an unknown value falls back to All.
  let kind = kindOptions().some((o) => o.value === initialKind) ? initialKind : "";
  // The route shell does not pass `?q=`, so the view reads it itself on mount;
  // a call site that already resolved the query may pass it explicitly.
  let query = (initialQ ?? new URL(location.href).searchParams.get("q") ?? "").trim().slice(0, 200);
  let cursor = null;
  let done = false;
  // A page is fetched with the filter read at request time. `loadSeq` lets a
  // settled page tell whether the filter moved on since it was asked for, and
  // `pendingReload` records that a fetch of the current filter is owed once the
  // in-flight one lands — successive taps collapse into one fetch. Same idiom
  // as the library grid (`views/home.js`).
  let loadSeq = 0;
  let pendingReload = false;
  let loading = false;
  let exporting = false;
  const list = el("div", {});
  const loadMore = el("div", { class: "load-more" });

  const searchInput = el("input", {
    type: "search",
    placeholder: t("bookmarks.search-placeholder"),
    "aria-label": t("bookmarks.search-label"),
    enterkeyhint: "search",
    autocomplete: "off",
    maxlength: "200",
    value: query,
  });
  const searchForm = el(
    "form",
    {
      class: "searchbar",
      role: "search",
      style: "margin:.1rem 0 .4rem",
      onsubmit: (ev) => {
        ev.preventDefault();
        searchDebounced.cancel();
        applyQuery(searchInput.value);
      },
    },
    el("span", { html: icon("search") }),
    searchInput,
  );

  /** Writes both filters into the address so Back and a reload restore them. */
  function syncUrl() {
    // Replace the URL in place rather than navigating: the feed stays put, but
    // its address now names the filter, so Back and a reload both restore it.
    const url = new URL(location.href);
    if (kind) url.searchParams.set("kind", kind);
    else url.searchParams.delete("kind");
    if (query) url.searchParams.set("q", query);
    else url.searchParams.delete("q");
    history.replaceState({}, "", url);
  }

  function selectKind(next) {
    kind = next;
    syncUrl();
    renderFilters();
    reload();
  }

  function applyQuery(raw) {
    const next = String(raw ?? "").trim().slice(0, 200);
    if (next === query) return;
    query = next;
    syncUrl();
    reload();
  }

  // Typing coalesces into one fetch; the view's loadSeq guard discards any
  // older answer still on the wire.
  const searchDebounced = debounce(() => applyQuery(searchInput.value), 300);
  searchInput.addEventListener("input", searchDebounced);

  function renderFilters() {
    filters.replaceChildren(
      ...kindOptions().map((o) =>
        el("button", {
          class: "chip",
          type: "button",
          "aria-pressed": String(kind === o.value),
          onclick: () => selectKind(o.value),
        }, o.label),
      ),
    );
  }

  page.append(searchForm, filters, list, loadMore);
  root.append(page);

  async function reload() {
    loadSeq += 1;
    cursor = null;
    done = false;
    list.replaceChildren(el("div", { class: "skeleton", style: "height:5rem;margin-bottom:.5rem" }), el("div", { class: "skeleton", style: "height:5rem" }));
    loadMore.replaceChildren();
    // Asking for the new filter while a page is in flight would double-load;
    // that page's `finally` runs the owed reload instead.
    if (loading) {
      pendingReload = true;
      return;
    }
    await load();
  }

  async function load() {
    if (loading || done) return;
    const seq = loadSeq;
    const discard = () => seq !== loadSeq;
    loading = true;
    // Read the append flag before the await: `cursor` only advances once a page
    // lands, and the catch needs to know whether rows are already on screen.
    const appending = Boolean(cursor);
    try {
      const data = await api.bookmarks({ kind: kind || undefined, q: query || undefined, cursor: cursor || undefined, limit: 50 });
      // The filter changed mid-flight: this answer is not the feed's, so it
      // touches no state and no DOM.
      if (discard()) return;
      if (!cursor) list.replaceChildren();
      if (!data.items.length && !cursor) {
        list.append(emptyState(t("bookmarks.empty-title"), t("bookmarks.empty-body"), { iconName: "bookmark" }));
      }
      for (const bm of data.items) list.append(itemNode(bm));
      cursor = data.nextCursor;
      done = !cursor;
      loadMore.replaceChildren();
      if (!done) {
        loadMore.append(el("button", { class: "btn", type: "button", onclick: () => load() }, t("action.load-more")));
      }
    } catch (err) {
      if (discard()) return;
      if (appending) {
        // Never trade the pages that are already on screen for one failed
        // request: keep the list and offer the next page again.
        toast(err.message, { error: true });
        loadMore.replaceChildren(el("button", { class: "btn", type: "button", onclick: () => load() }, t("action.retry")));
        return;
      }
      list.replaceChildren(emptyState(t("bookmarks.failed"), err.message, {
        iconName: "alert",
        action: el("button", { class: "btn", type: "button", onclick: () => reload() }, t("action.retry")),
      }));
    } finally {
      loading = false;
      if (pendingReload) {
        pendingReload = false;
        reload();
      }
    }
  }

  async function exportAll() {
    if (exporting) return;
    exporting = true;
    exportBtn.disabled = true;
    // Snapshot the filters: changes made while the walk runs must not mix two
    // feeds into one file, and the user can keep browsing the live list.
    const exportKind = kind || undefined;
    const exportQuery = query || undefined;
    try {
      const items = [];
      let cursor = null;
      let truncated = false;
      for (let pageNum = 0; pageNum < EXPORT_MAX_PAGES; pageNum += 1) {
        const data = await api.bookmarks({ kind: exportKind, q: exportQuery, cursor: cursor || undefined, limit: 100 });
        items.push(...data.items);
        cursor = data.nextCursor;
        if (!cursor) break;
        // More pages exist after the last allowed fetch.
        if (pageNum === EXPORT_MAX_PAGES - 1) truncated = true;
      }
      if (!items.length) {
        toast(t("bookmarks.export-empty"));
        return;
      }
      const stamp = new Date().toISOString().slice(0, 10);
      downloadText(`bookmarks-${stamp}.md`, bookmarksMarkdown(items), "text/markdown;charset=utf-8");
      if (truncated) toast(t("bookmarks.export-truncated", { n: items.length, pages: EXPORT_MAX_PAGES }), { duration: 6000 });
      else toast(t("bookmarks.exported", { n: items.length }));
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      exporting = false;
      exportBtn.disabled = false;
    }
  }

  function itemNode(bm) {
    const li = el("div", { class: "bm-item", "data-color": bm.color || "amber", style: "margin-bottom:.5rem" });
    li.append(el("span", { class: "bm-swatch", "aria-hidden": "true" }));
    const main = el("div", { class: "bm-main" });
    if (bm.label) main.append(el("div", { class: "bm-label" }, bm.label));
    if (bm.quote_exact) main.append(el("div", { class: "bm-quote" }, `“${bm.quote_exact}”`));
    if (bm.note) main.append(el("div", { class: "bm-note" }, bm.note));
    const meta = el("div", { class: "bm-meta" },
      el("span", {}, `${bm.workTitle} · ${bm.chapterTitle}`),
      el("span", { class: "meta-dot" }, "·"),
      el("span", {}, formatRelative(bm.created_at)),
    );
    main.append(meta);
    // Same shape as the reader's drawer row: a real button covers the row, so
    // keyboard and assistive users can open the bookmark, while edit/delete
    // sit above it in the stacking order.
    const open = el("button", {
      class: "bm-open",
      type: "button",
      "aria-label": bm.label ? t("bookmarks.go-label", { label: bm.label }) : t("bookmarks.go"),
      onclick: () => {
        navigate(`/w/${encodeURIComponent(bm.workSlug)}/${encodeURIComponent(bm.chapterSlug)}?bm=${bm.id}`);
      },
    });
    li.append(
      main,
      open,
      el("div", { class: "bm-actions" },
        el("button", {
          class: "icon-btn",
          type: "button",
          "aria-label": t("bookmarks.edit"),
          html: icon("edit"),
          onclick: (ev) => {
            ev.stopPropagation();
            openEditor(bm);
          },
        }),
        el("button", {
          class: "icon-btn",
          type: "button",
          "aria-label": t("bookmarks.delete"),
          html: icon("trash"),
          onclick: async (ev) => {
            ev.stopPropagation();
            try {
              await api.deleteBookmark(bm.id);
              li.remove();
              toastDeleted(bm);
            } catch (err) {
              toast(err.message, { error: true });
            }
          },
        }),
      ),
    );
    return li;
  }

  /**
   * Deleting is one tap and the feed keeps no trash, so the toast carries the
   * way back: recreate from the row we already have. This mirrors the reader's
   * highlight undo (`views/reader.js` `commitHighlight`), inverted. A failed
   * restore leaves the bookmark deleted — the row is already gone and `reload()`
   * never ran, so nothing is re-removed or duplicated.
   */
  function toastDeleted(bm) {
    toast(t("bookmarks.deleted"), {
      duration: 6000,
      action: {
        label: t("action.undo"),
        onClick: async () => {
          try {
            await api.createBookmark({
              workId: bm.work_id,
              chapterId: bm.chapter_id,
              versionId: bm.version_id,
              kind: bm.kind,
              paragraphIndex: bm.paragraph_index,
              charOffset: bm.char_offset,
              scrollRatio: bm.scroll_ratio,
              quoteExact: bm.quote_exact,
              quotePrefix: bm.quote_prefix,
              quoteSuffix: bm.quote_suffix,
              label: bm.label,
              note: bm.note,
              color: bm.color,
            });
            await reload();
            toast(t("bookmarks.restored"));
          } catch (err) {
            toast(err.message, { error: true });
          }
        },
      },
    });
  }

  function openEditor(bm) {
    const wrap = el("div", { class: "note-editor" });
    const label = el("input", {
      type: "text",
      value: bm.label ?? "",
      placeholder: t("bookmarks.label"),
      "aria-label": t("bookmarks.label"),
      style: "padding:.55rem .75rem;border-radius:8px;border:1px solid var(--line-strong);background:var(--bg);color:var(--ink);font-size:.9rem",
    });
    const note = el("textarea", { placeholder: t("bookmarks.note"), "aria-label": t("bookmarks.note") });
    note.value = bm.note ?? "";
    let dialog;
    const row = el("div", { class: "ne-row" });
    const save = el("button", { class: "btn btn-primary btn-sm", type: "button" }, t("action.save"));
    row.append(el("button", { class: "btn btn-sm", type: "button", onclick: () => dialog.close() }, t("action.cancel")), save);
    wrap.append(label, note, row);
    dialog = sheet({ title: t("bookmarks.edit"), body: wrap, initialFocus: label });
    save.addEventListener("click", async () => {
      try {
        await api.patchBookmark(bm.id, { label: label.value.trim() || null, note: note.value.trim() || null });
        bm.label = label.value.trim() || null;
        bm.note = note.value.trim() || null;
        dialog.close();
        toast(t("bookmarks.saved"));
        reload();
      } catch (err) {
        toast(err.message, { error: true });
      }
    });
  }

  renderFilters();
  await load();
  return () => searchDebounced.cancel();
}
