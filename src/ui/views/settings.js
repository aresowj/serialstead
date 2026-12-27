/** Settings: interface language and the one-button AI cover refill. */

import { api } from "../lib/api.js";
import { el } from "../lib/dom.js";
import { getLocale, LOCALE_LABELS, LOCALES, setLocale, t, tn } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { navigate } from "../lib/router.js";
import { segmented, sheet, toast } from "../components.js";

export async function renderSettings(root) {
  root.replaceChildren();
  const page = el("div", { class: "wrap" });
  page.append(
    el(
      "header",
      { style: "display:flex;align-items:center;gap:.5rem;padding-top:.4rem;margin-bottom:.6rem" },
      el("button", { class: "icon-btn", type: "button", "aria-label": t("nav.back-to-library"), html: icon("back"), onclick: () => navigate("/") }),
      el("h1", { class: "page-title", style: "font-size:1.45rem;margin:0;flex:1" }, t("settings.title")),
    ),
  );

  // ---- Language ----
  const language = el("section", { "aria-labelledby": "settings-lang-h" });
  language.append(
    el("div", { class: "section-head" }, el("h2", { id: "settings-lang-h" }, t("settings.language"))),
    segmented(
      LOCALES.map((value) => ({ value, label: LOCALE_LABELS[value] })),
      getLocale(),
      (value) => {
        // A reload is the repaint that cannot miss a node (same as the library header).
        if (setLocale(value)) location.reload();
      },
      t("settings.language"),
    ),
    el("p", { class: "page-sub" }, t("settings.language-hint")),
  );
  page.append(language);

  const sections = [
    bulkSection({
      id: "covers",
      title: t("settings.covers"),
      hint: t("settings.covers-hint"),
      countKey: "settings.covers-count",
      none: t("settings.covers-none"),
      start: t("settings.covers-start"),
      keys: { progress: "settings.covers-progress", done: "settings.covers-done", stopped: "settings.covers-stopped" },
      load: async () => (await api.aiCoversMissing()).works,
      // Same three steps as the work page: summary + prompt, paint, promote.
      run: async (work) => {
        const prepared = await api.aiCoverPrepare(work.slug);
        const painted = await api.aiCover(work.slug, prepared.prompt);
        await api.saveAiCover(work.slug, painted.candidate.id);
      },
    }),
    bulkSection({
      id: "text",
      title: t("settings.text"),
      hint: t("settings.text-hint"),
      countKey: "settings.text-count",
      none: t("settings.text-none"),
      start: t("settings.text-start"),
      keys: { progress: "settings.text-progress", done: "settings.text-done", stopped: "settings.text-stopped" },
      load: async () => (await api.aiSuggestMissing()).works,
      // Fill only the missing half; what the reader already wrote is untouched.
      run: async (work) => {
        const suggestion = await api.aiSuggest(work.slug);
        if (work.needsSummary && suggestion.summary) await api.updateWork(work.slug, { summary: suggestion.summary });
        const tags = (suggestion.tags ?? []).map(String);
        if (work.needsTags && tags.length) await api.setWorkTags(work.slug, tags);
      },
    }),
  ];
  const short = shortChaptersSection();
  sections.push(short);
  for (const section of sections) page.append(section.node);
  root.append(page);
  await Promise.all(sections.map((section) => section.refresh()));

  return () => {
    for (const section of sections) section.dispose();
  };
}

/**
 * A "do this for every work that lacks it" block: a count, one button, progress,
 * a Stop button and a per-work failure list. The browser drives one work per
 * request, so no single Worker invocation has to process the whole library.
 */
