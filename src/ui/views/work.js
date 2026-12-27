/** Work detail: metadata, summary, chapter TOC, bookmarks summary. */

import { api } from "../lib/api.js";
import { artOptionsPanel, createPrepareLoop } from "../lib/art.js";
import { el, formatCount, formatDate, formatRelative, formatWords, kindLabel, statusLabel } from "../lib/dom.js";
import { scriptLabel, t, tn } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { LABELED_SCRIPTS } from "../lib/lang.js";
import { navigate } from "../lib/router.js";
import { parseTagInput } from "../lib/tags.js";
import { coverNode, emptyState, favoriteButton, openCoverViewer, sheet, toast } from "../components.js";

export async function renderWork(
  root,
  slug,
  { prefs, setTitle = (t) => { document.title = t; } },
) {
  root.replaceChildren(el("div", { class: "wrap" }, el("div", { class: "skeleton", style: "height:12rem;margin-top:1rem" })));

  let data;
  try {
    data = await api.work(slug);
  } catch (err) {
    root.replaceChildren(
      el(
        "div",
        { class: "wrap" },
        emptyState(
          err.status === 404 ? t("work.not-found") : t("work.load-failed"),
          err.status === 404 ? t("work.not-found-body") : err.message,
          { iconName: "alert" },
        ),
      ),
    );
    return;
  }

  const { work, chapters, tags, tagDetails, collections, progress, bookmarkCount } = data;
  // An offline copy of this detail can predate the count, so treat it as
  // missing rather than zero-and-new.
  const newChapters = Number(data.newChapters ?? 0);
  // Through the shell: a detail that arrives after the user navigated away must
  // not rename the tab of the view they moved to.
  setTitle(t("title.work", { work: work.title }));

  const details = tagDetails ?? (tags ?? []).map((name) => ({ name, fromCli: false, fromWeb: true }));
  const currentTags = () => details.map((tag) => tag.name);

  async function saveTags(names) {
    try {
      await api.setWorkTags(work.slug, names);
      toast(t("work.tag-added"));
      location.reload();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  function openTagEditor() {
    const input = el("input", { class: "text-input", type: "text", value: currentTags().join(", "), "aria-label": t("newwork.label-tags") });
    const suggestions = el("div", { class: "chip-row" });
    const dialog = sheet({
      title: t("work.edit-tags"),
      body: el("div", { class: "settings-group" },
        el("p", { class: "page-sub" },
          t("work.edit-tags-hint")),
        input,
        suggestions,
        el("div", { style: "display:flex;gap:.5rem;justify-content:flex-end;margin-top:.6rem" },
          el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel")),
          el("button", {
            class: "btn btn-primary",
            type: "button",
            onclick: () => {
              const names = parseTagInput(input.value);
              dialog.close();
              saveTags(names);
            },
          }, t("action.save")),
        ),
      ),
      initialFocus: input,
    });
    api.taxonomy().then((data) => {
      const present = new Set(currentTags());
      for (const tag of data.tags ?? []) {
        if (present.has(tag.name)) continue;
        suggestions.append(el("button", {
          class: "chip",
          type: "button",
          onclick: () => {
            const parts = parseTagInput(input.value);
            if (!parts.includes(tag.name)) parts.push(tag.name);
            input.value = parts.join(" ");
          },
        }, `#${tag.name}`));
      }
    }).catch(() => {});
  }

  /**
   * The AI assist review sheet. Nothing was written to get here: the draft came
   * back from `POST /api/works/:slug/ai/suggest`, and only Apply saves — the
   * summary through the ordinary metadata PATCH, the tags through the ordinary
   * browser-tag PUT. Cancelling writes nothing.
   */
  function openAiSheet(suggestion) {
    const summary = el("textarea", {
      class: "text-input",
      rows: "6",
      "aria-label": t("work.ai-summary-label"),
      placeholder: t("work.ai-summary-placeholder"),
    });
    summary.value = suggestion.summary;

    // Every suggestion starts selected; deselecting a pill drops it from the
    // merge. A tag the work already carries is shown pressed and inert, because
    // adding it again would only re-claim a work.yaml tag as a browser tag.
    const existing = new Set(currentTags());
    const browserTags = details.filter((tag) => tag.fromWeb).map((tag) => tag.name);
    const browserSet = new Set(browserTags);
    const chosen = new Set();
    const pills = el("div", { class: "chip-row", role: "group", "aria-label": t("work.suggested-tags") });
    for (const tag of suggestion.tags) {
      const present = existing.has(tag);
      const pill = el("button", {
        class: "chip",
        type: "button",
        "aria-pressed": "true",
        disabled: present,
        title: present ? t("work.already-on-work") : null,
      }, `#${tag}`);
      if (present) {
        // A browser-owned tag the model also suggests stays selected, so
        // overriding keeps it. A work.yaml-only tag is left out: the server
        // keeps it either way, and sending it would re-claim it as a browser tag.
        if (browserSet.has(tag)) chosen.add(tag);
        pills.append(pill);
        continue;
      }
      chosen.add(tag);
      pill.addEventListener("click", () => {
        if (chosen.has(tag)) chosen.delete(tag);
        else chosen.add(tag);
        pill.setAttribute("aria-pressed", String(chosen.has(tag)));
      });
      pills.append(pill);
    }

    // Merging is the default: the draft adds to whatever the browser already
    // holds. Ticking this replaces that browser-owned set with the selected
    // suggestions instead. work.yaml tags are kept in both modes.
    const replace = el("input", {
      type: "checkbox",
      "aria-label": t("work.replace-tags"),
    });
    const replaceRow = browserTags.length
      ? el("div", { class: "settings-group" },
          el("label", { class: "settings-label", style: "display:flex;align-items:center;gap:.5rem;cursor:pointer" },
            replace, t("work.replace-tags")),
          el("p", { class: "page-sub" }, t("work.replace-tags-hint")),
        )
      : null;

    const apply = el("button", { class: "btn btn-primary", type: "button" }, t("work.apply"));
    let dialog;
    const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
    dialog = sheet({
      title: t("work.ai-summary"),
      body: el("div", { class: "edit-sheet" },
        el("p", { class: "page-sub" }, t("work.ai-summary-hint")),
        el("span", { class: "settings-label" }, t("newwork.label-summary")),
        summary,
        el("span", { class: "settings-label" }, t("work.suggested-tags")),
        suggestion.tags.length
          ? pills
          : el("p", { class: "page-sub" }, t("work.no-tags-suggested")),
        replaceRow,
        el("p", { class: "page-sub" }, t("work.yaml-kept")),
      ),
      footer: [cancel, apply],
      initialFocus: summary,
    });

    apply.addEventListener("click", async () => {
      apply.disabled = true;
      const text = summary.value.trim();
      // `PUT /tags` replaces the browser-owned set, so unless the reader asked
      // to replace it, the tags already there have to ride along; CLI-only tags
      // stay out and untouched.
      const merged = replace.checked ? [] : [...browserTags];
      for (const tag of chosen) if (!merged.includes(tag)) merged.push(tag);
      const tagsChanged = merged.length !== browserTags.length
        || merged.some((tag) => !browserSet.has(tag));
      try {
        if (text !== (work.summary || "")) await api.updateWork(work.slug, { summary: text || null });
        if (tagsChanged) await api.setWorkTags(work.slug, merged);
        dialog.close();
        toast(t("work.ai-applied"));
        location.reload();
      } catch (err) {
        toast(err.message, { error: true });
        apply.disabled = false;
      }
    });
  }

  /** Ask for a draft. The button carries the loading state; no sheet is built until an answer arrives. */
  function summarizeButton() {
    const button = el("button", { class: "btn", type: "button" }, t("work.summarize"));
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = t("work.summarizing");
      try {
        const suggestion = await api.aiSuggest(work.slug);
        openAiSheet({ summary: String(suggestion?.summary ?? ""), tags: (suggestion?.tags ?? []).map(String) });
      } catch (err) {
        toast(err.message, { error: true });
      } finally {
        button.disabled = false;
        button.textContent = t("work.summarize");
      }
    });
    return button;
  }

  /**
   * The work's bookmarks, all of them, in a sheet.
   *
   * This cannot be a link into the reader with the drawer open: the reader's
   * drawer lists only the chapter it is showing (`b.chapter_id === chapter.id`),
   * while the button's count is the whole work. A work with marks in chapters 3
   * and 12 opened chapter 1 on an empty tab. The list comes from
   * `/api/works/:slug/bookmarks` instead, and every row goes to its own chapter.
   */
  function openBookmarkSheet() {
    const body = el("div", {});
    const dialog = sheet({ title: t("work.bookmarks", { n: bookmarkCount }), body });
    body.replaceChildren(
      el("div", { class: "skeleton", style: "height:4.5rem;margin-bottom:.5rem" }),
      el("div", { class: "skeleton", style: "height:4.5rem" }),
    );
    api.workBookmarks(work.slug).then(
      (data) => {
        const items = data?.items ?? [];
        if (!items.length) {
          body.replaceChildren(emptyState(t("work.bookmarks-none-title"), t("work.bookmarks-none-body"), { iconName: "bookmark" }));
          return;
        }
        const list = el("ul", { class: "bm-list" });
        for (const bm of items) list.append(bookmarkRow(bm, dialog));
        body.replaceChildren(list);
      },
      (err) => body.replaceChildren(emptyState(t("work.bookmarks-failed"), err.message, { iconName: "alert" })),
    );
  }

  /**
   * The row the bookmarks page draws, minus the edit/delete controls (those stay
   * on that page): the whole card is the link, because `.bm-item` is
   * `position:relative` and this anchor covers it edge to edge. Clicking still
   * bubbles to the router, which turns the href into a reader navigation, and
   * the reader resolves `?bm=`.
   */
  function bookmarkRow(bm, dialog) {
    const row = el("li", { class: "bm-item", "data-color": bm.color || "amber" });
    row.append(el("span", { class: "bm-swatch", "aria-hidden": "true" }));
    const main = el("div", { class: "bm-main" });
    if (bm.label) main.append(el("div", { class: "bm-label" }, bm.label));
    if (bm.quote_exact) main.append(el("div", { class: "bm-quote" }, `“${bm.quote_exact}”`));
    if (bm.note) main.append(el("div", { class: "bm-note" }, bm.note));
    main.append(
      el("div", { class: "bm-meta" },
        el("span", {}, bm.chapterTitle ?? ""),
        el("span", { class: "meta-dot" }, "·"),
        el("span", {}, formatRelative(bm.created_at)),
      ),
    );
    row.append(
      main,
      el("a", {
        href: `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(bm.chapterSlug)}?bm=${bm.id}`,
        "aria-label": t("work.open-bookmark-in", { chapter: bm.chapterTitle ?? t("reader.chapter-not-found") }),
        style: "position:absolute;inset:0;border-radius:inherit",
        // The sheet hangs off document.body, so it outlives the route change
        // unless this closes it.
        onclick: () => dialog.close(),
      }),
    );
    return row;
  }

  /**
   * "Check for updates" is the cron's own follow step, on demand: the timer
   * revisits a few ongoing works every six hours, and this asks about *this* one
   * now. What a run decided stays on the work (`last_follow_at`, `follow_error`)
   * rather than in the logs, so the line below is the same story the timer saw —
   * including a refusal to import half of a chapter list.
   *
   * Only for a work with a recorded source: an imported folder has nothing to
   * revisit, and a button that can only answer 409 would be a lie.
   */
  function followSection() {
    if (!work.sourceUrl) return null;
    const check = el("button", { class: "btn btn-sm", type: "button" }, t("work.check-updates"));
    check.addEventListener("click", async () => {
      check.disabled = true;
      check.textContent = t("work.checking");
      try {
        const result = await api.followWork(work.slug);
        // Reload the detail before the toast: a run that appended chapters
        // changed the TOC, the word count, and this very line.
        await renderWork(root, slug, { prefs });
        if (result.error) toast(result.error, { error: true });
        else {
          const news = result.added ? tn("work.added-chapters", result.added) : t("work.no-new-chapters");
          // The run caps itself at twenty per work, so say when more is coming.
          toast(result.remaining ? `${news} · ${t("work.new-chapter-next", { n: result.remaining })}` : news);
        }
      } catch (err) {
        toast(err.message, { error: true });
        check.disabled = false;
        check.textContent = t("work.check-updates");
      }
    });
    const children = [
      el("p", { class: "page-sub" }, work.lastFollowAt ? t("work.last-checked", { when: formatRelative(work.lastFollowAt) }) : t("work.not-checked")),
    ];
    // The warning style is the point: a refusal to append is not a silent miss.
    if (work.followError) children.push(el("p", { class: "inline-error" }, work.followError));
    children.push(check);
    return el("div", { class: "follow-status" }, ...children);
  }

  function picker(options, value) {
    const node = el("select", { class: "text-input" });
    for (const [key, label] of options) {
      const option = el("option", { value: key }, label);
      if (key === value) option.selected = true;
      node.append(option);
    }
    return node;
  }

  function openWorkEditor() {
    const field = (label, input) => el("label", { class: "settings-group" }, el("span", { class: "settings-label" }, label), input);
    const title = el("input", { class: "text-input", type: "text", value: work.title, "aria-label": t("newwork.label-title"), autocomplete: "off" });
    const author = el("input", { class: "text-input", type: "text", value: work.author || "", "aria-label": t("newwork.label-author"), autocomplete: "off" });
    const kind = picker([["novel", t("kind.novel")], ["article", t("kind.article")], ["note", t("kind.note")]], work.kind);
    const status = picker([["ongoing", t("status.ongoing")], ["completed", t("status.completed")], ["oneshot", t("status.oneshot")]], work.status);
    const summary = el("textarea", { class: "text-input", rows: "3", "aria-label": t("newwork.label-summary"), placeholder: t("newwork.field-summary") });
    summary.value = work.summary || "";
    const lang = picker(
      [["", t("import.auto-detected", { script: scriptLabel("auto") })], ...LABELED_SCRIPTS.map((code) => [code, scriptLabel(code)])],
      work.lang || "",
    );
    // The page the follow cron revisits. Editing it re-derives the adapter
    // server-side, so this field is the only one the reader touches.
    const sourceUrl = el("input", {
      class: "text-input",
      type: "text",
      value: work.sourceUrl || "",
      "aria-label": t("workedit.source-url"),
      placeholder: t("workedit.source-placeholder"),
      autocomplete: "off",
    });

    const slugInput = el("input", { class: "text-input", type: "text", value: work.slug, "aria-label": t("workedit.slug"), autocomplete: "off" });

    const payload = () => ({
      slug: slugInput.value.trim(),
      title: title.value.trim(),
      author: author.value.trim() || null,
      kind: kind.value,
      status: status.value,
      summary: summary.value.trim() || null,
      lang: lang.value || null,
      sourceUrl: sourceUrl.value.trim() || null,
    });
    // The slug the server knows this work by. A save (or a cover roll's
    // implicit save) can rename it, and every later call in this sheet must
    // use the new one — the old slug stops resolving the moment it lands.
    let editorSlug = work.slug;
    const saveForm = async () => {
      const result = await api.updateWork(editorSlug, payload());
      editorSlug = result?.slug || editorSlug;
      slugInput.value = editorSlug;
      return result;
    };
    const isDirty = () =>
      slugInput.value.trim() !== editorSlug
      || title.value.trim() !== work.title
      || author.value.trim() !== (work.author || "")
      || kind.value !== work.kind
      || status.value !== work.status
      || summary.value.trim() !== (work.summary || "")
      || lang.value !== (work.lang || "")
      || sourceUrl.value.trim() !== (work.sourceUrl || "");

    // Cover: the art is drawn from the stored title/author, so a dirty form is
    // saved first rather than generating against text the user can still see.
    let coverState = { coverUrl: work.coverUrl };
    let needsReload = false;
    const preview = el("div", { class: "cover-editor-thumb" }, coverNode({ ...work, ...coverState }));
    const generate = el("button", { class: "btn btn-sm", type: "button" }, work.coverUrl ? t("workedit.regenerate-cover") : t("workedit.generate-cover"));
    const paint = el("button", { class: "btn btn-sm", type: "button" }, t("workedit.ai-cover"));
    const rollCover = async (button, busyLabel, request) => {
      const label = button.textContent;
      generate.disabled = paint.disabled = true;
      button.textContent = busyLabel;
      try {
        if (isDirty()) {
          if (!title.value.trim()) {
            toast(t("workedit.needs-title"), { error: true });
            return;
          }
          await saveForm();
        }
        const result = await request(editorSlug);
        coverState = { coverUrl: `${result.coverUrl}?v=${encodeURIComponent(result.seed ?? result.version)}` };
        needsReload = true;
        preview.replaceChildren(coverNode({ ...work, ...coverState }));
        generate.textContent = t("workedit.regenerate-cover");
        if (button !== generate) button.textContent = label;
      } catch (err) {
        toast(err.message, { error: true });
        button.textContent = label;
      } finally {
        generate.disabled = paint.disabled = false;
      }
    };
    /**
     * AI cover review: a paint is a **candidate**, never the saved cover.
     * The fresh paint is shown at review size in this same sheet — scrolled
     * into view, tap to inspect full screen — and Save promotes the selected
     * one; Regenerate paints another from the current (possibly edited)
     * prompt. The thumbnail row lists the candidates still on the work,
     * newest first, so a few tries can be compared before one is chosen.
     * Cancel promotes nothing and lands back on the edit sheet. Opening the
     * sheet prepares the prompt server-side: an empty summary is auto-drafted
     * and saved (reviewing the prompt is the consent), and the art options
     * fold into it.
     */
    const openPaintReview = () => {
      let dialog;
      let candidates = [];
      let selected = null;
      let painted = false;
      // The same options block the reader's paragraph sheet uses: one definition
      // of the fields, their defaults and the prompt-refresh race.
      const panel = artOptionsPanel({ promptLabel: t("workedit.cover-prompt") });
      const { prompt, warning } = panel;
      const candidateRow = el("div", { class: "cover-candidates", hidden: true });
      const candidateNote = el("p", { class: "page-sub", hidden: true });
      // The selected candidate at review size: a paint must be seen before it
      // is saved, and a thumbnail row alone hides it below the prompt. Tapping
      // the preview opens the same full-screen viewer the work page uses.
      const reviewPreview = el("button", {
        class: "cover-review-preview", type: "button", hidden: true,
        "aria-label": t("workedit.view-painted-full"),
      });
      reviewPreview.addEventListener("click", () => {
        if (!selected) return;
        openCoverViewer(
          { ...work, coverUrl: `${selected.coverUrl}?v=${encodeURIComponent(selected.version)}` },
          reviewPreview,
        );
      });
      const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
      const go = el("button", { class: "btn", type: "button", disabled: true }, t("workedit.paint"));
      const save = el("button", { class: "btn btn-primary", type: "button", disabled: true }, t("workedit.save-cover"));
      const applyPrepared = (prepared, replaceSummary) => {
        prompt.value = prepared.prompt;
        if (prepared.summary && (replaceSummary || !summary.value.trim())) {
          // Keep the form and its dirty baseline in step with the saved
          // draft, so rollCover does not save the old summary back over it.
          summary.value = prepared.summary;
          work.summary = prepared.summary;
        }
        panel.setWarning(prepared.warning);
      };
      const selectCandidate = (candidate) => {
        selected = candidate;
        for (const button of candidateRow.querySelectorAll("button")) {
          button.setAttribute("aria-pressed", String(button.dataset.id === String(candidate.id)));
        }
        reviewPreview.replaceChildren(coverNode({ ...work, coverUrl: `${candidate.coverUrl}?v=${encodeURIComponent(candidate.version)}` }));
        reviewPreview.hidden = false;
        save.disabled = false;
        go.textContent = t("workedit.regenerate");
      };
      const showCandidates = (list) => {
        candidateRow.replaceChildren(...list.map((candidate) => {
          const button = el("button", {
            class: "cover-candidate", type: "button", "data-id": String(candidate.id),
            "aria-label": t("workedit.preview-painted"), "aria-pressed": "false",
          }, coverNode({ ...work, coverUrl: `${candidate.coverUrl}?v=${encodeURIComponent(candidate.version)}` }));
          button.addEventListener("click", () => selectCandidate(candidate));
          return button;
        }));
        candidateRow.hidden = !list.length;
        if (!list.length) {
          selected = null;
          save.disabled = true;
          reviewPreview.hidden = true;
          reviewPreview.replaceChildren();
          return;
        }
        selectCandidate(list.find((candidate) => candidate.id === selected?.id) ?? list[0]);
      };
      const paintLabel = () => (candidates.length ? t("workedit.regenerate") : t("workedit.paint"));
      const loadCandidates = async () => {
        try {
          const listed = (await api.aiCovers(editorSlug)).candidates ?? [];
          // A paint that landed while the list was in flight is newer than
          // this answer; keeping the local list avoids losing it.
          if (painted) return;
          candidates = listed;
          showCandidates(candidates);
          if (candidates.length) {
            candidateNote.hidden = false;
            candidateNote.textContent = t("workedit.candidates-kept");
          }
        } catch {
          /* an older server or a failed list must not block painting */
        }
      };
      const refresh = createPrepareLoop({
        panel,
        prepare: (options) => api.aiCoverPrepare(editorSlug, options),
        button: go,
        busyLabel: paintLabel,
        onPrepared: (prepared) => applyPrepared(prepared, false),
        onFailed: (err) => {
          toast(err.message, { error: true });
          dialog.close();
        },
      });
      // Re-summarize even when a summary exists: the reader asked for a fresh
      // draft, so it replaces the form's summary rather than only filling an
      // empty one. A failed redraft keeps the stored summary (server-side).
      const redraft = el("button", { class: "btn", type: "button" }, t("workedit.regenerate-summary"));
      redraft.addEventListener("click", async () => {
        redraft.disabled = go.disabled = save.disabled = true;
        redraft.textContent = t("work.summarizing");
        try {
          applyPrepared(await api.aiCoverPrepare(editorSlug, { ...panel.options(), redraft: true }), true);
        } catch (err) {
          toast(err.message, { error: true });
        } finally {
          redraft.disabled = false;
          redraft.textContent = t("workedit.regenerate-summary");
          go.disabled = false;
          go.textContent = paintLabel();
          save.disabled = !selected;
        }
      });
      dialog = sheet({
        title: t("workedit.ai-cover"),
        body: el("div", {},
          panel.node,
          el("div", { class: "settings-group" },
            el("span", { class: "settings-label" }, t("workedit.painted-candidates")),
            reviewPreview,
            candidateRow,
            candidateNote,
          ),
          el("p", { class: "page-sub" }, t("workedit.ai-cover-hint")),
        ),
        footer: [cancel, redraft, go, save],
      });
      go.addEventListener("click", async () => {
        const text = prompt.value.trim();
        go.disabled = save.disabled = true;
        go.textContent = t("workedit.painting");
        try {
          const result = await api.aiCover(editorSlug, text || undefined);
          painted = true;
          candidates = [result.candidate, ...candidates.filter((candidate) => candidate.id !== result.candidate.id)];
          showCandidates(candidates);
          candidateNote.hidden = false;
          candidateNote.textContent = t("workedit.painted-not-saved");
          // The parameters and prompt can fill the whole sheet: bring the
          // fresh paint into view so the review actually sees it.
          reviewPreview.scrollIntoView({ block: "nearest", behavior: "smooth" });
          go.textContent = paintLabel();
        } catch (err) {
          toast(err.message, { error: true });
          go.textContent = paintLabel();
        } finally {
          go.disabled = false;
          save.disabled = !selected;
        }
      });
      save.addEventListener("click", async () => {
        if (!selected) return;
        const candidate = selected;
        save.disabled = go.disabled = true;
        save.textContent = t("action.saving");
        try {
          const result = await api.saveAiCover(editorSlug, candidate.id);
          coverState = { coverUrl: `${result.coverUrl}?v=${encodeURIComponent(result.version)}` };
          needsReload = true;
          preview.replaceChildren(coverNode({ ...work, ...coverState }));
          generate.textContent = t("workedit.regenerate-cover");
          dialog.close();
          toast(t("workedit.cover-saved"));
        } catch (err) {
          toast(err.message, { error: true });
          save.disabled = false;
          save.textContent = t("workedit.save-cover");
        } finally {
          go.disabled = false;
        }
      });
      refresh();
      loadCandidates();
    };
    generate.addEventListener("click", () => rollCover(generate, t("workedit.generating"), api.generateCover));
    paint.addEventListener("click", () => openPaintReview());

    const coverRow = el("div", { class: "settings-group" },
      el("span", { class: "settings-label" }, t("workedit.cover")),
      el("div", { class: "cover-editor" },
        preview,
        el("div", { class: "cover-editor-actions" },
          generate,
          paint,
          el("p", { class: "page-sub" }, t("workedit.cover-hint")),
        ),
      ),
    );

    const slugRow = el("div", { class: "settings-group" },
      el("span", { class: "settings-label" }, t("workedit.slug")),
      slugInput,
      el("p", { class: "page-sub" }, t("workedit.slug-hint")),
    );

    const sourceRow = el("div", { class: "settings-group" },
      el("span", { class: "settings-label" }, t("workedit.source-url")),
      sourceUrl,
      el("p", { class: "page-sub" }, t("workedit.source-hint")),
    );

    const save = el("button", { class: "btn btn-primary", type: "button" }, t("action.save"));
    let dialog;
    const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
    dialog = sheet({
      title: t("workedit.title"),
      body: el("div", {},
        slugRow,
        field(t("newwork.field-title"), title),
        field(t("newwork.label-author"), author),
        field(t("import.kind"), kind),
        field(t("import.status"), status),
        field(t("newwork.label-summary"), summary),
        field(t("newwork.label-language"), lang),
        sourceRow,
        coverRow,
      ),
      footer: [cancel, save],
      // The hero and the library grid show the old values until this reloads.
      // A renamed slug no longer resolves at this URL, so go to the new one
      // (replacing this entry) instead of reloading the dead address.
      onClose: () => {
        if (editorSlug !== work.slug) navigate(`/w/${encodeURIComponent(editorSlug)}`, { replace: true });
        else if (needsReload) location.reload();
      },
    });
    save.addEventListener("click", async () => {
      if (!title.value.trim()) {
        toast(t("workedit.needs-title"), { error: true });
        return;
      }
      save.disabled = true;
      try {
        await saveForm();
        needsReload = true;
        dialog.close();
        toast(t("work.follow-updated"));
      } catch (err) {
        toast(err.message, { error: true });
        save.disabled = false;
      }
    });
  }

  function confirmDelete(title, message, confirmLabel, run) {
    let dialog;
    const confirm = el("button", { class: "btn btn-danger", type: "button" }, confirmLabel);
    const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
    dialog = sheet({
      title,
      body: el("p", { class: "page-sub" }, message),
      footer: [cancel, confirm],
    });
    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      try {
        await run();
        dialog.close();
      } catch (err) {
        toast(err.message, { error: true });
        confirm.disabled = false;
      }
    });
  }

  function openDeleteWork() {
    confirmDelete(
      t("common.delete-work-title"),
      t("common.delete-work-body", { title: work.title }),
      t("common.delete-work"),
      async () => {
        await api.deleteWork(work.slug);
        toast(t("common.work-deleted"));
        setTimeout(() => navigate("/", { replace: true }), 60);
      },
    );
  }

  function openDeleteChapter(ch) {
    confirmDelete(
      t("common.delete-chapter-title"),
      t("common.delete-chapter-body", { title: ch.title }),
      t("common.delete-chapter"),
      async () => {
        await api.deleteChapter(work.slug, ch.id);
        toast(t("common.chapter-deleted"));
        setTimeout(() => location.reload(), 320);
      },
    );
  }

  function openRenameChapter(ch) {
    const input = el("input", {
      class: "text-input",
      type: "text",
      value: ch.title,
      "aria-label": t("common.chapter-title"),
      autocomplete: "off",
    });
    const save = el("button", { class: "btn btn-primary", type: "button" }, t("action.save"));
    let dialog;
    const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
    dialog = sheet({
      title: t("common.rename-chapter"),
      body: el("div", { class: "settings-group" },
        el("p", { class: "page-sub" }, t("common.rename-chapter-hint")),
        input,
      ),
      footer: [cancel, save],
      initialFocus: () => input.select(),
    });
    const submit = async () => {
      const title = input.value.trim();
      if (!title) {
        toast(t("workedit.needs-title"), { error: true });
        return;
      }
      if (title === ch.title) {
        dialog.close();
        return;
      }
      save.disabled = true;
      try {
        await api.updateChapter(work.slug, ch.id, { title });
        dialog.close();
        toast(t("common.chapter-renamed"));
        setTimeout(() => location.reload(), 320);
      } catch (err) {
        toast(err.message, { error: true });
        save.disabled = false;
      }
    };
    save.addEventListener("click", submit);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") submit();
    });
  }

  function openAddChapter() {
    const title = el("input", { class: "text-input", type: "text", placeholder: t("import.chapter-title"), "aria-label": t("common.chapter-title") });
    const body = el("textarea", { class: "edit-area", rows: "10", placeholder: t("common.add-chapter-body"), "aria-label": t("common.add-chapter-body") });
    const volumeNum = el("input", { class: "text-input", type: "number", min: "1", value: "1", "aria-label": t("common.volume-number") });
    const volumeLabel = el("input", { class: "text-input", type: "text", placeholder: t("common.volume-label"), "aria-label": t("common.volume-label") });
    const save = el("button", { class: "btn btn-primary", type: "button" }, t("common.add-chapter"));
    const dialog = sheet({
      title: t("common.add-chapter"),
      body: el("div", { class: "edit-sheet" },
        el("p", { class: "page-sub" }, t("common.add-chapter-hint")),
        title,
        body,
        el("div", { style: "display:flex;gap:.5rem" }, volumeNum, volumeLabel),
        el("a", { class: "page-sub", href: `/import?work=${encodeURIComponent(work.slug)}` }, t("common.or-paste-import")),
        el("div", { class: "edit-actions" },
          el("span", {}),
          el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel")),
          save,
        ),
      ),
      initialFocus: title,
    });
    save.addEventListener("click", async () => {
      if (!body.value.trim()) {
        toast(t("common.chapter-empty"), { error: true });
        return;
      }
      save.disabled = true;
      try {
        const result = await api.addChapter(work.slug, {
          title: title.value.trim() || undefined,
          body: body.value,
          volumeNum: Number(volumeNum.value) || 1,
          volumeLabel: volumeLabel.value.trim() || undefined,
        });
        dialog.close();
        toast(t("common.chapter-added"));
        navigate(`/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(result.chapter.slug)}`);
      } catch (err) {
        toast(err.message, { error: true });
        save.disabled = false;
      }
    });
  }

  const page = el("div", { class: "wrap" });

  // Back / search
  const utility = el(
    "div",
    { style: "display:flex;align-items:center;justify-content:space-between;padding-top:.35rem;margin-bottom:.5rem" },
    el("button", {
      class: "btn btn-ghost btn-sm",
      type: "button",
      // One level up, not history: back() can retrace into the reader.
      onclick: () => navigate("/"),
    }, t("nav.library")),
    el("div", { style: "display:flex", role: "group", "aria-label": t("work.actions") },
      favoriteButton(work, async (_work, next) => {
        await api.setFavorite(work.slug, next);
        work.favorite = next;
      }),
      el("button", { class: "icon-btn", type: "button", "aria-label": t("work.add-chapter"), html: icon("plus"), onclick: () => openAddChapter() }),
      el("button", { class: "icon-btn", type: "button", "aria-label": t("work.edit"), html: icon("edit"), onclick: () => openWorkEditor() }),
      el("button", { class: "icon-btn", type: "button", "aria-label": t("nav.search"), html: icon("search"), onclick: () => navigate("/search") }),
      el("button", { class: "icon-btn", type: "button", "aria-label": t("work.delete"), title: t("work.delete"), html: icon("trash"), onclick: () => openDeleteWork() }),
    ),
  );
  utility.firstChild.prepend(el("span", { html: icon("arrowLeft"), style: "display:inline-flex;margin-right:.2rem" }));
  page.append(utility);

  // Hero
  const hero = el("div", { class: "work-hero" });
  const coverButton = el(
    "button",
    {
      class: "cover-expand",
      type: "button",
      "aria-label": t("work.view-cover-of", { title: work.title }),
      title: t("work.view-cover"),
    },
    coverNode(work),
    el("span", { class: "cover-zoom-hint", "aria-hidden": "true", html: icon("expand") }),
  );
  coverButton.addEventListener("click", () => openCoverViewer(work, coverButton));
  hero.append(coverButton);
  const info = el("div", {});
  info.append(
    el("h1", {}, work.title),
    work.author ? el("p", { class: "w-author" }, work.author) : null,
    el(
      "div",
      { class: "w-stats" },
      el("span", { class: "tag" }, kindLabel(work.kind)),
      el("span", { class: "tag" }, statusLabel(work.status)),
      el("span", {}, tn("chapters.count", chapters.length)),
      el("span", { class: "meta-dot" }, "·"),
      el("span", {}, formatWords(work.wordCountTotal)),
    ),
    // Only ever relative to a last read: without progress nothing is new.
    progress && newChapters > 0
      ? el("p", { class: "page-sub new-chapters-note" },
          tn("work.new-chapters-since", newChapters))
      : null,
  );
  const tagBar = el("div", { class: "w-tags" });
  for (const detail of details) {
    const pill = el("span", { class: "tag", style: "display:inline-flex;align-items:center;gap:.3rem" });
    pill.append(el("a", { href: `/?tag=${encodeURIComponent(detail.name)}` }, `#${detail.name}`));
    if (detail.fromCli && !detail.fromWeb) {
      pill.append(el("span", {
        title: t("work.tag-declared"),
        "aria-label": t("work.tag-declared"),
        style: "opacity:.6;font-size:.75em",
      }, "work.yaml"));
    } else {
      pill.append(el("button", {
        class: "tag-remove",
        type: "button",
        "aria-label": t("work.remove-tag", { name: detail.name }),
        title: t("work.remove-tag", { name: detail.name }),
        onclick: () => saveTags(currentTags().filter((name) => name !== detail.name)),
      }, "×"));
    }
    tagBar.append(pill);
  }
  tagBar.append(
    el("button", { class: "tag", type: "button", onclick: () => openTagEditor() }, t("work.add-tag")),
  );
  info.append(tagBar);
  if (collections?.length) {
    info.append(
      el("p", { class: "page-sub", style: "margin-top:.45rem" }, t("work.part-of"),
        ...collections.map((c, i) => [
          i ? el("span", {}, ", ") : null,
          el("a", { href: `/?collection=${encodeURIComponent(c.slug)}` }, c.title),
        ]).flat(),
      ),
    );
  }

  const startChapter = progress?.chapterId ? chapters.find((c) => c.id === progress.chapterId) : null;
  const firstChapter = chapters[0];
  const continueHref = startChapter
    ? `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(startChapter.slug)}${progress.scrollRatio > 0.02 ? `?r=${progress.scrollRatio.toFixed(3)}` : ""}`
    : firstChapter
      ? `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(firstChapter.slug)}`
      : null;

  const actions = el("div", { class: "work-actions" });
  if (continueHref) {
    actions.append(
      el("a", { class: "btn btn-primary", href: continueHref }, progress ? t("home.continue-reading") : t("home.start-reading")),
    );
  }
  if (bookmarkCount > 0 && chapters.length) {
    actions.append(
      el("button", {
        class: "btn",
        type: "button",
        onclick: () => openBookmarkSheet(),
      }, t("work.bookmarks", { n: bookmarkCount })),
    );
  }
  // Without chapter text there is nothing for the model to read.
  if (chapters.length) actions.append(summarizeButton());
  info.append(actions);
  hero.append(info);
  page.append(hero);

  if (work.summary) page.append(el("p", { class: "work-summary" }, work.summary));
  const following = followSection();
  if (following) page.append(following);
  if (work.origin === "web") {
    page.append(
      el("p", { class: "page-sub", style: "margin:.5rem 0 0" },
        t("work.created-in-browser"),
        el("code", {}, "export --mode api"),
        t("work.created-in-browser-suffix"),
      ),
    );
  }

  // TOC
  const toc = el("section", { class: "toc-section", "aria-labelledby": "toc-h" });
  // Combining needs two chapters; one has nothing to fold into.
  const combineToggle = chapters.length >= 2
    ? el("button", {
        class: "btn btn-sm toc-combine-toggle",
        type: "button",
        "aria-label": t("work.select-to-combine"),
        "aria-pressed": "false",
      }, t("work.combine"))
    : null;
  const editToggle = chapters.length >= 1
    ? el("button", {
        class: "btn btn-sm toc-edit-toggle",
        type: "button",
        "aria-label": t("work.edit-toc-label"),
        "aria-pressed": "false",
      }, t("work.edit-toc"))
    : null;
  const deleteToggle = chapters.length >= 1
    ? el("button", {
        class: "btn btn-sm toc-delete-toggle",
        type: "button",
        "aria-label": t("work.select-to-delete"),
        "aria-pressed": "false",
      }, t("work.delete-chapters"))
    : null;
  toc.append(
    el("div", { class: "section-head" }, el("h2", { id: "toc-h" }, t("work.chapters")),
      el("div", { class: "toc-tools" },
        el("span", { class: "page-sub" }, progress ? t("work.last-read", { when: formatDate(progress.updatedAt) }) : ""),
        editToggle,
        combineToggle,
        deleteToggle,
      ),
    ),
  );

  if (!chapters.length) {
    toc.append(emptyState(t("work.no-chapters"), t("work.no-chapters-body"), { iconName: "list" }));
  } else {
    // Progress is measured against the full chapter list, not whatever the
    // filter is showing: the bar says how far through the work the reader is,
    // and filtering never moves that mark.
    const readIndex = progress?.chapterId
      ? chapters.findIndex((ch) => ch.id === progress.chapterId)
      : -1;
    if (progress && readIndex >= 0) {
      const total = chapters.length;
      const scroll = Math.min(1, Math.max(0, Number(progress.scrollRatio) || 0));
      const ratio = Math.min(1, Math.max(0, (readIndex + scroll) / total));
      const label = t("work.chapter-progress", { x: readIndex + 1, y: total });
      toc.append(
        el("div", { class: "toc-progress" },
          el("p", { class: "page-sub toc-progress-line" }, label),
          el("div", {
            class: "toc-progress-track",
            role: "progressbar",
            "aria-label": label,
            "aria-valuemin": "0",
            "aria-valuemax": "100",
            "aria-valuenow": String(Math.round(ratio * 100)),
          }, el("span", { class: "toc-progress-fill", style: `width:${(ratio * 100).toFixed(2)}%` })),
        ),
      );
    }

    // ---- Selection mode for combining chapters ---------------------------
    //
    // The survivor is whichever picked chapter reads first, so the page never
    // asks the user to name it; the picks only have to share a volume, because
    // chapter numbers restart per volume.
    const picked = new Set();
    let rows = [];
    // One selection, two verbs: "combine" (one volume, two or more) or
    // "delete" (any chapters, even across volumes).
    let mode = null;
    // TOC edit mode: reorder chapters, move them between volumes, and rename
    // volumes on a working copy; Save writes the whole TOC in one request.
    let editing = false;
    let draft = null;
    let dragId = null;
    const currentChapters = () => (editing && draft ? draft : chapters);
    const pickedVolume = () => chapters.find((ch) => picked.has(ch.id))?.volumeNum ?? null;
    const multiVolume = chapters.some((c) => c.volumeNum !== 1);

    const combineCount = el("span", { class: "page-sub" }, t("work.selected-count", { n: 0 }));
    const combineHint = el("span", { class: "page-sub toc-combine-hint", hidden: true }, t("work.combine-hint"));
    const combineRun = el("button", {
      class: "btn btn-primary btn-sm toc-combine-run",
      type: "button",
      "aria-label": t("work.combine-selected"),
      disabled: true,
    }, t("work.combine-chapters"));
    const deleteRun = el("button", {
      class: "btn btn-danger btn-sm",
      type: "button",
      "aria-label": t("work.delete-selected"),
      hidden: true,
      disabled: true,
    }, t("work.delete-chapters"));
    // A short work needs no filter; past a handful of chapters, typing a
    // half-remembered title or number beats scrolling. Mirrors the reader
    // drawer's filter: title or chapter number, case-insensitive.
    let filterInput = null;
    let filterCount = null;
    if (chapters.length >= 8) {
      filterInput = el("input", {
        class: "text-input toc-filter",
        type: "search",
        placeholder: t("work.filter-chapters"),
        "aria-label": t("work.filter-chapters-label"),
        autocomplete: "off",
      });
      filterCount = el("span", { class: "toc-filter-count", hidden: true });
      toc.append(el("div", { class: "toc-filter-panel" }, filterInput, filterCount));
    }

    const combineCancel = el("button", { class: "btn btn-sm", type: "button" }, t("action.cancel"));
    const combineBar = el("div", { class: "toc-combine-bar", hidden: true },
      combineCount,
      combineHint,
      el("span", { class: "toc-combine-actions" }, combineCancel, combineRun, deleteRun),
    );
    toc.append(combineBar);

    const editHint = el("span", { class: "page-sub toc-edit-hint" }, t("work.edit-toc-hint"));
    const editCancel = el("button", { class: "btn btn-sm toc-edit-cancel", type: "button" }, t("action.cancel"));
    const editSave = el("button", { class: "btn btn-primary btn-sm toc-edit-save", type: "button" }, t("work.save-toc"));
    const editBar = el("div", { class: "toc-edit-bar", hidden: true },
      editHint,
      el("span", { class: "toc-combine-actions" }, editCancel, editSave),
    );
    toc.append(editBar);

    function syncCombineUi() {
      const combining = mode !== null && !editing;
      const volume = mode === "combine" ? pickedVolume() : null;
      let otherVolumes = false;
      for (const r of rows) {
        r.pick.hidden = !combining;
        r.pick.checked = combining && picked.has(r.ch.id);
        // Once something is picked, the other volumes are out of reach.
        const locked = combining && volume !== null && r.ch.volumeNum !== volume;
        otherVolumes = otherVolumes || locked;
        r.pick.disabled = locked || editing;
        r.wrap.classList.toggle("is-picked", combining && picked.has(r.ch.id));
        // A rename or delete tap mid-selection would combine the wrong chapters.
        r.edit.disabled = combining || editing;
        r.remove.disabled = combining || editing;
        if (r.volumeSelect) r.volumeSelect.disabled = combining;
        if (r.moveUp) r.moveUp.disabled = combining || r.moveUp.dataset.edge === "true";
        if (r.moveDown) r.moveDown.disabled = combining || r.moveDown.dataset.edge === "true";
      }
      toc.classList.toggle("is-combining", combining);
      toc.classList.toggle("is-editing", editing);
      combineBar.hidden = !combining;
      editBar.hidden = !editing;
      combineCount.textContent = t("work.selected-count", { n: picked.size });
      // The hint only earns its line when something was actually locked out.
      combineHint.hidden = !otherVolumes;
      combineRun.hidden = mode !== "combine";
      combineRun.disabled = picked.size < 2;
      deleteRun.hidden = mode !== "delete";
      deleteRun.disabled = picked.size < 1;
      combineToggle?.setAttribute("aria-pressed", mode === "combine" && !editing ? "true" : "false");
      deleteToggle?.setAttribute("aria-pressed", mode === "delete" && !editing ? "true" : "false");
      editToggle?.setAttribute("aria-pressed", editing ? "true" : "false");
      if (combineToggle) combineToggle.disabled = editing;
      if (deleteToggle) deleteToggle.disabled = editing;
    }

    function setMode(next) {
      // Switching verbs keeps nothing: a half-made combine pick must not
      // turn into a delete.
      if (next !== mode) picked.clear();
      mode = next;
      syncCombineUi();
    }

    function setPick(ch, on) {
      if (on) {
        const volume = mode === "combine" ? pickedVolume() : null;
        if (volume !== null && ch.volumeNum !== volume) return;
        picked.add(ch.id);
      } else {
        picked.delete(ch.id);
      }
      syncCombineUi();
    }

    // ---- TOC edit mode: sort, move between volumes, rename volumes -------

    function renumberDraft() {
      if (!draft) return;
      const counts = new Map();
      for (const ch of draft) {
        const volumeNum = Math.max(1, Math.min(1000, Math.trunc(Number(ch.volumeNum) || 1)));
        ch.volumeNum = volumeNum;
        const n = (counts.get(volumeNum) ?? 0) + 1;
        counts.set(volumeNum, n);
        ch.chapterNumber = n;
      }
      // Keep the array in reading order so saves and repaints agree.
      draft.sort((a, b) => a.volumeNum - b.volumeNum || a.chapterNumber - b.chapterNumber);
    }

    function volumeLabelFor(volumeNum, list = draft) {
      if (!list) return null;
      const labelled = list.find((ch) => ch.volumeNum === volumeNum && ch.volumeLabel);
      return labelled?.volumeLabel ?? list.find((ch) => ch.volumeNum === volumeNum)?.volumeLabel ?? null;
    }

    function moveChapterBy(ch, delta) {
      if (!draft) return;
      const same = draft.filter((c) => c.volumeNum === ch.volumeNum);
      const pos = same.indexOf(ch);
      const other = same[pos + delta];
      if (!other) return;
      const i = draft.indexOf(ch);
      const j = draft.indexOf(other);
      draft[i] = other;
      draft[j] = ch;
      renumberDraft();
      paintListBody();
    }

    function moveChapterToVolume(ch, targetVolume) {
      if (!draft) return;
      const from = draft.indexOf(ch);
      if (from < 0) return;
      const volumeNum = Math.max(1, Math.min(1000, Math.trunc(Number(targetVolume) || 1)));
      if (volumeNum === ch.volumeNum) return;
      draft.splice(from, 1);
      const label = volumeLabelFor(volumeNum);
      ch.volumeNum = volumeNum;
      ch.volumeLabel = label;
      let insertAt = draft.findIndex((c) => c.volumeNum > volumeNum);
      if (insertAt === -1) insertAt = draft.length;
      draft.splice(insertAt, 0, ch);
      renumberDraft();
      paintListBody();
    }

    function moveChapterBefore(dragChapterId, targetCh) {
      if (!draft) return;
      const from = draft.findIndex((c) => c.id === dragChapterId);
      if (from < 0) return;
      if (!targetCh || targetCh.id === dragChapterId) return;
      const [moved] = draft.splice(from, 1);
      if (moved.volumeNum !== targetCh.volumeNum) {
        moved.volumeNum = targetCh.volumeNum;
        moved.volumeLabel = targetCh.volumeLabel ?? null;
      }
      let to = draft.indexOf(targetCh);
      if (to < 0) to = draft.length;
      draft.splice(to, 0, moved);
      renumberDraft();
      paintListBody();
    }

    function renameVolume(volumeNum, value) {
      if (!draft) return;
      const label = value.trim() ? value.trim().slice(0, 80) : null;
      for (const ch of draft) {
        if (ch.volumeNum === volumeNum) ch.volumeLabel = label;
      }
    }

    function setEditing(on) {
      if (on === editing) return;
      if (on) {
        if (mode !== null) setMode(null);
        if (filterInput) {
          filterInput.value = "";
          filterInput.disabled = true;
        }
        draft = chapters.map((ch) => ({ ...ch }));
        editing = true;
      } else {
        editing = false;
        draft = null;
        dragId = null;
        if (filterInput) filterInput.disabled = false;
      }
      paintListBody();
      syncCombineUi();
    }

    async function saveEdit() {
      if (!draft || !editSave) return;
      editSave.disabled = true;
      editCancel.disabled = true;
      try {
        await api.reorderChapters(
          work.slug,
          draft.map((ch) => ({
            id: ch.id,
            volumeNum: ch.volumeNum,
            volumeLabel: ch.volumeLabel ?? null,
          })),
        );
        toast(t("work.toc-saved"));
        setTimeout(() => location.reload(), 320);
      } catch (err) {
        toast(err.message, { error: true });
        editSave.disabled = false;
        editCancel.disabled = false;
      }
    }

    function openCombineSheet() {
      // Reading order, whatever order the taps came in.
      const picks = chapters.filter((ch) => picked.has(ch.id));
      if (picks.length < 2) return;
      const earliest = picks[0];
      const rest = picks.length - 1;
      const input = el("input", {
        class: "text-input",
        type: "text",
        value: earliest.title,
        "aria-label": t("work.combine-input-label"),
        autocomplete: "off",
      });
      const confirm = el("button", { class: "btn btn-primary", type: "button" }, t("work.combine-chapters"));
      let dialog;
      const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
      dialog = sheet({
        title: t("work.combine-title", { n: picks.length }),
        body: el("div", { class: "settings-group" },
          el("p", { class: "page-sub" }, t("work.combine-body-1", { title: earliest.title })),
          el("p", { class: "page-sub" }, rest === 1
            ? t("work.combine-delete-one")
            : t("work.combine-delete-many", { n: rest })),
          el("p", { class: "page-sub" }, t("work.combine-renumber")),
          input,
        ),
        footer: [cancel, confirm],
        initialFocus: () => input.select(),
      });
      const submit = async () => {
        confirm.disabled = true;
        try {
          await api.combineChapters(work.slug, {
            ids: picks.map((ch) => ch.id),
            title: input.value.trim() || undefined,
          });
          dialog.close();
          toast(t("work.combined"));
          setTimeout(() => location.reload(), 320);
        } catch (err) {
          toast(err.message, { error: true });
          confirm.disabled = false;
        }
      };
      confirm.addEventListener("click", submit);
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") submit();
      });
    }

    function openDeleteSelectedSheet() {
      const picks = chapters.filter((ch) => picked.has(ch.id));
      if (!picks.length) return;
      confirmDelete(
        t("work.delete-many-title", { n: picks.length }),
        t("work.delete-many-body", { n: picks.length }),
        t("work.delete-selected"),
        async () => {
          await api.deleteChapters(work.slug, picks.map((ch) => ch.id));
          toast(t("work.deleted-many", { n: picks.length }));
          setTimeout(() => location.reload(), 320);
        },
      );
    }

    combineToggle?.addEventListener("click", () => setMode(mode === "combine" ? null : "combine"));
    deleteToggle?.addEventListener("click", () => setMode(mode === "delete" ? null : "delete"));
    combineCancel.addEventListener("click", () => setMode(null));
    combineRun.addEventListener("click", openCombineSheet);
    deleteRun.addEventListener("click", openDeleteSelectedSheet);
    editToggle?.addEventListener("click", () => setEditing(!editing));
    editCancel.addEventListener("click", () => setEditing(false));
    editSave.addEventListener("click", saveEdit);

    const listHost = el("div", { class: "toc-list-host" });
    toc.append(listHost);

    // A long novel can have thousands of chapters, each row carrying four
    // controls; painting them all up front (and again on every keystroke) makes
    // the page pay for rows nobody has scrolled to. Windows are reused by both
    // the unfiltered and filtered lists so the painter only ever grows the DOM
    // by one batch.
    const WINDOW = 100;

    function paintListBody() {
      const list = currentChapters();
      const raw = filterInput ? filterInput.value.trim() : "";
      const needle = raw.toLowerCase();
      const matches = needle
        ? list
            .map((ch, index) => ({ ch, index }))
            .filter(({ ch }) =>
              ch.title.toLowerCase().includes(needle)
              || String(ch.chapterNumber).includes(needle))
        : list.map((ch, index) => ({ ch, index }));
      if (filterCount) {
        filterCount.hidden = !needle;
        filterCount.textContent = needle
          ? t("work.filter-count", { n: matches.length, total: list.length })
          : "";
      }
      rows = [];
      if (!matches.length) {
        listHost.replaceChildren(
          el("div", { class: "toc-filter-empty" },
            el("p", { class: "page-sub toc-empty" }, t("work.no-chapter-match", { q: raw })),
            el("button", {
              class: "btn btn-sm toc-filter-clear",
              type: "button",
              onclick: () => {
                filterInput.value = "";
                paintList();
                filterInput.focus();
              },
            }, t("work.clear-filter")),
          ),
        );
        syncCombineUi();
        return;
      }

      listHost.replaceChildren();
      const more = el("div", { class: "load-more" });
      const moreButton = el("button", { class: "btn", type: "button" }, t("work.show-more-chapters"));
      more.append(moreButton);
      let painted = 0;
      // Remembered across windows: a window that starts mid-volume must not
      // re-emit a heading for chapters that already have one above them.
      let lastPaintedVolume = null;

      function paintWindow() {
        const end = Math.min(matches.length, painted + WINDOW);
        const nodes = [];
          const baseVolumeChoices = editing ? [...new Set(list.map((c) => c.volumeNum))] : [];
        const maxVolume = baseVolumeChoices.length ? Math.max(...baseVolumeChoices) : 0;
        const volumeChoiceSet = new Set(baseVolumeChoices);
        if (maxVolume > 0 && maxVolume <= 200) {
          for (let n = 1; n <= maxVolume; n++) volumeChoiceSet.add(n);
        }
        const volumeChoices = [...volumeChoiceSet].sort((a, b) => a - b);
        for (let i = painted; i < end; i++) {
          const { ch, index } = matches[i];
          if (ch.volumeNum !== lastPaintedVolume) {
            lastPaintedVolume = ch.volumeNum;
            if (editing) {
              const labelInput = el("input", {
                class: "text-input toc-volume-label-input",
                type: "text",
                value: ch.volumeLabel || "",
                placeholder: t("work.volume-label-placeholder"),
                "aria-label": t("work.volume-label-for", { n: ch.volumeNum }),
                autocomplete: "off",
              });
              const applyLabel = () => renameVolume(ch.volumeNum, labelInput.value);
              labelInput.addEventListener("input", applyLabel);
              labelInput.addEventListener("change", applyLabel);
              nodes.push(el("div", { class: "toc-volume toc-volume-edit" },
                el("span", { class: "toc-volume-num" }, t("volume.label", { n: ch.volumeNum })),
                labelInput,
              ));
            } else if (ch.volumeLabel || multiVolume) {
              // Inside the list, so a filtered volume keeps its heading directly
              // above its own chapters instead of stacking every heading first.
              nodes.push(el("div", { class: "toc-volume" }, ch.volumeLabel || t("volume.label", { n: ch.volumeNum })));
            }
          }
          const isCurrent = progress?.chapterId === ch.id;
          const originalIndex = readIndex >= 0 ? chapters.findIndex((c) => c.id === ch.id) : -1;
          const isRead = readIndex >= 0 && originalIndex >= 0 && originalIndex < readIndex;
          const row = el("a", {
            class: `toc-row${isCurrent ? " is-current" : ""}${isRead ? " is-read" : ""}`,
            href: `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(ch.slug)}`,
            "aria-current": isCurrent ? "page" : null,
          });
          row.append(
            el("span", { class: "n" }, String(ch.chapterNumber)),
            el("span", { class: "t" }, ch.title),
            ...(isRead
              ? [
                  el("span", { class: "sr-only" }, t("work.chapter-read")),
                  el("span", { class: "toc-read-mark", "aria-hidden": "true", html: icon("check") }),
                ]
              : []),
            el("span", { class: "w" }, ch.wordCount ? formatCount(ch.wordCount) : ""),
          );
          const pick = el("input", {
            class: "toc-combine-pick",
            type: "checkbox",
            "aria-label": t("work.select-chapter", { title: ch.title }),
            hidden: true,
          });
          pick.addEventListener("change", () => setPick(ch, pick.checked));
          // A tap on the row belongs to the checkbox while selecting, and does
          // nothing while editing the TOC. Real taps arrive as click events on
          // touch screens too, so nothing here is hover-only.
          row.addEventListener("click", (ev) => {
            if (editing) {
              ev.preventDefault();
              return;
            }
            if (mode === null) return;
            ev.preventDefault();
            setPick(ch, !picked.has(ch.id));
          });
          const edit = el("button", {
            class: "icon-btn toc-edit",
            type: "button",
            "aria-label": t("work.rename-chapter-title", { title: ch.title }),
            title: t("common.rename-chapter"),
            html: icon("edit"),
            onclick: () => openRenameChapter(ch),
          });
          const remove = el("button", {
            class: "icon-btn toc-delete",
            type: "button",
            "aria-label": t("work.delete-chapter-title", { title: ch.title }),
            title: t("common.delete-chapter"),
            html: icon("trash"),
            onclick: () => openDeleteChapter(ch),
          });
          let moveUp = null;
          let moveDown = null;
          let volumeSelect = null;
          const moveControls = [];
          if (editing) {
            const listIndex = list.indexOf(ch);
            let prevSame = null;
            let nextSame = null;
            for (let k = listIndex - 1; k >= 0; k--) {
              if (list[k].volumeNum === ch.volumeNum) { prevSame = list[k]; break; }
            }
            for (let k = listIndex + 1; k < list.length; k++) {
              if (list[k].volumeNum === ch.volumeNum) { nextSame = list[k]; break; }
            }
            moveUp = el("button", {
              class: "icon-btn toc-move-up",
              type: "button",
              "aria-label": t("work.move-chapter-up", { title: ch.title }),
              title: t("work.move-up"),
              html: icon("arrowUp"),
              disabled: !prevSame,
            });
            moveUp.dataset.edge = String(!prevSame);
            moveUp.addEventListener("click", () => moveChapterBy(ch, -1));
            moveDown = el("button", {
              class: "icon-btn toc-move-down",
              type: "button",
              "aria-label": t("work.move-chapter-down", { title: ch.title }),
              title: t("work.move-down"),
              html: icon("arrowDown"),
              disabled: !nextSame,
            });
            moveDown.dataset.edge = String(!nextSame);
            moveDown.addEventListener("click", () => moveChapterBy(ch, 1));
            volumeSelect = el("select", {
              class: "text-input toc-move-volume",
              "aria-label": t("work.move-to-volume-label", { title: ch.title }),
              title: t("work.move-to-volume"),
            });
            for (const n of volumeChoices) {
              const option = el("option", { value: String(n) }, volumeLabelFor(n, list) || t("volume.label", { n }));
              if (n === ch.volumeNum) option.selected = true;
              volumeSelect.append(option);
            }
            if (maxVolume < 1000) {
              const newVolume = Math.max(maxVolume + 1, 2);
              volumeSelect.append(el("option", { value: String(newVolume) }, t("work.new-volume-option", { n: newVolume })));
            }
            volumeSelect.value = String(ch.volumeNum);
            volumeSelect.addEventListener("change", () => {
              const target = Number(volumeSelect.value);
              if (Number.isFinite(target) && target !== ch.volumeNum) moveChapterToVolume(ch, target);
            });
            moveControls.push(moveUp, moveDown, volumeSelect);
          }
          const wrap = el("div", { class: "toc-row-wrap" }, pick, row, ...moveControls, edit, remove);
          if (editing) {
            wrap.setAttribute("draggable", "true");
            wrap.addEventListener("dragstart", (ev) => {
              dragId = ch.id;
              if (ev.dataTransfer) {
                ev.dataTransfer.effectAllowed = "move";
                try { ev.dataTransfer.setData("text/plain", String(ch.id)); } catch { /* some WebViews deny setData */ }
              }
              wrap.classList.add("is-dragging");
            });
            wrap.addEventListener("dragover", (ev) => {
              if (dragId == null) return;
              ev.preventDefault();
              if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
              wrap.classList.add("is-drag-over");
            });
            wrap.addEventListener("dragleave", () => wrap.classList.remove("is-drag-over"));
            wrap.addEventListener("drop", (ev) => {
              ev.preventDefault();
              wrap.classList.remove("is-drag-over");
              const rawId = dragId ?? Number(ev.dataTransfer?.getData?.("text/plain"));
              const id = Number(rawId);
              dragId = null;
              if (Number.isFinite(id) && id !== ch.id) moveChapterBefore(id, ch);
            });
            wrap.addEventListener("dragend", () => {
              dragId = null;
              wrap.classList.remove("is-dragging");
            });
          }
          rows.push({ ch, wrap, pick, edit, remove, moveUp, moveDown, volumeSelect });
          nodes.push(wrap);
        }
        painted = end;
        // Drop the button before appending so it always stays at the end; put
        // it back only while matches remain to be painted.
        more.remove();
        listHost.append(...nodes);
        if (painted < matches.length) listHost.append(more);
        syncCombineUi();
      }

      moreButton.addEventListener("click", paintWindow);
      paintWindow();
    }

    // Filtering must drop any selection mode first: a pick hidden by the
    // filter would still be in `picked`, so a combine/delete would act on
    // chapters the reader can no longer see.
    function paintList() {
      if (!editing && mode !== null) setMode(null);
      paintListBody();
    }

    if (filterInput) {
      filterInput.addEventListener("input", () => paintList());
      // Escape clears the filter before it can bubble anywhere else.
      filterInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && filterInput.value) {
          filterInput.value = "";
          paintList();
        }
      });
    }
    paintList();
  }
  page.append(toc);
  root.replaceChildren(page);

  const readBtn = actions.querySelector(".btn-primary");
  readBtn?.focus?.({ preventScroll: true });
}
