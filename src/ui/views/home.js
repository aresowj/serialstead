import { isDemo, demoNotice } from "../lib/demo.js";
/** Home / library view: continue reading, filters, grid or list. */

import { api } from "../lib/api.js";
import { $, debounce, el, formatWords, kindLabel, store, throttleRaf } from "../lib/dom.js";
import { getLocale, LOCALE_SHORT, LOCALES, scriptLabel, setLocale, t, tn } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { detectLang, LABELED_SCRIPTS } from "../lib/lang.js";
import { navigate } from "../lib/router.js";
import { parseTagInput } from "../lib/tags.js";
import { emptyState, sheet, skeletonGrid, toast, workCard } from "../components.js";

const FILTERS_KEY = "library.filters.v1";
const KINDS = () => [
  { value: "", label: t("kind.all") },
  { value: "novel", label: t("kind.novels") },
  { value: "article", label: t("kind.articles") },
  { value: "note", label: t("kind.notes") },
];
const STATUSES = () => [
  { value: "", label: t("status.any") },
  { value: "ongoing", label: t("status.ongoing") },
  { value: "completed", label: t("status.completed") },
  { value: "oneshot", label: t("status.oneshot") },
];
/** The worker's three catalog orders; anything else falls back to "updated". */
const SORTS = () => [
  { value: "updated", label: t("home.sort-updated") },
  { value: "id", label: t("home.sort-id") },
  { value: "progress", label: t("home.sort-progress") },
];
const sortValue = (value) => (SORTS().some((s) => s.value === value) ? value : "updated");

/**
 * The shelf a navigation away left behind. Back re-mounts this view, which
 * would otherwise refetch page 1 and land at the top, losing every page the
 * reader scrolled past. Only a history pop opts into it (`restoreShelf`), so an
 * ordinary mount always fetches and a work added or deleted meanwhile is never
 * hidden behind a stale snapshot.
 */
let shelfSnapshot = null;