function bulkSection({ id, title, hint, countKey, none, start: startLabel, keys, load, run }) {
  const node = el("section", { "aria-labelledby": `settings-${id}-h`, style: "margin-top:1.5rem" });
  const count = el("p", {}, "…");
  const status = el("p", { class: "page-sub", role: "status", "aria-live": "polite" });
  const failures = el("ul", { class: "page-sub" });
  const bar = el("progress", { class: "hide", max: "1", value: "0", style: "width:100%" });
  const start = el("button", { class: "btn btn-primary", type: "button", disabled: true }, startLabel);
  const stop = el("button", { class: "btn hide", type: "button" }, t("settings.covers-stop"));
  node.append(
    el("div", { class: "section-head" }, el("h2", { id: `settings-${id}-h` }, title)),
    el("p", { class: "page-sub" }, hint),
    count,
    el("div", { style: "display:flex;gap:.5rem;margin:.5rem 0" }, start, stop),
    bar,
    status,
    failures,
  );

  let pending = [];
  let running = false;
  let cancelled = false;
  let alive = true;

  async function refresh() {
    try {
      pending = await load();
      if (!alive) return;
      count.textContent = pending.length ? tn(countKey, pending.length) : none;
      start.disabled = !pending.length;
    } catch {
      if (alive) count.textContent = t("settings.covers-load-failed");
    }
  }

  async function runAll() {
    if (running || !pending.length) return;
    running = true;
    cancelled = false;
    failures.replaceChildren();
    start.classList.add("hide");
    stop.classList.remove("hide");
    bar.classList.remove("hide");
    const queue = pending.slice();
    let ok = 0;
    let failed = 0;
    for (let i = 0; i < queue.length && !cancelled && alive; i++) {
      const work = queue[i];
      bar.max = queue.length;
      bar.value = i;
      status.textContent = t(keys.progress, { done: i + 1, total: queue.length, title: work.title });
      try {
        await run(work);
        ok++;
      } catch (err) {
        failed++;
        failures.append(el("li", {}, t("settings.covers-failed-item", { title: work.title, message: err?.message ?? "" })));
      }
    }
    running = false;
    if (!alive) return;
    bar.value = bar.max;
    status.textContent = t(cancelled ? keys.stopped : keys.done, { ok, failed });
    if (ok) toast(status.textContent);
    stop.classList.add("hide");
    start.classList.remove("hide");
    await refresh();
  }

  start.addEventListener("click", runAll);
  stop.addEventListener("click", () => {
    cancelled = true;
  });
  return {
    node,
    refresh,
    dispose() {
      alive = false;
      cancelled = true;
    },
  };
}

/**
 * Chapters under 1,000 characters, 50 to a page, each with a start-of-body
 * preview. Every chapter on the page starts ticked ("will be deleted"); untick
 * the ones to keep, then Delete selected asks once more before anything goes.
 * The list is re-read afterwards, so it always shows what is still there.
 */
function shortChaptersSection() {
  const PAGE = 50;
  const node = el("section", { "aria-labelledby": "settings-short-h", style: "margin-top:1.5rem" });
  const hint = el("p", { class: "page-sub" });
  const count = el("p", {}, "…");
  const list = el("div", {});
  const status = el("p", { class: "page-sub", role: "status", "aria-live": "polite" });
  const selectedCount = el("span", { class: "page-sub" });
  const toggleAll = el("button", { class: "btn btn-sm", type: "button" }, t("settings.short-toggle-all"));
  const deleteBtn = el("button", { class: "btn btn-danger", type: "button" }, t("settings.short-delete-selected"));
  const prev = el("button", { class: "btn btn-sm", type: "button" }, t("settings.short-prev"));
  const next = el("button", { class: "btn btn-sm", type: "button" }, t("settings.short-next"));
  const pageLabel = el("span", { class: "page-sub" });
  const tools = el(
    "div",
    { class: "hide", style: "display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;margin:.5rem 0" },
    toggleAll,
    selectedCount,
    deleteBtn,
  );
  const pager = el(
    "div",
    { class: "hide", style: "display:flex;align-items:center;gap:.5rem;margin:.75rem 0" },
    prev,
    pageLabel,
    next,
  );
  node.append(
    el("div", { class: "section-head" }, el("h2", { id: "settings-short-h" }, t("settings.short"))),
    hint,
    count,
    tools,
    list,
    pager,
    status,
  );

  let data = null;
  let offset = 0;
  let alive = true;
  let busy = false;
  /** Chapter ids on this page that will be deleted; unticking removes one. */
  const selected = new Set();
  const boxes = new Map();

  function syncSelection() {
    const total = boxes.size;
    selectedCount.textContent = t("settings.short-selected", { n: selected.size, total });
    deleteBtn.disabled = busy || !selected.size;
    toggleAll.disabled = busy;
    for (const [id, box] of boxes) box.checked = selected.has(id);
  }

  async function refresh() {
    try {
      data = await api.shortChapters({ limit: PAGE, offset });
      // Deleting the last rows of a page leaves it empty; step back one.
      if (!data.works.length && data.totalChapters && offset > 0) {
        offset = Math.max(0, Math.floor((data.totalChapters - 1) / PAGE) * PAGE);
        data = await api.shortChapters({ limit: PAGE, offset });
      }
    } catch {
      if (alive) count.textContent = t("settings.covers-load-failed");
      return;
    }
    if (!alive) return;
    const min = data.minChars.toLocaleString();
    hint.textContent = t("settings.short-hint", { min });
    list.replaceChildren();
    boxes.clear();
    selected.clear();
    tools.classList.toggle("hide", !data.totalChapters);
    pager.classList.toggle("hide", data.totalChapters <= PAGE);
    if (!data.totalChapters) {
      count.textContent = t("settings.short-none", { min });
      return;
    }
    count.textContent = tn("settings.short-count", data.totalChapters, { works: data.totalWorks, min });
    const pages = Math.ceil(data.totalChapters / PAGE);
    pageLabel.textContent = t("settings.short-page", { page: Math.floor(offset / PAGE) + 1, pages });
    prev.disabled = offset <= 0;
    next.disabled = offset + PAGE >= data.totalChapters;
    for (const work of data.works) {
      const items = work.chapters.map((chapter) => {
        const box = el("input", {
          type: "checkbox",
          "aria-label": t("work.select-chapter", { title: chapter.title }),
          style: "margin-top:.25rem",
        });
        box.addEventListener("change", () => {
          if (box.checked) selected.add(chapter.id);
          else selected.delete(chapter.id);
          syncSelection();
        });
        boxes.set(chapter.id, box);
        selected.add(chapter.id);
        return el(
          "li",
          { style: "display:flex;align-items:flex-start;gap:.6rem;margin:.5rem 0" },
          box,
          el(
            "div",
            { style: "flex:1;min-width:0" },
            el(
              "a",
              { href: `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(chapter.slug)}` },
              `${chapter.title} · ${t("settings.short-chars", { n: chapter.chars.toLocaleString() })}`,
            ),
            el(
              "div",
              { class: "page-sub", style: "overflow-wrap:anywhere;white-space:pre-line" },
              chapter.preview || t("settings.short-empty"),
            ),
          ),
        );
      });
      list.append(
        el("h3", { style: "margin:.9rem 0 .2rem;font-size:1rem" }, work.title),
        el("ul", { style: "list-style:none;padding:0;margin:0" }, ...items),
      );
    }
    syncSelection();
  }

  /** One request per work; a failed work does not stop the others. */
  async function removeSelected() {
    if (busy || !selected.size) return;
    busy = true;
    syncSelection();
    let ok = 0;
    let failed = 0;
    for (const work of data.works) {
      const ids = work.chapters.map((chapter) => chapter.id).filter((id) => selected.has(id));
      if (!ids.length || !alive) continue;
      try {
        await api.deleteChapters(work.slug, ids);
        ok += ids.length;
      } catch {
        failed += ids.length;
      }
    }
    busy = false;
    if (!alive) return;
    status.textContent = t("settings.short-deleted", { ok, failed });
    if (ok) toast(status.textContent);
    await refresh();
  }

  toggleAll.addEventListener("click", () => {
    if (selected.size === boxes.size) selected.clear();
    else for (const id of boxes.keys()) selected.add(id);
    syncSelection();
  });
  prev.addEventListener("click", async () => {
    offset = Math.max(0, offset - PAGE);
    await refresh();
  });
  next.addEventListener("click", async () => {
    offset += PAGE;
    await refresh();
  });
  deleteBtn.addEventListener("click", () => {
    if (!selected.size) return;
    const cancel = el("button", { class: "btn", type: "button" }, t("action.cancel"));
    const confirm = el("button", { class: "btn btn-danger", type: "button" }, t("settings.short-delete-selected"));
    const dialog = sheet({
      title: t("settings.short-confirm-title"),
      body: el("p", {}, t("settings.short-confirm-body", { n: selected.size })),
      footer: [cancel, confirm],
    });
    cancel.addEventListener("click", () => dialog.close());
    confirm.addEventListener("click", async () => {
      dialog.close();
      await removeSelected();
    });
  });

  return {
    node,
    refresh,
    dispose() {
      alive = false;
    },
  };
}