export async function renderHome(root, { prefs, initialQuery = "", savePrefs, restoreShelf = false } = {}) {
  const saved = store.get(FILTERS_KEY, {}) ?? {};
  const urlParams = new URLSearchParams(location.search);
  const state = {
    kind: urlParams.get("kind") ?? saved.kind ?? "",
    status: urlParams.get("status") ?? saved.status ?? "",
    tag: urlParams.get("tag") ?? saved.tag ?? "",
    collection: urlParams.get("collection") ?? saved.collection ?? "",
    favorite: urlParams.get("favorite") === "1" || saved.favorite === true,
    sort: sortValue(urlParams.get("sort") ?? saved.sort),
    q: (initialQuery || saved.q || "").trim(),
    cursor: null,
    items: [],
    tags: [],
    collections: [],
    done: false,
    loading: false,
  };
  // The snapshot is valid only for the exact shelf it was taken from: a
  // different filter, sort or view is a different list.
  const shelfKey = () =>
    JSON.stringify([state.kind, state.status, state.tag, state.collection, state.favorite, state.sort, state.q, prefs?.view]);
  const cached = restoreShelf && shelfSnapshot?.key === shelfKey() ? shelfSnapshot : null;
  if (cached) {
    state.items = cached.items.slice();
    state.cursor = cached.cursor;
    state.done = cached.done;
  }

  root.replaceChildren();
  const page = el("div", { class: "wrap" });

  // Header
  const head = el(
    "header",
    { style: "display:flex;align-items:flex-start;justify-content:space-between;gap:.75rem;margin:.5rem 0 1rem" },
    el("div", {}, el("h1", { class: "page-title", style: "font-size:1.85rem" }, t("nav.library")), el("p", { class: "page-sub" }, isDemo() ? demoNotice : t("home.subtitle"))),
    el(
      "div",
      { style: "display:flex;gap:.15rem", role: "group", "aria-label": t("home.actions") },
      el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("home.random"),
        title: t("home.random"),
        html: icon("shuffle"),
        onclick: () => openRandom(),
      }),
      el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("home.new-work"),
        html: icon("plus"),
        onclick: () => openNewWork(),
      }),
      el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("home.import-text"),
        html: icon("import"),
        onclick: () => navigate("/import"),
      }),
      el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("nav.search"),
        html: icon("search"),
        onclick: () => navigate("/search"),
      }),
      el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("home.all-bookmarks"),
        html: icon("bookmark"),
        onclick: () => navigate("/bookmarks"),
      }),
      el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("nav.settings"),
        title: t("nav.settings"),
        html: icon("settings"),
        onclick: () => navigate("/settings"),
      }),
      el("button", {
        class: "icon-btn",
        type: "button",
        // One tap between the three shipped languages; the reader's Display
        // sheet has the same switch, and a stored choice wins on either side.
        "aria-label": t("reader.interface-language"),
        title: t("reader.interface-language"),
        text: LOCALE_SHORT[getLocale()],
        onclick: () => {
          const next = LOCALES[(LOCALES.indexOf(getLocale()) + 1) % LOCALES.length];
          if (setLocale(next)) location.reload();
        },
      }),
    ),
  );
  page.append(head);

  // Favorites shelf: the shortest way back to the works worth rereading.
  const favSection = el("section", { class: "hide favorites-shelf", "aria-labelledby": "favorites-h" });
  const favGrid = el("div", { class: "library-grid" });
  favSection.append(el("div", { class: "section-head" }, el("h2", { id: "favorites-h" }, t("home.favorites"))), favGrid);
  page.append(favSection);

  // Continue reading strip
  const continueSection = el("section", { "aria-labelledby": "continue-h" });
  continueSection.append(el("div", { class: "section-head" }, el("h2", { id: "continue-h" }, t("home.continue-reading"))));
  const continueStrip = el("div", { class: "continue-strip" });
  for (let i = 0; i < 3; i++) continueStrip.append(el("div", { class: "continue-card skeleton", style: "height:5.9rem;border:none" }));
  continueSection.append(continueStrip);
  page.append(continueSection);

  // Search
  const searchInput = el("input", {
    type: "search",
    placeholder: t("home.search-placeholder"),
    enterkeyhint: "search",
    autocomplete: "off",
    "aria-label": t("home.search-label"),
    value: state.q,
  });
  const clearSearch = el("button", {
    class: "search-clear hide",
    type: "button",
    "aria-label": t("home.search-clear"),
    title: t("home.search-clear"),
    html: icon("close"),
  });
  const syncSearchClear = () => clearSearch.classList.toggle("hide", !searchInput.value);
  const searchHint = el("p", { class: "search-hint hide", "aria-live": "polite" }, t("home.search-hint"));
  const syncSearchHint = () => searchHint.classList.toggle("hide", !state.q);

  /** The shelf filter also lives in the URL so a reload or Back restores it. */
  function syncQueryUrl(q) {
    const url = new URL(location.href);
    if (q) url.searchParams.set("q", q);
    else url.searchParams.delete("q");
    history.replaceState(history.state ?? {}, "", url);
  }

  /** Commits the typed shelf filter; the debounce keeps a fast typist to one fetch. */
  function applyQuery(value) {
    const q = value.trim();
    if (q === state.q) return;
    state.q = q;
    syncQueryUrl(q);
    saveFilters();
    syncSearchHint();
    reload();
  }
  const debouncedQuery = debounce(() => applyQuery(searchInput.value), 350);

  syncSearchClear();
  syncSearchHint();
  searchInput.addEventListener("input", () => {
    syncSearchClear();
    if (!searchInput.value.trim()) {
      debouncedQuery.cancel();
      applyQuery("");
      return;
    }
    debouncedQuery();
  });
  // Native search clear fires `search` on an empty field; Enter also fires it
  // with text, and the form's submit handler owns that navigation.
  searchInput.addEventListener("search", () => {
    if (searchInput.value.trim()) return;
    debouncedQuery.cancel();
    applyQuery("");
  });
  clearSearch.addEventListener("click", () => {
    searchInput.value = "";
    syncSearchClear();
    debouncedQuery.cancel();
    applyQuery("");
    searchInput.focus();
  });

  const searchForm = el(
    "form",
    {
      class: "searchbar",
      role: "search",
      onsubmit: (ev) => {
        ev.preventDefault();
        const q = searchInput.value.trim();
        if (q) {
          debouncedQuery.cancel();
          navigate(`/search?q=${encodeURIComponent(q)}`);
        }
      },
    },
    el("span", { html: icon("search") }),
    searchInput,
    clearSearch,
  );
  page.append(searchForm, searchHint);

  // Kinds + status chips
  const kindRow = el("div", { class: "chip-row", role: "group", "aria-label": t("home.filter-kind") });
  const statusRow = el("div", { class: "chip-row", role: "group", "aria-label": t("home.filter-status") });
  const tagRow = el("div", { class: "chip-row chip-row--wrap", role: "group", "aria-label": t("home.filter-tag") });
  const quickRow = el("div", { class: "chip-row", role: "group", "aria-label": t("home.quick-filters") });

  /** Picks one work at random from the shelf the current filters describe. */
  let randomBusy = false;
  async function openRandom() {
    if (randomBusy) return;
    randomBusy = true;
    try {
      const data = await api.works({
        kind: state.kind || undefined,
        status: state.status || undefined,
        tag: state.tag || undefined,
        collection: state.collection || undefined,
        favorite: state.favorite ? 1 : undefined,
        q: state.q || undefined,
        sort: "random",
        limit: 1,
      });
      const pick = data.items?.[0];
      if (!pick) toast(t("home.random-none"), { error: true });
      else navigate(`/w/${encodeURIComponent(pick.slug)}`);
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      randomBusy = false;
    }
  }

  function openNewWork() {
    const body = el("div", {});
    const field = (label, input) => el("label", { class: "settings-group" }, el("span", { class: "settings-label" }, label), input);
    const text = (placeholder, attrs = {}) => el("input", { class: "text-input", type: "text", placeholder, ...attrs });
    const picker = (options, value) => {
      const node = el("select", { class: "text-input" });
      for (const [key, label] of options) {
        const option = el("option", { value: key }, label);
        if (key === value) option.selected = true;
        node.append(option);
      }
      return node;
    };

    const title = text(t("newwork.field-title"), { "aria-label": t("newwork.field-title"), autocomplete: "off" });
    const author = text(t("newwork.field-author"), { "aria-label": t("newwork.label-author"), autocomplete: "off" });
    const kind = picker([["novel", t("kind.novel")], ["article", t("kind.article")], ["note", t("kind.note")]], "novel");
    const status = picker([["ongoing", t("status.ongoing")], ["completed", t("status.completed")], ["oneshot", t("status.oneshot")]], "completed");
    const summary = el("textarea", { class: "text-input", rows: "3", placeholder: t("newwork.field-summary"), "aria-label": t("newwork.label-summary") });
    const lang = picker([["auto", scriptLabel("auto")], ...LABELED_SCRIPTS.map((code) => [code, scriptLabel(code)])], "auto");
    const tags = text(t("newwork.field-tags"), { "aria-label": t("newwork.label-tags"), autocomplete: "off" });
    const chapter = el("textarea", {
      class: "text-input",
      rows: "8",
      placeholder: t("newwork.field-chapter"),
      "aria-label": t("newwork.label-chapter"),
    });

    const save = el("button", { class: "btn btn-primary", type: "button", disabled: isDemo() }, t("newwork.create"));
    let dialog;
    const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
    save.addEventListener("click", async () => {
      if (!title.value.trim()) {
        toast(t("newwork.needs-title"), { error: true });
        title.focus();
        return;
      }
      save.disabled = true;
      save.textContent = t("newwork.creating");
      try {
        const chapterBody = chapter.value;
        const result = await api.createWork({
          title: title.value.trim(),
          author: author.value.trim() || undefined,
          kind: kind.value,
          status: status.value,
          summary: summary.value.trim() || undefined,
          lang: lang.value === "auto" ? detectLang(chapterBody) : lang.value,
          tags: parseTagInput(tags.value),
          chapter: chapterBody.trim() ? { title: title.value.trim(), body: chapterBody } : undefined,
        });
        dialog.close();
        toast(t("newwork.created"));
        navigate(`/w/${encodeURIComponent(result.work.slug)}`);
      } catch (err) {
        toast(err.message, { error: true });
        save.disabled = false;
        save.textContent = t("newwork.create");
      }
    });

    body.append(
      field(t("newwork.field-title"), title),
      field(t("newwork.label-author"), author),
      field(t("import.kind"), kind),
      field(t("import.status"), status),
      field(t("newwork.label-summary"), summary),
      field(t("newwork.label-language"), lang),
      field(t("newwork.label-tags"), tags),
      field(t("newwork.label-chapter"), chapter),
    );
    if (isDemo()) body.prepend(el("p", { class: "page-sub" }, demoNotice));
    dialog = sheet({ title: t("newwork.title"), body, footer: [cancel, save], initialFocus: title });
  }

  function openTagManager() {
    const body = el("div", {});
    const dialog = sheet({ title: t("tags.title"), body });
    /** Names picked for a merge; they outlive a `refresh()` re-render. */
    const picked = new Set();
    /** Rewired by `refresh()` once the list (and the bar) exist again. */
    let syncBar = () => {};

    async function refresh() {
      body.replaceChildren(el("p", { class: "page-sub" }, t("tags.loading")));
      try {
        const data = await api.taxonomy();
        const tags = data.tags ?? [];
        // A tag deleted (or folded away) while it was picked must not ride into
        // the next merge request as a name the library no longer has.
        const present = new Set(tags.map((tag) => tag.name));
        for (const name of [...picked]) if (!present.has(name)) picked.delete(name);

        const list = el("ul", { class: "bm-list" });
        for (const tag of tags) {
          const pick = el("input", { class: "tag-pick", type: "checkbox", "aria-label": t("tags.select", { name: tag.name }) });
          pick.checked = picked.has(tag.name);
          pick.addEventListener("change", () => {
            if (pick.checked) picked.add(tag.name);
            else picked.delete(tag.name);
            syncBar();
          });
          // Aliases of this tag, each removable on its own; the tag row itself
          // is untouched. An older taxonomy answer may not carry them yet.
          const aliasChips = (tag.aliases ?? []).map((alias) => {
            const remove = el("button", {
              class: "tag-alias-remove",
              type: "button",
              "aria-label": t("tags.remove-alias", { alias }),
              title: t("tags.remove-alias", { alias }),
              text: "×",
            });
            remove.addEventListener("click", async () => {
              remove.disabled = true;
              try {
                await api.deleteTagAlias(alias);
                toast(t("tags.alias-removed", { alias }));
                await refresh();
              } catch (err) {
                toast(err.message, { error: true });
                remove.disabled = false;
              }
            });
            return el("span", { class: "tag-alias-chip" }, `#${alias}`, remove);
          });
          const main = el("div", { class: "bm-main" },
            el("div", { class: "bm-label" }, `#${tag.name}`),
            el("div", { class: "bm-meta" }, tn("tags.count", tag.count)),
            aliasChips.length ? el("div", { class: "tag-aliases" }, ...aliasChips) : null,
          );
          const renameBtn = el("button", { class: "btn btn-sm", type: "button" }, t("tags.rename"));
          renameBtn.addEventListener("click", () => openRename(tag));
          const aliasBtn = el("button", { class: "btn btn-sm", type: "button" }, t("tags.add-alias"));
          aliasBtn.addEventListener("click", () => openAddAlias(tag));
          // Delete every work under this tag (two taps, like deleting the tag
          // itself). The tag stays behind on zero works.
          const deleteWorksBtn = el(
            "button",
            { class: "btn btn-sm", type: "button" },
            t("tags.delete-works"),
          );
          deleteWorksBtn.disabled = tag.count === 0;
          deleteWorksBtn.setAttribute("aria-label", t("tags.delete-works-from", { name: tag.name, n: tag.count }));
          let worksArmed = false;
          let worksTimer = null;
          const disarmWorks = () => {
            worksArmed = false;
            if (worksTimer) clearTimeout(worksTimer);
            worksTimer = null;
            deleteWorksBtn.style.color = "";
            deleteWorksBtn.setAttribute("aria-label", t("tags.delete-works-from", { name: tag.name, n: tag.count }));
            deleteWorksBtn.title = "";
          };
          deleteWorksBtn.addEventListener("click", async () => {
            if (!worksArmed) {
              worksArmed = true;
              deleteWorksBtn.style.color = "var(--danger)";
              deleteWorksBtn.title = t("tags.tap-again-works");
              toast(t("tags.armed-works-toast", { name: tag.name, n: tag.count }));
              worksTimer = setTimeout(disarmWorks, 5000);
              return;
            }
            deleteWorksBtn.disabled = true;
            try {
              const result = await api.deleteTagWorks(tag.name);
              disarmWorks();
              toast(t("tags.works-deleted", { name: result.name, n: result.deleted }));
              await refresh();
              await loadTaxonomy();
              reload();
            } catch (err) {
              toast(err.message, { error: true });
              disarmWorks();
              deleteWorksBtn.disabled = false;
            }
          });
          const deleteBtn = el("button", { class: "icon-btn", type: "button", "aria-label": t("tags.delete", { name: tag.name }), html: icon("trash") });
          let armed = false;
          let disarmTimer = null;
          // A second tap five minutes later is not confirming a decision made
          // now, so the armed state expires and the button says when it is armed.
          const disarm = () => {
            armed = false;
            if (disarmTimer) clearTimeout(disarmTimer);
            disarmTimer = null;
            deleteBtn.style.color = "";
            deleteBtn.setAttribute("aria-label", t("tags.delete", { name: tag.name }));
            deleteBtn.title = "";
          };
          deleteBtn.addEventListener("click", async () => {
            if (tag.count > 0 && !armed) {
              armed = true;
              deleteBtn.style.color = "var(--danger)";
              deleteBtn.setAttribute("aria-label", t("tags.delete-from", { name: tag.name, n: tag.count }));
              deleteBtn.title = t("tags.tap-again");
              toast(t("tags.armed-toast", { name: tag.name, n: tag.count }));
              disarmTimer = setTimeout(disarm, 5000);
              return;
            }
            try {
              await api.deleteTag(tag.name, tag.count > 0);
              disarm();
              toast(t("tags.deleted", { name: tag.name }));
              await refresh();
              await loadTaxonomy();
            } catch (err) {
              toast(err.message, { error: true });
              disarm();
            }
          });
          list.append(el("li", { class: "bm-item" }, pick, main, el("div", { class: "bm-actions" }, renameBtn, aliasBtn, deleteWorksBtn, deleteBtn)));
        }
        if (!tags.length) {
          list.append(el("li", { class: "bm-item" }, el("div", { class: "bm-main" }, el("div", { class: "bm-label" }, t("tags.none")))));
        }
        const pickedTags = () => tags.filter((tag) => picked.has(tag.name));
        const count = el("span", { class: "tag-merge-count" }, t("tags.selected", { n: pickedTags().length }));
        const run = el("button", { class: "btn btn-sm tag-merge-run", type: "button" }, t("tags.merge-selected"));
        run.disabled = pickedTags().length < 2;
        run.addEventListener("click", () => openMerge(pickedTags()));
        syncBar = () => {
          const n = pickedTags().length;
          count.textContent = t("tags.selected", { n });
          run.disabled = n < 2;
        };
        body.replaceChildren(
          el("p", { class: "page-sub" }, t("tags.intro")),
          tags.length ? el("div", { class: "tag-merge-bar" }, count, run) : null,
          list,
        );
      } catch (err) {
        body.replaceChildren(emptyState(t("tags.load-failed"), err.message, { iconName: "alert" }));
      }
    }

    function openRename(tag) {
      const input = el("input", { class: "text-input", type: "text", value: tag.name, "aria-label": t("tags.new-name-label") });
      const save = el("button", { class: "btn btn-primary", type: "button" }, t("action.save"));
      const renameDialog = sheet({
        title: t("tags.rename-title", { name: tag.name }),
        body: el("div", { class: "settings-group" }, input,
          el("div", { style: "display:flex;gap:.5rem;justify-content:flex-end;margin-top:.6rem" },
            el("button", { class: "btn", type: "button", onclick: () => renameDialog.close() }, t("action.cancel")),
            save,
          )),
        initialFocus: () => input.select(),
      });
      save.addEventListener("click", async () => {
        const value = input.value.trim();
        if (!value || value === tag.name) {
          renameDialog.close();
          return;
        }
        save.disabled = true;
        try {
          const result = await api.renameTag({ from: tag.name, to: value });
          renameDialog.close();
          toast(result.merged ? t("tags.merged-into", { name: result.name }) : t("tags.renamed-to", { name: result.name }));
          await refresh();
          await loadTaxonomy();
        } catch (err) {
          toast(err.message, { error: true });
          save.disabled = false;
        }
      });
    }

    /** Point a new name at this tag: typing it anywhere assigns this tag. */
    function openAddAlias(tag) {
      const input = el("input", { class: "text-input", type: "text", value: "", "aria-label": t("tags.new-alias-label") });
      const save = el("button", { class: "btn btn-primary", type: "button" }, t("action.save"));
      const aliasDialog = sheet({
        title: t("tags.add-alias-title", { name: tag.name }),
        body: el("div", { class: "settings-group" }, input,
          el("div", { style: "display:flex;gap:.5rem;justify-content:flex-end;margin-top:.6rem" },
            el("button", { class: "btn", type: "button", onclick: () => aliasDialog.close() }, t("action.cancel")),
            save,
          )),
        initialFocus: input,
      });
      save.addEventListener("click", async () => {
        const value = input.value.trim();
        if (!value) {
          aliasDialog.close();
          return;
        }
        save.disabled = true;
        try {
          const result = await api.createTagAlias({ alias: value, tag: tag.name });
          aliasDialog.close();
          toast(t("tags.alias-added", { alias: result.alias, name: result.tag }));
          await refresh();
        } catch (err) {
          toast(err.message, { error: true });
          save.disabled = false;
        }
      });
    }

    /** Fold the picked tags into one survivor: an existing name or a new one. */
    function openMerge(tags) {
      const names = tags.map((tag) => tag.name);
      const input = el("input", { class: "text-input", type: "text", "aria-label": t("tags.new-name-label"), placeholder: t("tags.new-name-label"), disabled: true });
      const radios = [];
      const group = el("div", { class: "settings-group tag-merge-targets" });
      // jsdom and browsers both group radios by `name`, but the sheet is explicit
      // about it so the enabled state of the new-name field cannot drift.
      const choose = (radio) => {
        for (const other of radios) other.checked = other === radio;
        input.disabled = radio.dataset.kind !== "new";
      };
      const targetRow = (radio, label, extra) =>
        el("div", { class: "tag-merge-choice" }, el("label", { class: "tag-merge-pick" }, radio, el("span", {}, label)), extra);

      for (const [index, tag] of tags.entries()) {
        const radio = el("input", {
          class: "tag-merge-target", type: "radio", name: "tag-merge-target", value: tag.name,
          "aria-label": t("tags.merge-into", { name: tag.name }), checked: index === 0,
        });
        radio.dataset.kind = "name";
        radio.addEventListener("change", () => choose(radio));
        radios.push(radio);
        group.append(targetRow(radio, `#${tag.name}`, el("span", { class: "tag-merge-uses" }, tn("tags.count", tag.count))));
      }
      const newRadio = el("input", { class: "tag-merge-target", type: "radio", name: "tag-merge-target", value: "", "aria-label": t("tags.use-new-name") });
      newRadio.dataset.kind = "new";
      newRadio.addEventListener("change", () => choose(newRadio));
      radios.push(newRadio);
      group.append(targetRow(newRadio, t("tags.new-name"), input));

      const confirm = el("button", { class: "btn btn-primary", type: "button" }, t("tags.merge-tags"));
      const mergeDialog = sheet({
        title: t("tags.merge-title", { n: names.length }),
        body: el("div", {},
          el("p", { class: "page-sub" }, t("tags.merge-intro", { names: names.map((name) => `#${name}`).join(", ") })),
          group,
          el("div", { style: "display:flex;gap:.5rem;justify-content:flex-end;margin-top:.6rem" },
            el("button", { class: "btn", type: "button", onclick: () => mergeDialog.close() }, t("action.cancel")),
            confirm,
          )),
      });
      confirm.addEventListener("click", async () => {
        const chosen = radios.find((radio) => radio.checked) ?? radios[0];
        const target = chosen.dataset.kind === "new" ? input.value.trim() : chosen.value;
        if (!target) {
          toast(t("tags.merge-needs-name"), { error: true });
          return;
        }
        confirm.disabled = true;
        try {
          const result = await api.mergeTags({ from: names, to: target });
          mergeDialog.close();
          picked.clear();
          toast(t("tags.merge-done", { n: result.sources, name: result.name }));
          await refresh();
          await loadTaxonomy();
        } catch (err) {
          toast(err.message, { error: true });
          confirm.disabled = false;
        }
      });
    }

    refresh();
    return dialog;
  }

  async function toggleFavorite(work, next) {
    await api.setFavorite(work.slug, next);
    work.favorite = next;
    const item = state.items.find((w) => w.slug === work.slug);
    if (item) item.favorite = next;
    await loadFavorites();
  }

  async function loadFavorites() {
    // With the favorites filter on, the grid below already is that list.
    if (state.favorite) {
      favSection.classList.add("hide");
      return;
    }
    try {
      const data = await api.works({ favorite: 1, sort: "updated", limit: 8 });
      const items = data.items ?? [];
      favGrid.replaceChildren(...items.map((w) => workCard(w, prefs, toggleFavorite)));
      favSection.classList.toggle("hide", items.length === 0);
    } catch {
      favSection.classList.add("hide");
    }
  }

  function renderChips() {
    quickRow.replaceChildren(
      el("button", {
        class: "chip",
        type: "button",
        "aria-pressed": String(state.favorite),
        html: `${icon("star")}<span>${t("home.favorites")}</span>`,
        onclick: () => {
          state.favorite = !state.favorite;
          saveFilters();
          renderChips();
          reload();
        },
      }),
    );
    kindRow.replaceChildren(
      ...KINDS().map((k) =>
        el("button", {
          class: "chip",
          type: "button",
          "aria-pressed": String(state.kind === k.value),
          onclick: () => {
            state.kind = k.value;
            saveFilters();
            renderChips();
            reload();
          },
        }, k.label),
      ),
    );
    statusRow.replaceChildren(
      ...STATUSES().map((s) =>
        el("button", {
          class: "chip",
          type: "button",
          "aria-pressed": String(state.status === s.value),
          onclick: () => {
            state.status = s.value;
            saveFilters();
            renderChips();
            reload();
          },
        }, s.label),
      ),
    );
    tagRow.replaceChildren(
      el("button", {
        class: "chip",
        type: "button",
        "aria-pressed": String(!state.tag),
        onclick: () => {
          state.tag = "";
          saveFilters();
          renderChips();
          reload();
        },
      }, t("home.all-tags")),
      ...state.tags.map((t) =>
        el("button", {
          class: "chip",
          type: "button",
          "aria-pressed": String(state.tag === t),
          onclick: () => {
            state.tag = state.tag === t ? "" : t;
            saveFilters();
            renderChips();
            reload();
          },
        }, `#${t}`),
      ),
      el("button", {
        class: "chip",
        type: "button",
        onclick: () => openTagManager(),
      }, t("home.manage-tags")),
    );

    collectionRow.replaceChildren(
      el("button", {
        class: "chip",
        type: "button",
        "aria-pressed": String(!state.collection),
        onclick: () => {
          state.collection = "";
          saveFilters();
          renderChips();
          reload();
        },
      }, t("home.all-collections")),
      ...state.collections.map((c) =>
        el("button", {
          class: "chip",
          type: "button",
          "aria-pressed": String(state.collection === c.slug),
          onclick: () => {
            state.collection = state.collection === c.slug ? "" : c.slug;
            saveFilters();
            renderChips();
            reload();
          },
        }, c.title || c.slug),
      ),
    );
    collectionRow.classList.toggle("hide", state.collections.length === 0);
  }

  function saveFilters() {
    store.set(FILTERS_KEY, {
      kind: state.kind,
      status: state.status,
      tag: state.tag,
      collection: state.collection,
      favorite: state.favorite,
      sort: state.sort,
      q: state.q,
    });
  }

  const collectionRow = el("div", { class: "chip-row", role: "group", "aria-label": t("home.filter-collection") });
  page.append(quickRow, kindRow, statusRow, tagRow, collectionRow);

  // Grid
  const sortSelect = el("select", { class: "text-input sort-select", "aria-label": t("home.sort") });
  for (const option of SORTS()) {
    const node = el("option", { value: option.value }, option.label);
    if (option.value === state.sort) node.selected = true;
    sortSelect.append(node);
  }
  sortSelect.addEventListener("change", () => {
    state.sort = sortValue(sortSelect.value);
    saveFilters();
    reload();
  });
  const gridHead = el("div", { class: "section-head" }, el("h2", {}, t("home.all-works")));
  const viewToggle = el("button", {
    class: "icon-btn",
    type: "button",
    "aria-label": prefs.view === "list" ? t("home.switch-to-grid") : t("home.switch-to-list"),
    title: prefs.view === "list" ? t("home.switch-to-grid") : t("home.switch-to-list"),
    html: icon(prefs.view === "grid" ? "rows" : "grid"),
    onclick: () => {
      prefs.view = prefs.view === "grid" ? "list" : "grid";
      savePrefs?.(prefs);
      onViewChange?.(prefs);
      const isList = prefs.view === "list";
      gridWrap.classList.toggle("list-view", isList);
      viewToggle.innerHTML = icon(isList ? "grid" : "rows");
      viewToggle.setAttribute("aria-label", isList ? t("home.switch-to-grid") : t("home.switch-to-list"));
      viewToggle.title = isList ? t("home.switch-to-grid") : t("home.switch-to-list");
      rerenderGrid();
    },
  });
  gridHead.append(el("div", { class: "section-tools" }, sortSelect, viewToggle));
  const gridWrap = el("div", { class: prefs.view === "list" ? "list-view" : "" });
  const grid = el("div", { class: "library-grid" });
  // Cards already in the DOM. Load more appends past this mark so a page of
  // fresh works never tears down the cards the reader is looking at.
  let paintedCount = 0;
  grid.append(skeletonGrid(8));
  const loadMore = el("div", { class: "load-more" });
  gridWrap.append(grid, loadMore);
  page.append(gridHead, gridWrap);
  root.append(page);
  // A restored shelf paints immediately: no skeletons, no refetch, and the
  // shell can now put the page back where the reader left it.
  if (cached) {
    rerenderGrid();
    renderLoadMore();
  }

  let onViewChange = null;

  const hasFilters = () => Boolean(state.kind || state.status || state.tag || state.collection || state.favorite || state.q);

  function clearFilters() {
    state.kind = "";
    state.status = "";
    state.tag = "";
    state.collection = "";
    state.favorite = false;
    state.q = "";
    searchInput.value = "";
    syncSearchClear();
    debouncedQuery.cancel();
    syncQueryUrl("");
    syncSearchHint();
    saveFilters();
    renderChips();
    reload();
  }

  function rerenderGrid({ append = false } = {}) {
    if (!state.items.length) {
      paintedCount = 0;
      grid.replaceChildren(
        hasFilters()
          ? emptyState(t("home.empty-filtered-title"), t("home.empty-filtered-body"), {
              iconName: "search",
              action: el("button", { class: "btn", type: "button", onclick: clearFilters }, t("home.clear-filters")),
            })
          : emptyState(t("home.empty-title"), t("home.empty-body"), {
              iconName: "book",
              action: el("div", { style: "display:flex;gap:.5rem;flex-wrap:wrap;justify-content:center" },
                el("a", { class: "btn btn-primary", href: "/import" }, t("home.import-text")),
                el("button", { class: "btn", type: "button", onclick: () => openNewWork() }, t("home.new-work")),
              ),
            }),
      );
      return;
    }
    // Only extend when the grid still holds the earlier prefix; a rebuild
    // (filter, sort, view, restore) replaces the whole shelf as before.
    if (append && paintedCount > 0 && paintedCount <= state.items.length) {
      const fresh = state.items.slice(paintedCount).map((w) => workCard(w, prefs, toggleFavorite));
      grid.append(...fresh);
      paintedCount = state.items.length;
      return;
    }
    paintedCount = state.items.length;
    grid.replaceChildren(...state.items.map((w) => workCard(w, prefs, toggleFavorite)));
  }

  function renderLoadMore() {
    loadMore.replaceChildren();
    if (state.done || !state.items.length) return;
    loadMore.append(el("button", { class: "btn", type: "button", onclick: () => loadPage() }, t("action.load-more")));
  }

  // A page is fetched with the filters read at request time, so a chip tapped
  // while one is in flight would otherwise let that stale answer paint the grid
  // under the new chip state. `loadSeq` lets a settled page tell whether the
  // filters have moved on since it was asked for, and `pendingReload` records
  // that a fetch of the current filters is owed once it lands — successive taps
  // collapse into the one reload that flag already queued.
  let loadSeq = 0;
  let pendingReload = false;
  let destroyed = false;

  async function reload() {
    loadSeq++;
    state.cursor = null;
    state.items = [];
    state.done = false;
    paintedCount = 0;
    grid.replaceChildren(skeletonGrid(8));
    loadMore.replaceChildren();
    // Bailing here is the whole fix: asking for the new filters while a page is
    // in flight would double-load, so the in-flight page's `finally` runs it.
    if (state.loading) {
      pendingReload = true;
      return;
    }
    await loadPage();
  }

  async function loadPage() {
    if (destroyed || state.loading || state.done) return;
    const seq = loadSeq;
    const discard = () => destroyed || seq !== loadSeq;
    // A truthy cursor means this is a later page that should extend the cards
    // already painted instead of rebuilding them.
    const appendPage = Boolean(state.cursor);
    state.loading = true;
    loadMore.replaceChildren(el("span", { class: "page-sub" }, t("home.loading")));
    try {
      const data = await api.works({
        kind: state.kind || undefined,
        status: state.status || undefined,
        tag: state.tag || undefined,
        collection: state.collection || undefined,
        favorite: state.favorite ? 1 : undefined,
        q: state.q || undefined,
        sort: state.sort,
        limit: 24,
        cursor: state.cursor || undefined,
      });
      // The filters changed (or the view navigated away) mid-flight: this answer
      // is not the grid's, so it touches no state and no DOM.
      if (discard()) return;
      state.items.push(...data.items);
      state.cursor = data.nextCursor;
      state.done = !data.nextCursor;
      rerenderGrid({ append: appendPage });
      renderLoadMore();
      // Fallback tag list if /api/taxonomy failed.
      if (!state.tags.length) {
        const tags = new Set();
        for (const w of state.items) for (const t of w.tags ?? []) tags.add(t);
        if (tags.size) {
          state.tags = [...tags].sort();
          renderChips();
        }
      }
    } catch (err) {
      // A reload is already queued to ask for the current filters; let it report
      // its own failure instead of painting this one's under the new chips.
      if (discard()) return;
      paintedCount = 0;
      grid.replaceChildren(
        emptyState(t("home.load-failed"), err.message || t("home.load-failed-hint"), { iconName: "alert" }),
      );
      loadMore.replaceChildren(
        el("button", { class: "btn", type: "button", onclick: () => reload() }, t("action.retry")),
      );
    } finally {
      state.loading = false;
      if (pendingReload && !destroyed) {
        pendingReload = false;
        // Unawaited, like the chip handlers' own calls to reload(): the settled
        // page is done with, and the owed fetch runs as its own chain.
        reload();
      }
    }
  }

  // Infinite scroll via sentinel
  const sentinel = el("div", { style: "height:1px" });
  page.append(sentinel);
  let scrollObserver = null;
  if ("IntersectionObserver" in window) {
    scrollObserver = new IntersectionObserver(
      throttleRaf((entries) => {
        if (entries.some((e) => e.isIntersecting) && !state.done && !state.loading) loadPage();
      }),
      { rootMargin: "600px 0px" },
    );
    scrollObserver.observe(sentinel);
  }

  async function loadTaxonomy() {
    try {
      const data = await api.taxonomy();
      state.tags = (data.tags ?? []).map((t) => t.name);
      state.collections = data.collections ?? [];
      renderChips();
    } catch {
      /* tags fall back to loaded works */
    }
  }

  async function loadContinue() {
    try {
      const data = await api.works({ sort: "progress", limit: 8 });
      const withProgress = data.items.filter((w) => w.progress);
      continueStrip.replaceChildren();
      if (!withProgress.length) {
        continueSection.classList.add("hide");
        return;
      }
      continueSection.classList.remove("hide");
      for (const w of withProgress.slice(0, 6)) {
        const { continueCard } = await import("../components.js");
        continueStrip.append(continueCard(w));
      }
    } catch {
      continueSection.classList.add("hide");
    }
  }

  renderChips();
  const initialLoads = [loadContinue(), loadTaxonomy(), loadFavorites()];
  // A restored shelf is already on screen; fetching page 1 again would replace
  // it with skeletons and throw away the pages scrolled past.
  if (!cached) initialLoads.push(loadPage());
  await Promise.all(initialLoads);

  return {
    onPrefsChange(fn) {
      onViewChange = fn;
    },
    destroy(opts) {
      // The observer is not short-lived with the view: it keeps this closure (and
      // the sentinel it watches) reachable after the route has moved on, and a
      // reload it queued would still fetch and paint a detached grid.
      destroyed = true;
      pendingReload = false;
      debouncedQuery.cancel();
      scrollObserver?.disconnect();
      scrollObserver = null;
      // Never snapshot a render the reader did not see, nor one still waiting
      // for its first page: restoring that would show an empty shelf and skip
      // the fetch that would fill it.
      if (!opts?.stale && state.items.length) {
        shelfSnapshot = { key: shelfKey(), items: state.items, cursor: state.cursor, done: state.done };
      }
    },
  };
}
