/**
 * Reader view: chapter rendering, 3-tier bookmark anchoring, toolbar,
 * TOC/bookmark drawers, version history, selection highlighting, progress sync.
 */

import { api } from "../lib/api.js";
import { artOptionsPanel, createPrepareLoop } from "../lib/art.js";
import {
  applyHighlightToElement,
  resolveAnchor,
  selectionToAnchor,
  TIER,
} from "../lib/anchors.js";
import {
  $,
  $$,
  debounce,
  el,
  formatDate,
  formatRelative,
  formatWords,
  isApple,
  prefersReducedMotion,
  throttleRaf,
} from "../lib/dom.js";
import { getLocale, LOCALE_LABELS, LOCALES, scriptLabel, setLocale, t, tn } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { activeBucket, applyPrefs, typographyFor, THEMES } from "../lib/prefs.js";
import { DEFAULT_THEME_SCHEDULE, normalizeThemeSchedule } from "../lib/theme-schedule.js";
import { ensureFonts } from "../lib/fonts.js";
import { clearFindHits, markFindHits, setActiveFindHit } from "../lib/find.js";
import { CJK_SCRIPTS, isCjk, resolveScript } from "../lib/lang.js";
import { navigate } from "../lib/router.js";
import { blockTexts, parseBlocks, renderBlocks } from "../lib/markdown.js";
import { banner, drawer, emptyState, favoriteButton, openLightbox, sheet, toast } from "../components.js";

const COLORS = ["amber", "rose", "sky", "green"];
const PROGRESS_DEBOUNCE_MS = 900;
/** How long a scroll burst waits before rewriting the local progress snapshot. */
const LOCAL_PROGRESS_DEBOUNCE_MS = 1000;
/** How long a `?q=` search hit stays highlighted before the marks come off. */
const SEARCH_HIT_HIGHLIGHT_MS = 4000;

// Typeface choices per resolved script. `serif` is the Noto webfont; `song` and
// `laosong` prefer faces installed on the device (see the stacks in app.css).
const TYPEFACE_OPTIONS = {
  "zh-Hans": [["serif", "宋体"], ["song", "本机宋体"], ["laosong", "老宋体"], ["sans", "黑体"]],
  "zh-Hant": [["serif", "宋體"], ["song", "本機宋體"], ["laosong", "老宋體"], ["sans", "黑體"]],
  ja: [["serif", "明朝"], ["song", "端末明朝"], ["laosong", "旧明朝"], ["sans", "Gothic"]],
};
const latinTypefaces = () => [["serif", t("reader.typeface-serif")], ["sans", t("reader.typeface-sans")]];

export async function renderReader(
  root,
  { slug, chapter: chapterSlug, prefs, savePrefs, search, setTitle = (t) => { document.title = t; } },
) {
  root.replaceChildren(el("div", { class: "wrap" }, el("div", { class: "skeleton", style: "height:14rem;margin-top:1rem" })));

  // Resolve chapter: explicit slug, else work progress, else first chapter.
  let workData;
  try {
    workData = await api.work(slug);
  } catch (err) {
    root.replaceChildren(el("div", { class: "wrap" }, emptyState(t("reader.work-not-found"), err.message, { iconName: "alert" })));
    return () => {};
  }
  if (!chapterSlug) {
    const target =
      workData.chapters.find((c) => c.id === workData.progress?.chapterId) ?? workData.chapters[0];
    if (!target) {
      root.replaceChildren(el("div", { class: "wrap" }, emptyState(t("reader.no-chapters"), t("reader.no-chapters-body"), { iconName: "list" })));
      return () => {};
    }
    navigate(`/w/${encodeURIComponent(slug)}/${encodeURIComponent(target.slug)}`, { replace: true, scroll: false });
    return () => {};
  }

  let data;
  try {
    data = await api.chapter(slug, chapterSlug);
  } catch (err) {
    if (err.status === 404) {
      root.replaceChildren(el("div", { class: "wrap" }, emptyState(t("reader.chapter-not-found"), t("reader.chapter-not-found-body"), { iconName: "alert" })));
    } else {
      root.replaceChildren(el("div", { class: "wrap" }, emptyState(t("reader.chapter-load-failed"), err.message, { iconName: "alert" })));
    }
    return () => {};
  }

  // Through the shell: a chapter that finishes loading after the user navigated
  // away must not rename the tab of the view they moved to.
  setTitle(`${data.chapter.title} · ${data.work.title}`);

  const { work, chapter, version, body } = data;
  const blocks = parseBlocks(body);
  const texts = blocks.map((b) => b.text ?? "");
  const bookmarks = [...(data.bookmarks ?? [])];

  // One resolution order for the shell, the settings sheet and the work page.
  const script = resolveScript({
    workLang: work.lang ?? workData.work?.lang ?? null,
    prefsScript: prefs.typography.script,
    body,
  });
  applyPrefs(prefs, script);
  if (isCjk(script)) {
    const { bucket } = typographyFor(prefs, script);
    ensureFonts(script, bucket.family, { webFonts: prefs.typography.webFonts });
  }

  // ---- Shell -------------------------------------------------------------
  const progressBar = el("div", {
    class: "reader-progress",
    role: "progressbar",
    "aria-label": t("reader.progress"),
    "aria-valuemin": "0",
    "aria-valuemax": "100",
    "aria-valuenow": "0",
  });

  const topbar = el("header", { class: "reader-topbar" });
  const backBtn = el("button", {
    class: "icon-btn",
    type: "button",
    "aria-label": t("reader.back-to-work"),
    html: icon("back"),
    onclick: () => navigate(`/w/${encodeURIComponent(work.slug)}`),
  });
  const tocBtn = el("button", { class: "icon-btn", type: "button", "aria-label": t("reader.toc"), html: icon("list") });
  const rTitle = el("div", { class: "r-title" }, chapter.title);
  const toolsBtn = el("button", { class: "icon-btn", type: "button", "aria-label": t("reader.settings"), html: icon("type") });
  const bmListBtn = el("button", { class: "icon-btn", type: "button", "aria-label": t("reader.bookmarks"), html: icon("bookmark") });
  const editBtn = el("button", { class: "icon-btn", type: "button", "aria-label": t("reader.edit"), html: icon("edit") });
  const favBtn = favoriteButton(work, async (_work, next) => {
    await api.setFavorite(work.slug, next);
    work.favorite = next;
  });
  topbar.append(backBtn, tocBtn, rTitle, favBtn, editBtn, bmListBtn, toolsBtn);

  // The reading script keeps its own `lang` on the body, which hyphenation,
  // line-breaking and a screen reader read; `<html lang>` stays on the UI
  // locale (see `applyReadingPrefs`).
  const article = el("article", { class: "reader-body reader-shell", lang: script === "latin" ? "en" : script, tabindex: "-1" });
  const head = el("header", { class: "chapter-head" });
  const eyebrow = el("div", { class: "chapter-eyebrow" });
  eyebrow.append(el("a", { href: `/w/${encodeURIComponent(work.slug)}` }, work.title));
  if (chapter.volumeLabel || chapter.volumeNum > 1) {
    eyebrow.append(el("span", { class: "meta-dot" }, "·"), el("span", {}, chapter.volumeLabel || t("volume.label", { n: chapter.volumeNum })));
  }
  head.append(eyebrow, el("h1", {}, chapter.title));
  const sub = el("div", { class: "chapter-sub" });
  sub.append(
    el("span", {}, t("chapters.label", { n: chapter.chapterNumber })),
    el("span", { class: "meta-dot" }, "·"),
    el("span", {}, formatWords(version.wordCount)),
    el("span", { class: "meta-dot" }, "·"),
    el("span", {}, `v${version.versionNum}`),
  );
  head.append(sub);
  article.append(head);

  const bannerSlot = el("div", {});
  article.append(bannerSlot);

  // ---- Offline indicator -------------------------------------------------
  // Its own element rather than a bannerSlot child: the re-anchor and fallback
  // banners call bannerSlot.replaceChildren() and would silently eat this one.
  const offlineBanner = banner({
    iconName: "info",
    text: t("reader.offline"),
  });
  offlineBanner.classList.add("offline-banner");
  const setOfflineBanner = (offline) => {
    if (offline) {
      if (!offlineBanner.isConnected) article.insertBefore(offlineBanner, bannerSlot);
    } else if (offlineBanner.isConnected) {
      offlineBanner.remove();
    }
  };
  const onOnline = () => setOfflineBanner(false);
  const onOffline = () => setOfflineBanner(true);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  setOfflineBanner(navigator.onLine === false);

  const content = el("div", { class: "chapter-content", id: "chapter-content" });
  // Ordered `[data-p-idx]` nodes for the current content render. The scroll
  // frame measures these; querying the whole chapter every frame is wasteful.
  // Every `content.innerHTML = renderBlocks(...)` rewrite resets it.
  let blockNodesCache = null;
  content.innerHTML = renderBlocks(blocks);
  blockNodesCache = null;
  article.append(content);

  // ---- Paragraph illustrations ------------------------------------------
  // Saved photos render inline, right after the paragraph they belong to. They
  // are not part of the markdown, so `data-p-idx` is untouched and anchors,
  // bookmarks and progress keep their meaning.
  const illustrations = new Map(
    [...(data.illustrations ?? [])].map((item) => [Number(item.paragraphIndex), item]),
  );
  const illustrationNodes = new Map();

  function illustrationFigure(item) {
    const index = Number(item.paragraphIndex);
    const figure = el("figure", { class: "para-illustration", "data-for-p": String(index) });
    const button = el("button", {
      class: "pi-frame",
      type: "button",
      "aria-label": t("reader.view-illustration"),
    });
    // A `?v=` stamp keeps a repaint from rendering the cached bytes: the URL
    // alone stays stable across regeneration, the row's updatedAt does not.
    const src = `${item.url}?v=${encodeURIComponent(item.updatedAt || item.createdAt || "")}`;
    button.append(el("img", { src, alt: "", loading: "lazy", decoding: "async" }));
    button.addEventListener("click", () => openIllustrationViewer(item));
    figure.append(button);
    return figure;
  }

  /**
   * The node a saved photo hangs off. Every anchored block — paragraph, heading,
   * list item, quote — carries its own `data-p-idx`, so the block is the host;
   * there is no second guess to make.
   */
  function illustrationHost(index) {
    return content.querySelector(`[data-p-idx="${index}"]`);
  }

  function mountIllustration(item) {
    const index = Number(item.paragraphIndex);
    illustrationNodes.get(index)?.remove();
    const host = illustrationHost(index);
    if (!host) return;
    const figure = illustrationFigure(item);
    illustrationNodes.set(index, figure);
    host.after(figure);
  }

  function unmountIllustration(index) {
    illustrationNodes.get(Number(index))?.remove();
    illustrationNodes.delete(Number(index));
  }

  // Reading order, so each figure lands after its own paragraph.
  for (const item of [...illustrations.values()].sort((a, b) => a.paragraphIndex - b.paragraphIndex)) {
    mountIllustration(item);
  }

  const endNote = el("p", { class: "chapter-end" }, t("reader.end-of-chapter"));
  article.append(endNote);

  // Prev / next
  const nav = el("nav", { class: "chapter-nav", "aria-label": t("reader.nav") });
  if (data.prev) {
    nav.append(
      el("a", { class: "btn prev", href: `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(data.prev.slug)}` },
        el("span", {},
          el("span", { class: "nav-label" }, t("reader.previous")),
          el("span", { class: "nav-title" }, data.prev.title),
        ),
      ),
    );
  } else {
    nav.append(el("span", {}));
  }
  if (data.next) {
    nav.append(
      el("a", { class: "btn next", href: `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(data.next.slug)}` },
        el("span", {},
          el("span", { class: "nav-label" }, t("reader.next")),
          el("span", { class: "nav-title" }, data.next.title),
        ),
      ),
    );
  } else {
    nav.append(el("span", {}));
  }
  article.append(nav);

  // ---- Toolbar -----------------------------------------------------------
  const toolbar = el("div", { class: "reader-toolbar", role: "toolbar", "aria-label": t("reader.tools") });
  const markBtn = el("button", { class: "tool", type: "button", "aria-label": t("reader.mark-position"), title: t("reader.mark-title") });
  markBtn.innerHTML = `${icon("bookmark")}<span>${t("reader.mark")}</span>`;
  const hlBtn = el("button", { class: "tool", type: "button", "aria-label": t("reader.highlight-selection"), title: t("reader.highlight") });
  hlBtn.innerHTML = `${icon("highlight")}<span>${t("reader.highlight")}</span>`;
  const tocTool = el("button", { class: "tool", type: "button", "aria-label": t("reader.toc"), title: t("reader.contents") });
  tocTool.innerHTML = `${icon("list")}<span>${t("reader.contents")}</span>`;
  const bmTool = el("button", { class: "tool", type: "button", "aria-label": t("reader.bookmarks"), title: t("reader.bookmarks") });
  bmTool.innerHTML = `${icon("bookmark")}<span>${t("reader.marks")}</span>`;
  const findTool = el("button", {
    class: "tool",
    type: "button",
    "aria-label": t("reader.find"),
    title: t("reader.find"),
    "aria-pressed": "false",
  });
  findTool.innerHTML = `${icon("search")}<span>${t("reader.find-tool")}</span>`;
  const typeTool = el("button", { class: "tool", type: "button", "aria-label": t("reader.display-settings"), title: t("reader.display") });
  typeTool.innerHTML = `${icon("type")}<span>Aa</span>`;
  const histTool = el("button", { class: "tool", type: "button", "aria-label": t("reader.version-history"), title: t("reader.versions-title") });
  histTool.innerHTML = `${icon("history")}<span>${t("reader.history")}</span>`;
  const artTool = el("button", { class: "tool", type: "button", "aria-label": t("reader.illustrate-paragraph"), title: t("reader.illustrate") });
  artTool.innerHTML = `${icon("image")}<span>${t("reader.illustrate")}</span>`;
  toolbar.append(
    markBtn, hlBtn,
    el("span", { class: "divider" }),
    tocTool, bmTool, findTool,
    el("span", { class: "divider" }),
    typeTool, histTool,
    artTool,
  );

  // ---- In-chapter find bar ----------------------------------------------
  const findBar = el("div", {
    class: "reader-find-bar",
    role: "search",
    "aria-label": t("reader.find"),
    hidden: true,
  });
  const findInput = el("input", {
    class: "find-input",
    type: "search",
    placeholder: t("reader.find-placeholder"),
    "aria-label": t("reader.find"),
    enterkeyhint: "search",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
  });
  const findCount = el("span", { class: "find-count", "aria-live": "polite", "aria-atomic": "true" }, "0 / 0");
  const findPrev = el("button", {
    class: "icon-btn find-btn find-prev",
    type: "button",
    "aria-label": t("reader.find-previous"),
    html: icon("back"),
    disabled: true,
  });
  const findNext = el("button", {
    class: "icon-btn find-btn find-next",
    type: "button",
    "aria-label": t("reader.find-next"),
    html: icon("forward"),
    disabled: true,
  });
  const findClose = el("button", {
    class: "icon-btn find-btn find-close",
    type: "button",
    "aria-label": t("reader.find-close"),
    html: icon("close"),
  });
  findBar.append(findInput, findCount, findPrev, findNext, findClose);

  let findOpen = false;
  let findMarks = [];
  let findIndex = 0;

  function paintFindState(scroll) {
    const total = findMarks.length;
    const active = setActiveFindHit(findMarks, findIndex, {
      scroll,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
    if (active >= 0) findIndex = active;
    findCount.textContent = `${total ? findIndex + 1 : 0} / ${total}`;
    findPrev.disabled = total === 0;
    findNext.disabled = total === 0;
  }

  function applyFind({ resetIndex = false, scroll = true } = {}) {
    clearFindHits(content);
    findMarks = markFindHits(content, findInput.value);
    if (resetIndex || findIndex < 0 || findIndex >= findMarks.length) findIndex = 0;
    paintFindState(scroll);
  }

  function stepFind(delta) {
    if (!findMarks.length) return;
    findIndex += delta;
    paintFindState(true);
  }

  function openFind() {
    if (findOpen) {
      findInput.focus({ preventScroll: true });
      findInput.select?.();
      return;
    }
    // ?q= transient marks split text nodes; take them off before marking.
    unwrapSearchHits();
    findOpen = true;
    findBar.hidden = false;
    findTool.setAttribute("aria-pressed", "true");
    applyFind({ resetIndex: false, scroll: true });
    findInput.focus({ preventScroll: true });
    findInput.select?.();
  }

  function closeFind() {
    if (!findOpen) return;
    findOpen = false;
    findBar.hidden = true;
    findTool.setAttribute("aria-pressed", "false");
    clearFindHits(content);
    findMarks = [];
    findIndex = 0;
    findCount.textContent = "0 / 0";
    findPrev.disabled = true;
    findNext.disabled = true;
    if (article.isConnected) article.focus({ preventScroll: true });
  }

  findTool.addEventListener("click", openFind);
  findClose.addEventListener("click", closeFind);
  findPrev.addEventListener("click", () => stepFind(-1));
  findNext.addEventListener("click", () => stepFind(1));
  findInput.addEventListener("input", () => applyFind({ resetIndex: true, scroll: true }));
  findBar.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Enter" && ev.target === findInput) {
      ev.preventDefault();
      stepFind(ev.shiftKey ? -1 : 1);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeFind();
    }
  });

  // No tap-zone overlay: the old left/center/right zones were invisible
  // <button>s fixed over the whole text column, so a long-press for text
  // selection landed on a textless button and mobile browsers walked the
  // selection out to the whole page. Edge/center taps are recognised on the
  // article itself instead (see the touch handlers below), so the finger
  // always lands on the real text.
  root.replaceChildren(progressBar, topbar, findBar, article, toolbar);

  // ---- Progress sync -----------------------------------------------------
  const progressKey = `library.read.${work.slug}.${chapter.slug}`;
  let progressTimer = null;
  let latestProgress = { chapterId: chapter.id, scrollRatio: 0 };
  let lastSent = "";

  async function sendProgress(immediate = false) {
    const payload = {
      chapterId: latestProgress.chapterId,
      // Resolved only when the debounced send actually runs, not per frame.
      paragraphIndex: topVisibleBlockIndex(),
      scrollRatio: Number(latestProgress.scrollRatio.toFixed(4)),
    };
    const sig = JSON.stringify(payload);
    if (sig === lastSent) return;
    lastSent = sig;
    try {
      await api.progress(work.id, payload);
    } catch {
      lastSent = ""; // retry on next tick
    }
  }

  const scheduleProgress = debounce(() => sendProgress(), PROGRESS_DEBOUNCE_MS);

  function topVisibleBlockIndex() {
    if (!blockNodesCache) blockNodesCache = $$("[data-p-idx]", content);
    const nodes = blockNodesCache;
    if (!nodes.length) return 0;
    const anchorY = Math.min(window.innerHeight * 0.28, 200);
    let best = nodes[0];
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom < anchorY) continue;
      if (rect.top <= anchorY) {
        best = node;
        break;
      }
      best = node;
      break;
    }
    return Number(best.dataset.pIdx ?? 0);
  }

  function scrollRatio() {
    const doc = document.documentElement;
    const max = doc.scrollHeight - window.innerHeight;
    if (max <= 0) return 0;
    return Math.min(1, Math.max(0, window.scrollY / max));
  }

  const onScroll = throttleRaf(() => {
    // One layout read per frame; consumers that need the paragraph index
    // (debounced progress PUT and local snapshot) resolve it themselves.
    const ratio = scrollRatio();
    progressBar.style.width = `${(ratio * 100).toFixed(2)}%`;
    // Without a value the bar is a bare progressbar to assistive tech; the
    // percentage is what a screen reader can actually report.
    progressBar.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    latestProgress.scrollRatio = ratio;
    scheduleProgress();
    if (!prefersReducedMotion()) {
      // Hide toolbar while scrolling down, reveal near the bottom / on scroll up.
      // A programmatic jump (restoring a position, following a bookmark) is not
      // the reader scrolling away, so it must never hide the toolbar.
      const y = window.scrollY;
      if (Date.now() < suppressToolbarHideUntil) {
        toolbar.classList.remove("is-hidden");
      } else if (y > lastY + 24 && y > 160) {
        toolbar.classList.add("is-hidden");
      } else if (y < lastY - 12) {
        toolbar.classList.remove("is-hidden");
      }
      if (ratio > 0.985) toolbar.classList.remove("is-hidden");
      lastY = y;
    }
  });
  let lastY = window.scrollY;
  // Restoring progress happens on load; keep the toolbar visible through it.
  let suppressToolbarHideUntil = Date.now() + 1200;

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll, { passive: true });

  // ---- Initial anchor / restore position --------------------------------
  const params = new URLSearchParams(location.search);
  const explicitRatio = Number(params.get("r"));
  const searchQuery = (params.get("q") ?? "").trim();

  function scrollToBlock(index, { flash = true, offset = 0 } = {}) {
    const node = content.querySelector(`[data-p-idx="${index}"]`);
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    const top = window.scrollY + rect.top - 72 - offset;
    window.scrollTo({ top: Math.max(0, top), behavior: prefersReducedMotion() ? "auto" : "smooth" });
    if (flash) {
      node.classList.remove("anchor-flash");
      void node.offsetWidth;
      node.classList.add("anchor-flash");
      setTimeout(() => node.classList.remove("anchor-flash"), 1800);
    }
    return true;
  }

  function scrollToRatio(r) {
    const doc = document.documentElement;
    const max = doc.scrollHeight - window.innerHeight;
    if (max <= 0) return;
    window.scrollTo({ top: Math.round(max * Math.min(1, Math.max(0, r))), behavior: "auto" });
  }

  // Restore: ?bm=<id> wins (it jumps once layout settles, below); then
  // ?r=<ratio>; then the ?q=<query> a search hit carried over; then server
  // progress; then the local cache.
  const pendingBookmarkId = Number(params.get("bm"));
  // Whether a bookmark owns this restore — the `?bm=` jump runs below, once the
  // layout has settled. `q` stands down when it does, and when `?r=` placed the
  // reader. (A `?bm=` with no bookmark in this chapter is not that case, so the
  // hit still gets its jump.)
  const bookmarkPending =
    Number.isFinite(pendingBookmarkId) && pendingBookmarkId > 0
      ? bookmarks.some((b) => b.id === pendingBookmarkId)
      : false;

  // ---- Re-apply a ratio restore once the webfonts settle the layout -----
  // `ensureFonts` above fetches the CJK webface asynchronously, and the swap
  // re-wraps the text: `scrollHeight` is not the one the saved ratio was measured
  // against, so a restore applied in the first frame opens a screen away from
  // where the reader left off. The ratio is therefore remembered and applied
  // once more when `document.fonts.ready` resolves — recomputed against the
  // layout the reader is actually looking at, which is also what the progress
  // sync reads back, so "where you left off" stops drifting.
  //
  // A gesture cancels it: wheel, touchstart or keydown, never `scroll` — the
  // restore itself scrolls, while a programmatic `window.scrollTo` fires none of
  // those three. `disposed` is the view's lifetime flag, so a `fonts.ready` that
  // arrives after the reader was torn down can never move the page the user has
  // navigated to.
  let disposed = false;
  let pendingRatioReplay = null;
  /** Forgets the replay and stops listening. The first gesture ends the watch. */
  function cancelRatioReplay() {
    pendingRatioReplay = null;
    window.removeEventListener("wheel", cancelRatioReplay);
    window.removeEventListener("touchstart", cancelRatioReplay);
    window.removeEventListener("keydown", cancelRatioReplay);
  }
  /**
   * @param {number} ratio the ratio the restore ladder just applied.
   */
  function replayRatioAfterFontsSettle(ratio) {
    // Environments without the font-loading API keep the single restore; faces
    // that are already loaded make `ready` resolve at once, so the replay is a
    // harmless repeat of the same top.
    const ready = document.fonts?.ready;
    // A block jump owns the position. A `?q=` hit never gets here (it sets
    // `restored`, so the saved-progress branch is skipped), but a `?bm=` restore
    // does: the ladder still applies the saved ratio first and the bookmark jump
    // runs after it, once the layout settles. Replaying a ratio over that would
    // drag the reader off the passage they asked for.
    if (!ready || bookmarkPending) return;
    pendingRatioReplay = ratio;
    // One-time listeners: they cost nothing to arm, and the restore is a load-time
    // question that dies with the view.
    window.addEventListener("wheel", cancelRatioReplay, { passive: true, once: true });
    window.addEventListener("touchstart", cancelRatioReplay, { passive: true, once: true });
    window.addEventListener("keydown", cancelRatioReplay, { passive: true, once: true });
    // No frame is waited for: `fonts.ready` already resolves after the layout
    // that the swap triggered, and `scrollToRatio` reads `scrollHeight` itself.
    Promise.resolve(ready).then(() => {
      if (disposed || pendingRatioReplay === null) return;
      const replayed = pendingRatioReplay;
      cancelRatioReplay(); // one replay, ever
      scrollToRatio(replayed);
    }, cancelRatioReplay);
  }

  let restored = false;
  if (Number.isFinite(explicitRatio) && explicitRatio >= 0 && explicitRatio <= 1 && params.has("r")) {
    requestAnimationFrame(() => scrollToRatio(explicitRatio));
    replayRatioAfterFontsSettle(explicitRatio);
    restored = true;
  }
  // A search result links to `/w/<work>/<chapter>?q=<query>`. Land on the block
  // that matched: the backend matches with FTS5 trigrams, which are substring
  // tests, so a case-insensitive substring over the blocks' plain text finds the
  // same passage it did. No match is not an error — the chapter simply opens
  // where the reader left off.
  let searchHitTimer = null;
  if (!restored && !bookmarkPending && searchQuery) {
    const needle = searchQuery.toLowerCase();
    const hitIndex = texts.findIndex((t) => t.toLowerCase().includes(needle));
    if (hitIndex >= 0) {
      restored = true;
      searchHitTimer = setTimeout(unwrapSearchHits, SEARCH_HIT_HIGHLIGHT_MS);
      // Marks go on in the same frame as the jump: the bookmark highlights are
      // applied after this section, so wrapping their finished text nodes beats
      // having them split the marks again afterwards.
      requestAnimationFrame(() => {
        // Find opened before this frame ran: unwrapSearchHits already took the
        // timer off, so marking here would leave hits with nothing to remove.
        if (findOpen) return;
        markSearchHits(content, needle);
        scrollToBlock(hitIndex);
      });
    }
  }
  if (!restored) {
    const cached = readLocalProgress(progressKey);
    const serverProgress =
      workData.progress?.chapterId === chapter.id ? workData.progress : null;
    const ratio = serverProgress?.scrollRatio ?? cached?.scrollRatio ?? 0;
    if (ratio > 0.01) {
      requestAnimationFrame(() => scrollToRatio(ratio));
      replayRatioAfterFontsSettle(ratio);
      restored = true;
    }
  }

  // The transient hits go off on the timer or on teardown, whichever is first.
  // Teardown of a render the shell already detached must not touch that tree.
  function unwrapSearchHits() {
    if (searchHitTimer !== null) {
      clearTimeout(searchHitTimer);
      searchHitTimer = null;
    }
    if (content.isConnected) clearSearchHitMarks(content);
  }

  function readLocalProgress(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  const writeLocalProgress = debounce(() => {
    try {
      localStorage.setItem(
        progressKey,
        JSON.stringify({
          paragraphIndex: topVisibleBlockIndex(),
          scrollRatio: latestProgress.scrollRatio,
          at: Date.now(),
        }),
      );
    } catch {
      /* ignore quota */
    }
  }, LOCAL_PROGRESS_DEBOUNCE_MS);
  window.addEventListener("scroll", writeLocalProgress, { passive: true });

  // ---- Highlight rendering (3-tier resolved positions) ------------------
  const anchorCache = new Map();
  function anchorFor(bm) {
    let anchor = anchorCache.get(bm.id);
    if (!anchor) {
      anchor = resolveAnchor(bm, { active_version_id: chapter.activeVersionId }, texts);
      anchorCache.set(bm.id, anchor);
    }
    return anchor;
  }
  for (const bm of bookmarks) {
    if (bm.kind !== "highlight" || !bm.quote_exact) continue;
    const anchor = anchorFor(bm);
    if (anchor.tier === TIER.FALLBACK) continue; // text is gone; do not misplace it
    const node = content.querySelector(`[data-p-idx="${anchor.paragraphIndex}"]`);
    if (!node) continue;
    applyHighlightToElement(node, anchor.charOffset, bm.quote_exact, bm.color || "amber", bm.id);
  }

  // ---- 3-tier anchor resolution ----------------------------------------
  function resolveAndJump(bm, { autoScroll = true } = {}) {
    const anchor = anchorFor(bm);
    if (!autoScroll) return anchor;

    if (anchor.tier === TIER.EXACT_VERSION) {
      scrollToBlock(anchor.paragraphIndex);
      return anchor;
    }
    if (anchor.tier === TIER.REANCHORED) {
      scrollToBlock(anchor.paragraphIndex);
      showReanchorBanner(bm, anchor);
      return anchor;
    }
    // Fallback: scroll ratio + link to pinned historical snapshot.
    scrollToRatio(anchor.scrollRatio || bm.scroll_ratio || 0);
    showFallbackBanner(bm);
    return anchor;
  }

  function showReanchorBanner(bm, anchor) {
    bannerSlot.replaceChildren();
    const b = banner({
      iconName: "anchor",
      text: t("reader.reanchored", { n: bm.version_num ?? bmVersionLabel(bm) }),
      actions: [
        {
          label: t("reader.update-bookmark"),
          onClick: async () => {
            try {
              const updated = await api.patchBookmark(bm.id, {
                paragraphIndex: anchor.paragraphIndex,
                charOffset: anchor.charOffset,
                scrollRatio: anchor.scrollRatio,
                versionId: chapter.activeVersionId,
              });
              Object.assign(bm, updated);
              bm.version_num = version.versionNum;
              anchorCache.delete(bm.id);
              b.remove();
              toast(t("reader.bookmark-updated"));
            } catch (err) {
              toast(err.message, { error: true });
            }
          },
        },
        { label: t("action.dismiss"), onClick: () => b.remove() },
      ],
    });
    bannerSlot.append(b);
  }

  function bmVersionLabel(bm) {
    const found = versionsCache?.data?.versions?.find((v) => v.id === bm.version_id);
    return found ? `v${found.versionNum}` : `v?`;
  }

  function showFallbackBanner(bm) {
    bannerSlot.replaceChildren();
    const b = banner({
      tone: "warn",
      iconName: "alert",
      text: t("reader.fallback-text"),
      actions: [
        {
          label: t("reader.open-snapshot"),
          onClick: () => openVersionSnapshot(bm.version_id, { fromBookmark: bm }),
        },
        { label: t("action.dismiss"), onClick: () => b.remove() },
      ],
    });
    bannerSlot.append(b);
  }

  if (Number.isFinite(pendingBookmarkId) && pendingBookmarkId > 0) {
    const bm = bookmarks.find((b) => b.id === pendingBookmarkId);
    if (bm) {
      // Defer until layout settles (fonts/images).
      requestAnimationFrame(() => setTimeout(() => resolveAndJump(bm), 60));
    }
  }

  // ---- Bookmark creation ------------------------------------------------
  async function createPlaceBookmark() {
    const index = topVisibleBlockIndex();
    const node = content.querySelector(`[data-p-idx="${index}"]`);
    const text = (node?.textContent ?? "").trim();
    const quote = text.slice(0, 80);
    const label = quote ? `${quote}${text.length > 80 ? "…" : ""}` : t("reader.position", { n: index + 1 });
    markBtn.disabled = true;
    try {
      const bm = await api.createBookmark({
        workId: work.id,
        chapterId: chapter.id,
        versionId: chapter.activeVersionId,
        kind: "place",
        paragraphIndex: index,
        charOffset: 0,
        scrollRatio: scrollRatio(),
        quoteExact: quote || null,
        label,
      });
      bm.version_num = version.versionNum;
      bookmarks.push(bm);
      markBtn.innerHTML = `${icon("bookmarkFilled")}<span>${t("reader.mark-saved")}</span>`;
      markBtn.setAttribute("aria-pressed", "true");
      setTimeout(() => {
        markBtn.innerHTML = `${icon("bookmark")}<span>${t("reader.mark")}</span>`;
        markBtn.removeAttribute("aria-pressed");
      }, 1600);
      toast(t("reader.bookmark-saved"), {
        action: {
          label: t("reader.add-note"),
          onClick: () => promptBookmarkNote(bm),
        },
      });
      if (tocDrawerState?.open) refreshDrawerBookmarks();
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      markBtn.disabled = false;
    }
  }

  async function promptBookmarkNote(bm) {
    const editor = el("div", { class: "note-editor" });
    const quote = el("p", { class: "ne-quote" }, bm.quote_exact || bm.label || t("reader.bookmark"));
    const note = el("textarea", {
      placeholder: t("reader.add-note-placeholder"),
      rows: "3",
      "aria-label": t("reader.bookmark-note"),
    });
    note.value = bm.note ?? "";
    const labelInput = el("input", {
      type: "text",
      placeholder: t("reader.label-optional"),
      "aria-label": t("reader.bookmark-label"),
      value: bm.label ?? "",
      style:
        "padding:.55rem .75rem;border-radius:8px;border:1px solid var(--line-strong);background:var(--bg);color:var(--ink);font-size:.9rem",
    });
    const row = el("div", { class: "ne-row" });
    const dialog = sheet({ title: t("reader.bookmark"), body: el("div", {}, quote, editor), initialFocus: note });
    editor.append(labelInput, note);
    const save = el("button", { class: "btn btn-primary btn-sm", type: "button" }, t("action.save"));
    row.append(el("button", { class: "btn btn-sm", type: "button", onclick: () => dialog.close() }, t("action.cancel")), save);
    editor.append(row);
    save.addEventListener("click", async () => {
      try {
        const updated = await api.patchBookmark(bm.id, {
          note: note.value.trim() || null,
          label: labelInput.value.trim() || null,
        });
        Object.assign(bm, updated);
        dialog.close();
        toast(t("reader.bookmark-saved"));
        refreshDrawerBookmarks();
      } catch (err) {
        toast(err.message, { error: true });
      }
    });
  }

  // ---- Selection → highlight -------------------------------------------
  const selectionBar = el("div", { class: "selection-bar", role: "toolbar", "aria-label": t("reader.highlight-selection") });
  let pendingSelection = null;
  let chosenColor = "amber";
  const colorDots = COLORS.map((c) =>
    el("button", {
      class: "color-dot",
      type: "button",
      "data-color": c,
      "aria-label": t(`reader.colors.${c}`),
      "aria-pressed": String(c === chosenColor),
      onclick: () => {
        chosenColor = c;
        for (const d of colorDots) d.setAttribute("aria-pressed", String(d.dataset.color === c));
      },
    }),
  );
  const saveHlBtn = el("button", { class: "btn btn-primary btn-sm", type: "button" }, t("reader.highlight"));
  const noteHlBtn = el("button", { class: "btn btn-sm", type: "button" }, t("reader.add-note"));
  const cancelHlBtn = el("button", { class: "icon-btn", type: "button", "aria-label": t("action.cancel"), html: icon("close") });
  selectionBar.append(...colorDots, saveHlBtn, noteHlBtn, cancelHlBtn);
  document.body.append(selectionBar);

  function hideSelectionBar() {
    selectionBar.classList.remove("is-open");
    pendingSelection = null;
    window.getSelection()?.removeAllRanges();
  }

  // Tapping the action bar can collapse the native selection before the click
  // event fires on iOS. Briefly ignore selectionchange while the bar is in use.
  let selectionLockUntil = 0;
  selectionBar.addEventListener("pointerdown", () => {
    selectionLockUntil = Date.now() + 900;
  }, { passive: true });

  const onSelectionChange = debounce(() => {
    if (Date.now() < selectionLockUntil) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      selectionBar.classList.remove("is-open");
      pendingSelection = null;
      return;
    }
    if (!content.contains(sel.anchorNode) || !content.contains(sel.focusNode)) return;
    const anchor = selectionToAnchor(sel, content);
    if (!anchor || anchor.quoteExact.trim().length < 2) {
      selectionBar.classList.remove("is-open");
      return;
    }
    pendingSelection = anchor;
    selectionBar.classList.add("is-open");
    if (isApple()) {
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (rect.bottom > window.innerHeight - 120) {
        const y = window.scrollY + rect.bottom + 16;
        window.scrollTo({ top: y - window.innerHeight * 0.62, behavior: "smooth" });
      }
    }
  }, 150);

  document.addEventListener("selectionchange", onSelectionChange);

  async function saveHighlight(withNote) {
    if (!pendingSelection) return;
    const anchor = pendingSelection;
    if (withNote) {
      // Open the note editor first; submit on save.
      openHighlightNoteSheet(anchor);
      return;
    }
    await commitHighlight(anchor, { color: chosenColor });
  }

  async function commitHighlight(anchor, { color = "amber", note = null, label = null } = {}) {
    try {
      const bm = await api.createBookmark({
        workId: work.id,
        chapterId: chapter.id,
        versionId: chapter.activeVersionId,
        kind: "highlight",
        paragraphIndex: anchor.paragraphIndex,
        charOffset: anchor.charOffset,
        scrollRatio: anchor.scrollRatio,
        quoteExact: anchor.quoteExact,
        quotePrefix: anchor.quotePrefix,
        quoteSuffix: anchor.quoteSuffix,
        color,
        note,
        label,
      });
      bm.version_num = version.versionNum;
      bookmarks.push(bm);
      const node = content.querySelector(`[data-p-idx="${bm.paragraph_index}"]`);
      if (node) applyHighlightToElement(node, bm.char_offset, bm.quote_exact, color, bm.id);
      hideSelectionBar();
      toast(t("reader.highlight-saved"), {
        action: {
          label: t("action.undo"),
          onClick: async () => {
            try {
              await api.deleteBookmark(bm.id);
              // Simplest consistent way to remove the <mark> wrappers.
              const i = bookmarks.findIndex((b) => b.id === bm.id);
              if (i >= 0) bookmarks.splice(i, 1);
              rerenderChapterContent();
              toast(t("reader.highlight-removed"));
              refreshDrawerBookmarks();
            } catch (err) {
              toast(err.message, { error: true });
            }
          },
        },
      });
      refreshDrawerBookmarks();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  function rerenderChapterContent() {
    content.innerHTML = renderBlocks(blocks);
    blockNodesCache = null;
    // The innerHTML rewrite drops the figures with the text, so put them back
    // under their paragraphs before the highlights go on.
    illustrationNodes.clear();
    for (const item of [...illustrations.values()].sort((a, b) => a.paragraphIndex - b.paragraphIndex)) {
      mountIllustration(item);
    }
    anchorCache.clear();
    for (const bm of bookmarks) {
      if (bm.kind !== "highlight" || !bm.quote_exact) continue;
      const anchor = anchorFor(bm);
      if (anchor.tier === TIER.FALLBACK) continue;
      const node = content.querySelector(`[data-p-idx="${anchor.paragraphIndex}"]`);
      if (node) applyHighlightToElement(node, anchor.charOffset, bm.quote_exact, bm.color || "amber", bm.id);
    }
    // The rewrite dropped any find marks; put them back on the same hit.
    if (findOpen) applyFind({ resetIndex: false, scroll: false });
  }

  function openHighlightNoteSheet(anchor) {
    const editor = el("div", { class: "note-editor" });
    const quote = el("p", { class: "ne-quote" }, anchor.quoteExact);
    const colors = el("div", { style: "display:flex;gap:.4rem;margin-bottom:.2rem" });
    let color = chosenColor;
    const dots = COLORS.map((c) =>
      el("button", {
        class: "color-dot",
        type: "button",
        "data-color": c,
        "aria-label": t(`reader.color-label.${c}`),
        "aria-pressed": String(c === color),
        onclick: () => {
          color = c;
          for (const d of dots) d.setAttribute("aria-pressed", String(d.dataset.color === c));
        },
      }),
    );
    colors.append(...dots);
    const textarea = el("textarea", { placeholder: t("reader.your-note"), "aria-label": t("reader.note-text") });
    const row = el("div", { class: "ne-row" });
    const save = el("button", { class: "btn btn-primary btn-sm", type: "button" }, t("reader.save-highlight"));
    let dialog;
    row.append(el("button", { class: "btn btn-sm", type: "button", onclick: () => dialog.close() }, t("action.cancel")), save);
    editor.append(quote, colors, textarea, row);
    dialog = sheet({ title: t("reader.add-a-note"), body: editor, initialFocus: textarea });
    save.addEventListener("click", async () => {
      dialog.close();
      await commitHighlight(anchor, { color, note: textarea.value.trim() || null });
    });
  }

  saveHlBtn.addEventListener("click", () => saveHighlight(false));
  noteHlBtn.addEventListener("click", () => saveHighlight(true));
  cancelHlBtn.addEventListener("click", hideSelectionBar);

  // ---- TOC + bookmarks drawer -------------------------------------------
  let tocDrawerState = null;
  const versionsCache = { data: null };

  function refreshDrawerBookmarks() {
    if (!tocDrawerState?.open) return;
    renderDrawerBody("bookmarks");
  }

  function renderDrawerBody(tab) {
    if (!tocDrawerState) return;
    const body = tocDrawerState.content;
    const tabsBar = tocDrawerState.tabsEl;
    for (const btn of $$("button", tabsBar)) btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
    body.replaceChildren();
    if (tab === "chapters") {
      // A long novel's TOC is hundreds of rows; type-to-filter is the practical
      // way to reach a chapter whose number you only half-remember. The value
      // lives on `tocDrawerState`, so switching to Bookmarks and back keeps it.
      const filter = el("input", {
        class: "text-input toc-filter",
        type: "search",
        placeholder: t("reader.filter-chapters"),
        "aria-label": t("reader.filter-chapters-label"),
        autocomplete: "off",
        value: tocDrawerState.chapterFilter ?? "",
      });
      const host = el("div", {});
      body.append(el("div", { class: "toc-filter-bar" }, filter), host);

      const paint = ({ center = false } = {}) => {
        tocDrawerState.chapterFilter = filter.value;
        const needle = filter.value.trim().toLowerCase();
        const chapters = needle
          ? workData.chapters.filter((ch) =>
              ch.title.toLowerCase().includes(needle)
              || String(ch.chapterNumber).includes(needle))
          : workData.chapters;
        if (!chapters.length) {
          host.replaceChildren(
            el("p", { class: "page-sub toc-empty" }, t("reader.no-chapter-match", { q: filter.value.trim() })),
          );
          return;
        }
        let lastVolume = null;
        const list = el("ul", { class: "toc-list" });
        for (const ch of chapters) {
          if (ch.volumeNum !== lastVolume) {
            lastVolume = ch.volumeNum;
            if (ch.volumeLabel || workData.chapters.some((c) => c.volumeNum !== 1)) {
              // Inside the list, so a filtered volume keeps its heading directly
              // above its own chapters instead of stacking every heading first.
              list.append(el("li", { class: "toc-volume" }, ch.volumeLabel || t("volume.label", { n: ch.volumeNum })));
            }
          }
          const hasBm = bookmarks.some((b) => b.chapter_id === ch.id);
          const item = el("li", { class: "toc-item" });
          item.append(
            el(
              "a",
              {
                href: `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(ch.slug)}`,
                class: ch.id === chapter.id ? "is-current" : "",
                "aria-current": ch.id === chapter.id ? "page" : null,
              },
              el("span", { class: "n" }, String(ch.chapterNumber)),
              el("span", { class: "t" }, ch.title),
              hasBm ? el("span", { class: "bm-dot", "aria-label": t("reader.has-bookmarks") }) : null,
            ),
          );
          list.append(item);
        }
        host.replaceChildren(list);
        // Only the unfiltered list needs to find the reader's place; the first
        // match is already at the top of a filtered one.
        if (center) list.querySelector(".is-current")?.scrollIntoView({ block: "center" });
      };

      filter.addEventListener("input", () => paint());
      // Escape clears the filter before it reaches the drawer's close handler.
      filter.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && filter.value) {
          ev.stopPropagation();
          filter.value = "";
          paint();
        }
      });
      paint({ center: true });
    } else {
      const items = bookmarks.filter((b) => b.chapter_id === chapter.id);
      body.append(
        renderBookmarkList(items, {
          showChapter: false,
          emptyText: t("reader.empty-drawer"),
          emptyAction: el(
            "button",
            {
              class: "btn btn-primary btn-sm",
              type: "button",
              onclick: () => createPlaceBookmark(),
            },
            t("reader.mark-position"),
          ),
        }),
      );
    }
  }

  function renderBookmarkList(items, { showChapter = false, emptyText = null, emptyAction = null } = {}) {
    if (!items.length) return emptyState(t("reader.nothing-saved"), emptyText ?? t("reader.no-bookmarks"), { iconName: "bookmark", action: emptyAction });
    const list = el("ul", { class: "bm-list" });
    for (const bm of items) {
      const activeVersion = chapter.activeVersionId;
      const stale = bm.version_id !== activeVersion;
      const li = el("li", { class: `bm-item${stale ? " stale" : ""}`, "data-color": bm.color || "amber" });
      li.append(el("span", { class: "bm-swatch", "aria-hidden": "true" }));
      const main = el("div", { class: "bm-main" });
      if (bm.label) main.append(el("div", { class: "bm-label" }, bm.label));
      if (bm.quote_exact) main.append(el("div", { class: "bm-quote" }, `“${bm.quote_exact}”`));
      if (bm.note) main.append(el("div", { class: "bm-note" }, bm.note));
      const meta = el("div", { class: "bm-meta" });
      if (showChapter) meta.append(el("span", {}, bm.chapterTitle ?? ""));
      meta.append(el("span", {}, formatRelative(bm.created_at)));
      if (stale) meta.append(el("span", { class: "bm-badge" }, t("reader.older-version")));
      main.append(meta);

      const open = el("button", {
        class: "bm-open",
        type: "button",
        "aria-label": bm.label ? t("reader.go-to-bookmark-label", { label: bm.label }) : t("reader.go-to-bookmark"),
        onclick: () => {
          tocDrawerState?.close();
          setTimeout(() => resolveAndJump(bm), 240);
        },
      });
      li.append(main, open, el("div", { class: "bm-actions" }, el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("reader.edit-bookmark"),
        html: icon("edit"),
        onclick: (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          promptBookmarkNote(bm);
        },
      }), el("button", {
        class: "icon-btn",
        type: "button",
        "aria-label": t("reader.delete-bookmark"),
        html: icon("trash"),
        onclick: async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          try {
            await api.deleteBookmark(bm.id);
            const i = bookmarks.findIndex((b) => b.id === bm.id);
            if (i >= 0) bookmarks.splice(i, 1);
            rerenderChapterContent();
            refreshDrawerBookmarks();
            // The drawer keeps no trash, so the toast carries the way back:
            // recreate from the row this closure still holds. Same shape as the
            // global feed's undo (`views/bookmarks.js` `toastDeleted`), and the
            // inverse of the highlight undo in `commitHighlight`. A failed
            // restore leaves the bookmark deleted — the splice above already
            // happened and nothing re-adds it, so the row is never duplicated.
            toast(t("reader.bookmark-deleted"), {
              duration: 6000,
              action: {
                label: t("action.undo"),
                onClick: async () => {
                  try {
                    const created = await api.createBookmark({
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
                    // Local convention for a row the server just made: stamp the
                    // version the reader is on so the anchor tiering treats it as
                    // current (see createPlaceBookmark, commitHighlight).
                    created.version_num = version.versionNum;
                    bookmarks.push(created);
                    rerenderChapterContent();
                    refreshDrawerBookmarks();
                    toast(t("reader.bookmark-restored"));
                  } catch (err) {
                    toast(err.message, { error: true });
                  }
                },
              },
            });
          } catch (err) {
            toast(err.message, { error: true });
          }
        },
      })));
      list.append(li);
    }
    return list;
  }

  function openTocDrawer(initialTab = "chapters") {
    const tabsEl = el("div", { class: "drawer-tabs", role: "tablist" });
    const chaptersTab = el("button", { type: "button", role: "tab", "data-tab": "chapters", "aria-selected": String(initialTab === "chapters") }, t("reader.chapters-tab"));
    const bookmarksTab = el("button", { type: "button", role: "tab", "data-tab": "bookmarks", "aria-selected": String(initialTab === "bookmarks") }, t("reader.bookmarks-tab"));
    tabsEl.append(chaptersTab, bookmarksTab);
    const d = drawer({
      side: "right",
      title: work.title,
      body: el("div", {}),
      tabs: tabsEl,
      onClose: () => {
        if (tocDrawerState) tocDrawerState.open = false;
      },
    });
    tocDrawerState = { open: true, close: d.close, content: d.content, tabsEl, chapterFilter: "" };
    chaptersTab.addEventListener("click", () => renderDrawerBody("chapters"));
    bookmarksTab.addEventListener("click", () => renderDrawerBody("bookmarks"));
    renderDrawerBody(initialTab);
  }

  tocBtn.addEventListener("click", () => openTocDrawer("chapters"));
  tocTool.addEventListener("click", () => openTocDrawer("chapters"));
  bmListBtn.addEventListener("click", () => openTocDrawer("bookmarks"));
  bmTool.addEventListener("click", () => openTocDrawer("bookmarks"));

  if (params.get("drawer") === "bookmarks") {
    setTimeout(() => openTocDrawer("bookmarks"), 120);
  }

  // ---- Settings sheet ---------------------------------------------------
  function openSettings() {
    const body = el("div", {});
    const dialog = sheet({ title: t("reader.settings-title"), body });
    // The resolved script for this chapter. Choosing a manual override
    // re-resolves it (a work's explicit lang still wins) and rebinds controls.
    const view = { script };

    const apply = () => {
      applyPrefs(prefs, view.script);
      savePrefs(prefs);
    };
    const loadFonts = () => {
      if (!isCjk(view.script)) return;
      const { bucket } = typographyFor(prefs, view.script);
      ensureFonts(view.script, bucket.family, { webFonts: prefs.typography.webFonts });
    };
    const scriptSegmented = (options, value, onPick, ariaLabel) => {
      const group = el("div", { class: "seg", role: "group", "aria-label": ariaLabel });
      for (const [optionValue, label] of options) {
        const btn = el("button", {
          type: "button",
          "aria-pressed": String(optionValue === value),
          onclick: () => {
            for (const b of $$("button", group)) b.setAttribute("aria-pressed", String(b === btn));
            onPick(optionValue);
          },
        }, label);
        group.append(btn);
      }
      return group;
    };

    /**
     * The dark-mode schedule row: an on/off toggle and, while it is on, the
     * two ends of the window. It sits under the swatches because a schedule
     * outranks them — dark inside the window, light outside.
     */
    function scheduleRow() {
      const schedule = prefs.themeSchedule;
      const group = el("div", { style: "margin-top:.7rem" });
      group.append(
        el("button", {
          class: "btn btn-sm",
          type: "button",
          "aria-label": t("reader.schedule"),
          "aria-pressed": String(Boolean(schedule)),
          onclick: () => {
            prefs.themeSchedule = prefs.themeSchedule ? null : { ...DEFAULT_THEME_SCHEDULE };
            apply();
            renderBody();
          },
        }, schedule ? t("reader.schedule-on") : t("reader.schedule-off")),
      );

      if (schedule) {
        const timeInput = (key, label) => {
          const input = el("input", {
            class: "text-input",
            type: "time",
            value: schedule[key],
            "aria-label": label,
            style: "width:auto",
          });
          input.addEventListener("change", () => {
            const next = normalizeThemeSchedule({ ...prefs.themeSchedule, [key]: input.value });
            // Half a window is not a schedule: put the last good value back
            // rather than switching dark mode off under the reader.
            if (!next) {
              input.value = prefs.themeSchedule[key];
              toast(t("reader.schedule-invalid"), { error: true });
              return;
            }
            prefs.themeSchedule = next;
            apply();
          });
          return input;
        };
        group.append(
          el("div", { style: "display:flex;gap:.5rem;align-items:center;margin-top:.5rem;flex-wrap:wrap" },
            timeInput("start", t("reader.schedule-starts")),
            timeInput("end", t("reader.schedule-ends")),
          ),
        );
      }

      group.append(
        el("p", { class: "page-sub", style: "margin-top:.5rem" }, t("reader.schedule-hint")),
      );
      return group;
    }

    function renderBody() {
      const { bucket } = typographyFor(prefs, view.script);
      const cjk = isCjk(view.script);
      const groups = [];

      // Theme
      const themeGroup = el("div", { class: "settings-group" });
      themeGroup.append(el("div", { class: "settings-label" }, t("reader.theme")));
      const themeGrid = el("div", { class: "theme-grid" });
      // Auto comes first and is the state a fresh device is in: `theme` null
      // means nothing was picked, so the OS decides and app.js keeps following
      // it. Picking a swatch below stops the follow; Auto resumes it. The
      // schedule is left alone — it outranks this row either way.
      const autoSwatch = el("button", {
        class: "theme-swatch",
        type: "button",
        "aria-pressed": String(prefs.theme == null),
        onclick: () => {
          prefs.theme = null;
          apply();
          // Re-render so the concrete swatches drop their pressed state.
          renderBody();
        },
      });
      autoSwatch.append(
        el("span", {
          class: "sw",
          style: "background:linear-gradient(135deg, #f7f4ee 50%, #16171a 50%)",
        }),
        t("reader.theme-auto"),
      );
      themeGrid.append(autoSwatch);
      for (const theme of THEMES) {
        const sw = el("button", {
          class: "theme-swatch",
          type: "button",
          "aria-pressed": String(prefs.theme === theme),
          onclick: () => {
            // Choosing a theme is the reader taking control back, so the
            // schedule that was forcing dark/light goes off with it.
            prefs.themeSchedule = null;
            prefs.theme = theme;
            apply();
            // Re-render: the schedule row below has to show that it is off.
            renderBody();
          },
        });
        const color =
          theme === "light" ? "#f7f4ee" : theme === "sepia" ? "#f2e8d5" : theme === "dark" ? "#16171a" : "#000000";
        sw.append(el("span", { class: "sw", style: `background:${color}` }), t(`reader.theme-${theme}`));
        themeGrid.append(sw);
      }
      themeGroup.append(themeGrid, scheduleRow());
      groups.push(themeGroup);

      // Asian text: only when the resolved script is CJK.
      if (cjk) {
        const asianGroup = el("div", { class: "settings-group" });
        asianGroup.append(el("div", { class: "settings-label" }, t("reader.asian-text")));

        const scriptRow = el("div", { class: "range-row" }, el("label", {}, t("reader.script")));
        scriptRow.append(
          scriptSegmented(
            [["auto", scriptLabel("auto")], ...CJK_SCRIPTS.map((s) => [s, scriptLabel(s)])],
            prefs.typography.script,
            (value) => {
              prefs.typography.script = value;
              view.script = resolveScript({
                workLang: work.lang ?? workData.work?.lang ?? null,
                prefsScript: value,
                body,
              });
              apply();
              loadFonts();
              renderBody();
            },
            t("reader.script"),
          ),
        );
        asianGroup.append(scriptRow);

        const indentRow = el("div", { class: "range-row" }, el("label", {}, t("reader.indent")));
        indentRow.append(
          scriptSegmented(
            [["0", t("reader.indent-none")], ["1em", "1em"], ["2em", "2em"]],
            bucket.indent,
            (value) => {
              bucket.indent = value;
              apply();
            },
            t("reader.indent"),
          ),
        );
        asianGroup.append(indentRow);

        // Only the remote families (Google) are gated; the 宋体/老宋体 faces are
        // served from this deployment and always apply.
        const fontsBtn = el("button", {
          class: "btn btn-sm",
          type: "button",
          "aria-pressed": String(prefs.typography.webFonts),
          onclick: (ev) => {
            prefs.typography.webFonts = !prefs.typography.webFonts;
            ev.currentTarget.setAttribute("aria-pressed", String(prefs.typography.webFonts));
            ev.currentTarget.textContent = prefs.typography.webFonts ? t("reader.remote-fonts-on") : t("reader.remote-fonts-off");
            apply();
            loadFonts();
          },
        }, prefs.typography.webFonts ? t("reader.remote-fonts-on") : t("reader.remote-fonts-off"));
        asianGroup.append(fontsBtn);
        groups.push(asianGroup);
      }

      // Typeface (the active bucket's own choice, not a global one)
      const typeGroup = el("div", { class: "settings-group" });
      typeGroup.append(el("div", { class: "settings-label" }, t("reader.typeface")));
      typeGroup.append(
        scriptSegmented(
          cjk ? TYPEFACE_OPTIONS[view.script] ?? latinTypefaces() : latinTypefaces(),
          bucket.family,
          (value) => {
            bucket.family = value;
            apply();
            loadFonts();
          },
          t("reader.typeface"),
        ),
      );
      groups.push(typeGroup);

      // Reading sliders bound to the active bucket; width stays global.
      const sliders = el("div", { class: "settings-group" });
      sliders.append(el("div", { class: "settings-label" }, t("reader.reading")));
      const mkRange = (label, get, set, min, max, step, format) => {
        const row = el("div", { class: "range-row" });
        const current = get();
        const input = el("input", { type: "range", min, max, step, value: current, "aria-label": label });
        const val = el("span", { class: "range-val" }, format(current));
        input.addEventListener("input", () => {
          set(Number(input.value));
          val.textContent = format(get());
          apply();
        });
        row.append(el("label", {}, label), input, val);
        return row;
      };
      sliders.append(
        mkRange(t("reader.text-size"), () => bucket.size, (v) => { bucket.size = Math.round(v); }, 14, 28, 1, (v) => `${Math.round(v)}px`),
        mkRange(
          t("reader.line-height"),
          () => bucket.lineHeight,
          (v) => { bucket.lineHeight = Math.round(v * 100) / 100; },
          1.3,
          2.2,
          0.05,
          (v) => Number(v).toFixed(2),
        ),
        mkRange(t("reader.width"), () => prefs.measure, (v) => { prefs.measure = Math.round(v); }, 24, 52, 2, (v) => `${Math.round(v)}rem`),
      );
      groups.push(sliders);

      // Interface language: chrome only, independent of the reading script
      // above. Switching repaints the whole document, because the sheet (and
      // everything behind it) was built from the old dictionary.
      const langGroup = el("div", { class: "settings-group" });
      langGroup.append(el("div", { class: "settings-label" }, t("reader.interface-language")));
      langGroup.append(
        scriptSegmented(
          LOCALES.map((code) => [code, LOCALE_LABELS[code]]),
          getLocale(),
          (value) => {
            if (!setLocale(value)) return;
            // Every string on the page was built in the old language; a reload
            // is the one repaint that cannot miss a node (and keeps the reader
            // on this chapter, since the address does not change).
            location.reload();
          },
          t("reader.interface-language"),
        ),
      );
      groups.push(langGroup);

      // Progress + version history shortcuts
      const actions = el("div", { class: "settings-group", style: "display:flex;gap:.5rem;flex-wrap:wrap" });
      actions.append(
        el("button", { class: "btn btn-sm", type: "button", onclick: () => { dialog.close(); openVersions(); } }, t("reader.version-history")),
        el("a", { class: "btn btn-sm", href: `/w/${encodeURIComponent(work.slug)}` }, t("reader.work-details")),
      );
      groups.push(actions);

      body.replaceChildren(...groups);
    }

    renderBody();

    // Follow the OS when the user hasn't chosen explicitly (before first pick).
    body.dataset.themeSheet = "true";
  }

  toolsBtn.addEventListener("click", openSettings);
  typeTool.addEventListener("click", openSettings);

  // ---- Version history --------------------------------------------------
  async function loadVersions() {
    if (!versionsCache.data) versionsCache.data = await api.versions(work.slug, chapter.id);
    return versionsCache.data;
  }

  async function openVersions() {
    const dialog = drawer({ side: "right", title: t("reader.version-history"), body: el("div", {}) });
    const body = dialog.content;
    body.append(el("div", { class: "skeleton", style: "height:4rem" }));
    try {
      const res = await loadVersions();
      body.replaceChildren();
      body.append(
        el("p", { class: "page-sub", style: "margin:.2rem .2rem .7rem" }, t("reader.versions-intro")),
      );
      for (const v of res.versions) {
        const row = el("div", { class: `version-item${v.isActive ? " is-active" : ""}` });
        const main = el("div", { class: "v-main" });
        main.append(
          el("div", { class: "v-num" }, `v${v.versionNum}${v.isActive ? ` · ${t("reader.active")}` : ""}`),
          el("div", { class: "v-meta" },
            el("span", {}, formatDate(v.createdAt)),
            el("span", { class: "meta-dot" }, "·"),
            el("span", {}, tn("words.count", v.wordCount)),
            el("span", { class: "meta-dot" }, "·"),
            el("span", { class: "mono" }, v.contentHash.slice(0, 10)),
            v.storageMode === "r2" ? el("span", { class: "tag" }, "R2") : null,
          ),
        );
        row.append(main);
        row.append(
          el("button", {
            class: "icon-btn",
            type: "button",
            "aria-label": t("reader.view-version", { n: v.versionNum }),
            html: icon("eye"),
            onclick: () => openVersionSnapshotById(v.id),
          }),
        );
        if (!v.isActive) {
          row.append(
            el("button", {
              class: "btn btn-sm",
              type: "button",
              onclick: async (ev) => {
                const btn = ev.currentTarget;
                btn.disabled = true;
                btn.textContent = "…";
                try {
                  await api.rollback(work.slug, chapter.id, v.versionNum);
                  toast(t("reader.restored", { n: v.versionNum }));
                  setTimeout(() => location.reload(), 700);
                } catch (err) {
                  toast(err.message, { error: true });
                  btn.disabled = false;
                  btn.textContent = t("reader.restore");
                }
              },
            }, t("reader.restore")),
          );
        }
        body.append(row);
      }
      if (!res.versions.length) body.append(emptyState(t("reader.no-versions"), t("reader.no-versions-body"), { iconName: "history" }));
    } catch (err) {
      body.replaceChildren(emptyState(t("reader.versions-failed"), err.message, { iconName: "alert" }));
    }
  }

  async function openVersionSnapshotById(versionId) {
    const res = await loadVersions();
    const match = res.versions.find((v) => v.id === versionId);
    if (!match) {
      toast(t("reader.snapshot-not-found"), { error: true });
      return;
    }
    openVersionSnapshot(versionId, match);
  }

  async function openVersionSnapshot(versionId, metaOrOpts = {}) {
    let versionNum = metaOrOpts?.versionNum;
    if (!versionNum) {
      const res = await loadVersions();
      versionNum = res.versions.find((v) => v.id === versionId)?.versionNum;
    }
    if (!versionNum) {
      toast(t("reader.snapshot-not-found"), { error: true });
      return;
    }
    const body = el("div", {}, el("div", { class: "skeleton", style: "height:8rem" }));
    const dialog = sheet({ title: t("reader.snapshot", { n: versionNum }), body });
    try {
      const snap = await api.version(work.slug, chapter.id, versionNum);
      body.replaceChildren();
      const meta = el("p", { class: "page-sub", style: "margin:.2rem .2rem .8rem" },
        `${formatDate(snap.version.createdAt)} · ${formatWords(snap.version.wordCount)} · ${snap.version.sourceFilename}`);
      body.append(meta);
      if (!snap.version.isActive) {
        body.append(
          el("div", { style: "display:flex;gap:.5rem;margin-bottom:.8rem;flex-wrap:wrap" },
            el("button", {
              class: "btn btn-sm",
              type: "button",
              onclick: async () => {
                try {
                  await api.rollback(work.slug, chapter.id, versionNum);
                  toast(t("reader.restored", { n: versionNum }));
                  setTimeout(() => location.reload(), 700);
                } catch (err) {
                  toast(err.message, { error: true });
                }
              },
            }, t("reader.restore-version")),
            el("span", { class: "tag" }, t("reader.readonly-snapshot")),
          ),
        );
      }
      const viewer = el("div", { class: "chapter-content" });
      const parsed = parseBlocks(snap.body);
      viewer.innerHTML = renderBlocks(parsed);
      body.append(viewer);
    } catch (err) {
      body.replaceChildren(emptyState(t("reader.snapshot-failed"), err.message, { iconName: "alert" }));
    }
  }

  histTool.addEventListener("click", openVersions);

  // ---- Editing + splitting ---------------------------------------------
  // Edits never rewrite a version: each save appends chapter_versions row N+1
  // and activates it, so the existing History drawer can restore anything.
  let splitMode = false;
  let splitBanner = null;

  function exitSplitMode() {
    splitMode = false;
    article.classList.remove("is-splitting");
    splitBanner?.remove();
    splitBanner = null;
  }

  function enterSplitMode() {
    if (splitMode) return;
    // The editor's Split button is reachable while Illustrate is armed; the two
    // modes own the same taps, so leave Illustrate before split takes over.
    exitArtMode();
    splitMode = true;
    article.classList.add("is-splitting");
    toolbar.classList.add("is-hidden");
    splitBanner = banner({
      text: t("reader.split-mode"),
      tone: "warn",
      actions: [{ label: t("action.cancel"), onClick: exitSplitMode }],
    });
    splitBanner.classList.add("split-banner");
    article.append(splitBanner);
    // Staying put is the point: the paragraph to cut at is already on screen.
  }

  function askSplitTitle() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const input = el("input", {
        class: "text-input",
        type: "text",
        value: `${chapter.title} (part 2)`,
        "aria-label": t("reader.split-title"),
      });
      const confirm = el("button", { class: "btn btn-primary", type: "button" }, t("reader.split-here"));
      const cancel = el("button", { class: "btn", type: "button" }, t("action.cancel"));
      const dialog = sheet({
        title: t("reader.split"),
        body: el("div", { class: "edit-sheet" },
          el("p", { class: "page-sub" }, t("reader.split-hint")),
          input,
          el("div", { class: "edit-actions" }, el("span", {}), cancel, confirm),
        ),
        initialFocus: () => input.select(),
        onClose: () => finish(null),
      });
      cancel.addEventListener("click", () => {
        dialog.close();
        finish(null);
      });
      confirm.addEventListener("click", () => {
        const value = input.value.trim();
        if (!value) {
          toast(t("reader.split-needs-title"), { error: true });
          return;
        }
        // Resolve before closing: closing triggers onClose -> finish(null).
        finish(value);
        dialog.close();
      });
    });
  }

  async function splitAt(index) {
    const title = await askSplitTitle();
    if (title === null) return;
    const target = blocks[index];
    if (!target || typeof target.start !== "number") {
      toast(t("reader.split-failed"), { error: true });
      return;
    }
    try {
      const res = await api.splitChapter(work.slug, chapter.id, {
        atOffset: target.start,
        atParagraph: index,
        title,
        baseVersionId: chapter.activeVersionId,
      });
      exitSplitMode();
      toast(t("reader.split-done"));
      navigate(`/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(res.created.slug)}`);
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  content.addEventListener("click", (ev) => {
    if (!splitMode) return;
    const node = ev.target instanceof Element ? ev.target.closest("[data-p-idx]") : null;
    if (!node || !content.contains(node)) return;
    const index = Number(node.dataset.pIdx);
    if (!Number.isFinite(index) || index < 1) {
      toast(t("reader.split-pick-later"));
      return;
    }
    splitAt(index);
  });

  // ---- Illustrate mode --------------------------------------------------
  // The same tap-a-paragraph pattern as split mode, minus the text edit: the
  // tapped block index is what the server reads the paragraph from, so nothing
  // about the text travels in the request. A saved photo on that paragraph is
  // shown with its prompt and a Regenerate/Remove pair; a bare paragraph goes
  // straight to the painted prompt for review.
  let artMode = false;
  let artBanner = null;

  function exitArtMode() {
    artMode = false;
    article.classList.remove("is-illustrating");
    artTool.removeAttribute("aria-pressed");
    artBanner?.remove();
    artBanner = null;
  }

  function enterArtMode() {
    if (splitMode || artMode) return;
    artMode = true;
    article.classList.add("is-illustrating");
    artTool.setAttribute("aria-pressed", "true");
    artBanner = banner({
      text: t("reader.art-mode"),
      tone: "warn",
      actions: [{ label: t("action.cancel"), onClick: exitArtMode }],
    });
    artBanner.classList.add("split-banner");
    article.append(artBanner);
  }

  content.addEventListener("click", (ev) => {
    if (!artMode) return;
    const node = ev.target instanceof Element ? ev.target.closest("[data-p-idx]") : null;
    if (!node || !content.contains(node)) return;
    const index = Number(node.dataset.pIdx);
    if (!Number.isFinite(index)) return;
    const text = (texts[index] ?? "").trim();
    if (!text) {
      toast(t("reader.art-no-text"));
      return;
    }
    ev.preventDefault();
    exitArtMode();
    openIllustrationSheet(index);
  });

  /**
   * The review sheet for one paragraph: shows what the model will be told, lets
   * the reader edit it, then paints. A paragraph that already has a photo opens
   * with its stored prompt, so *Regenerate* starts from the same words instead
   * of guessing again; *Remove* deletes the photo and the object.
   */
  function openIllustrationSheet(index) {
    let dialog;
    const existing = illustrations.get(index);
    // The same options block the AI cover sheet uses: style, mood, era, race,
    // people and scene fold into the paragraph prompt server-side, and the
    // race starts at East Asian for this library's works.
    const panel = artOptionsPanel({ promptLabel: t("reader.illustration-prompt") });
    const { prompt } = panel;
    const preview = el("div", { class: "pi-preview" });
    const cancel = el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel"));
    const go = el("button", { class: "btn btn-primary", type: "button" }, existing ? t("workedit.regenerate") : t("workedit.paint"));
    const goLabel = () => (existing ? t("workedit.regenerate") : t("workedit.paint"));
    const remove = existing
      ? el("button", { class: "btn btn-danger", type: "button" }, t("reader.illustration-remove"))
      : null;

    const showPreview = (item) => {
      preview.replaceChildren();
      if (!item) return;
      preview.append(illustrationFigure(item));
    };
    showPreview(existing);

    // The stored prompt is honoured for the opening round-trip only: once the
    // prompt is on screen, a changed option must rebuild rather than resend it.
    let storedPrompt = existing?.prompt ?? null;

    const refresh = createPrepareLoop({
      panel,
      // A photo that already exists opens from its stored prompt, so the first
      // look is the same words that painted it. Any later refresh — an option
      // changed in the sheet — rebuilds from the paragraph and those options
      // instead, so the fields always mean what they say.
      prepare: (options) => {
        const body = { paragraphIndex: index, ...options };
        if (storedPrompt) body.prompt = storedPrompt;
        storedPrompt = null;
        return api.illustratePrepare(work.slug, chapter.id, body);
      },
      button: go,
      busyLabel: goLabel,
      onPrepared: (prepared) => {
        prompt.value = prepared.prompt;
      },
      onFailed: (err) => {
        toast(err.message, { error: true });
        dialog.close();
      },
    });

    dialog = sheet({
      title: existing ? t("reader.illustration-title-existing") : t("reader.illustration-title-new"),
      body: el("div", {},
        preview,
        el("p", { class: "page-sub pi-quote" }, texts[index] ?? ""),
        panel.node,
        el("p", { class: "page-sub" }, t("reader.illustration-hint")),
      ),
      footer: [cancel, ...(remove ? [remove] : []), go],
    });

    go.addEventListener("click", async () => {
      const text = prompt.value.trim();
      go.disabled = true;
      go.textContent = t("workedit.painting");
      try {
        const result = await api.illustrate(work.slug, chapter.id, {
          paragraphIndex: index,
          ...panel.options(),
          ...(text ? { prompt: text } : {}),
        });
        const item = result.illustration ?? result;
        illustrations.set(index, item);
        unmountIllustration(index);
        mountIllustration(item);
        dialog.close();
        toast(existing ? t("reader.illustration-repainted") : t("reader.illustration-painted"));
      } catch (err) {
        toast(err.message, { error: true });
        go.disabled = false;
        go.textContent = goLabel();
      }
    });

    remove?.addEventListener("click", async () => {
      remove.disabled = go.disabled = true;
      try {
        await api.removeIllustration(work.slug, chapter.id, index);
        illustrations.delete(index);
        unmountIllustration(index);
        dialog.close();
        toast(t("reader.illustration-removed"));
      } catch (err) {
        toast(err.message, { error: true });
        remove.disabled = go.disabled = false;
      }
    });

    refresh();
  }

  /** Full-screen look at a saved photo; Escape, the backdrop and the button close it. */
  function openIllustrationViewer(item) {
    const frame = el("div", { class: "pi-full" });
    const src = `${item.url}?v=${encodeURIComponent(item.updatedAt || item.createdAt || "")}`;
    frame.append(el("img", { src, alt: t("reader.photo-alt") }));
    openLightbox({
      selector: ".illustration-lightbox",
      className: "illustration-lightbox",
      closeClass: "illustration-lightbox-close",
      label: t("reader.photo"),
      closeLabel: t("reader.close-photo"),
      body: frame,
    });
  }

  artTool.addEventListener("click", () => (artMode ? exitArtMode() : enterArtMode()));

  function openEditor() {
    const area = el("textarea", { class: "edit-area", spellcheck: "false", "aria-label": t("reader.chapter-markdown") });
    area.value = body;
    const save = el("button", { class: "btn btn-primary", type: "button" }, t("reader.save-as", { n: version.versionNum + 1 }));
    const dialog = sheet({
      title: t("reader.edit-title"),
      body: el("div", { class: "edit-sheet" },
        el("p", { class: "page-sub" }, t("reader.edit-hint")),
        area,
        el("div", { class: "edit-actions" },
          el("button", {
            class: "btn",
            type: "button",
            onclick: () => {
              dialog.close();
              enterSplitMode();
            },
          }, t("reader.edit-split")),
          el("span", {}),
          el("button", { class: "btn", type: "button", onclick: () => dialog.close() }, t("action.cancel")),
          save,
        ),
      ),
      initialFocus: area,
    });
    save.addEventListener("click", async () => {
      if (!area.value.trim()) {
        toast(t("common.chapter-empty"), { error: true });
        return;
      }
      if (area.value === body) {
        toast(t("reader.no-changes"));
        return;
      }
      save.disabled = true;
      save.textContent = t("action.saving");
      try {
        const res = await api.createVersion(work.slug, chapter.id, {
          body: area.value,
          baseVersionId: chapter.activeVersionId,
        });
        dialog.close();
        toast(t("reader.saved-as", { n: res.versionNum }));
        setTimeout(() => location.reload(), 650);
      } catch (err) {
        toast(err.message, { error: true });
        save.disabled = false;
        save.textContent = t("reader.save-as", { n: version.versionNum + 1 });
      }
    });
  }

  editBtn.addEventListener("click", openEditor);

  // ---- Toolbar actions --------------------------------------------------
  markBtn.addEventListener("click", createPlaceBookmark);
  hlBtn.addEventListener("click", () => {
    const sel = window.getSelection();
    const anchor = sel && !sel.isCollapsed ? selectionToAnchor(sel, content) : null;
    if (anchor) {
      pendingSelection = anchor;
      saveHighlight(false);
    } else {
      toast(t("reader.select-first"));
    }
  });

  // ---- Tap zones / swipe ------------------------------------------------
  const goPrev = () => {
    if (splitMode || artMode) return;
    if (data.prev) navigate(`/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(data.prev.slug)}`);
  };
  const goNext = () => {
    if (splitMode || artMode) return;
    if (data.next) navigate(`/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(data.next.slug)}`);
  };

  // Edge/center taps and horizontal swipes, recognised from the article's own
  // touch stream rather than from overlay buttons (see the note where the
  // zones used to be mounted). A tap zone only fires for a short, nearly
  // stationary touch that never became a selection: a long-press — the
  // text-selection gesture, which the browser answers at ~500ms — exceeds
  // TAP_MAX_MS and leaves a live selection behind, and both facts keep it
  // out of this handler. Taps that land on a link or button keep their own
  // behaviour (the illustration buttons and chapter nav live in the article).
  const TAP_MAX_MS = 300;
  const TAP_MAX_MOVE_PX = 12;
  let touchStart = null;
  const readerTouchHandler = (ev) => {
    if (ev.touches.length !== 1) {
      touchStart = null;
      return;
    }
    touchStart = { x: ev.touches[0].clientX, y: ev.touches[0].clientY, t: Date.now() };
  };
  const readerTouchEnd = (ev) => {
    if (!touchStart) return;
    if (splitMode || artMode) {
      touchStart = null;
      return;
    }
    const start = touchStart;
    touchStart = null;
    const touch = ev.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const dt = Date.now() - start.t;
    // A held touch is a long-press (selection/callout) or a selection-handle
    // drag, never a chapter turn or a tap zone.
    if (dt > 700) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (Math.abs(dx) >= 70 && Math.abs(dx) >= Math.abs(dy) * 1.6) {
      if (dx < 0) goNext();
      else goPrev();
      return;
    }
    if (dt > TAP_MAX_MS || Math.abs(dx) > TAP_MAX_MOVE_PX || Math.abs(dy) > TAP_MAX_MOVE_PX) return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (target?.closest("a, button, input, textarea, select, [contenteditable]")) return;
    // Wide screens never had the zones (they were display:none from 56rem
    // up); a tap on desktop text stays a text tap.
    if (window.matchMedia?.("(min-width: 56rem)").matches) return;
    if (!window.innerWidth) return;
    const fraction = touch.clientX / window.innerWidth;
    if (fraction < 0.22) goPrev();
    else if (fraction > 0.78) goNext();
    else toolbar.classList.toggle("is-hidden");
  };
  article.addEventListener("touchstart", readerTouchHandler, { passive: true });
  article.addEventListener("touchend", readerTouchEnd, { passive: true });

  // ---- Keyboard shortcuts ----------------------------------------------
  const onKey = (ev) => {
    const active = document.activeElement;
    const tag = active?.tagName;
    const editing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active?.isContentEditable;
    // Ctrl+F / Cmd+F opens the in-chapter bar unless a field owns the shortcut.
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "f") {
      if (editing) return;
      ev.preventDefault();
      openFind();
      return;
    }
    if (editing) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "Escape" && findOpen) {
      ev.preventDefault();
      closeFind();
      return;
    }
    if (ev.key === "Escape" && splitMode) {
      exitSplitMode();
      return;
    }
    if (ev.key === "Escape" && artMode) {
      exitArtMode();
      return;
    }
    switch (ev.key) {
      case "ArrowLeft":
      case "h":
        goPrev();
        break;
      case "ArrowRight":
      case "l":
        goNext();
        break;
      case "j":
        window.scrollBy({ top: window.innerHeight * 0.8, behavior: "smooth" });
        break;
      case "k":
        window.scrollBy({ top: -window.innerHeight * 0.8, behavior: "smooth" });
        break;
      case "t":
        openTocDrawer("chapters");
        break;
      case "b":
        openTocDrawer("bookmarks");
        break;
      case "+":
      case "=": {
        const bucket = activeBucket(prefs, script);
        bucket.size = Math.min(28, bucket.size + 1);
        applyPrefs(prefs, script);
        savePrefs(prefs);
        break;
      }
      case "-": {
        const bucket = activeBucket(prefs, script);
        bucket.size = Math.max(14, bucket.size - 1);
        applyPrefs(prefs, script);
        savePrefs(prefs);
        break;
      }
      case "m":
        createPlaceBookmark();
        break;
      default:
        return;
    }
    ev.preventDefault();
  };
  document.addEventListener("keydown", onKey);

  // ---- Flush progress on hide / unload ---------------------------------
  const flush = () => {
    if (document.visibilityState === "hidden") {
      sendProgress(true);
      writeLocalProgress.flush();
    }
  };
  document.addEventListener("visibilitychange", flush);
  const onBeforeUnload = () => {
    // localStorage is synchronous, so flushing before the keepalive send is safe.
    writeLocalProgress.flush();
    // Best-effort: keepalive works for small PUTs during unload.
    const payload = {
      chapterId: chapter.id,
      paragraphIndex: topVisibleBlockIndex(),
      scrollRatio: Number(scrollRatio().toFixed(4)),
    };
    try {
      api.progress(work.id, payload, { keepalive: true }).catch(() => {});
    } catch {
      /* ignore */
    }
  };
  window.addEventListener("pagehide", onBeforeUnload);

  // ---- Next-chapter prefetch --------------------------------------------
  // Warm the service worker's content cache for the chapter the reader is
  // about to turn to, so the next page works with no signal. Fire-and-forget,
  // once per chapter load — not on scroll and not on re-render — and silent: a
  // failed prefetch is just a chapter that is not cached yet.
  const chapterOrder = Array.isArray(workData.chapters) ? workData.chapters : [];
  const orderIndex = chapterOrder.findIndex((c) => c.slug === chapter.slug || c.id === chapter.id);
  const nextInOrder = orderIndex >= 0 ? chapterOrder[orderIndex + 1] : null;
  if (nextInOrder?.slug) api.chapter(slug, nextInOrder.slug).catch(() => {});

  onScroll();

  // ---- Cleanup ----------------------------------------------------------
  // `opts.stale` means the shell is releasing a render the user navigated away
  // from before it finished: release everything, but never flush progress — the
  // position it would write is the abandoned chapter at its top.
  return (opts) => {
    // The view is gone: a `fonts.ready` that lands late must not scroll the page
    // the reader navigated to, and its gesture listeners must not be left on
    // window. Runs for a stale teardown too.
    disposed = true;
    cancelRatioReplay();
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
    window.removeEventListener("scroll", writeLocalProgress);
    window.removeEventListener("pagehide", onBeforeUnload);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    document.removeEventListener("visibilitychange", flush);
    document.removeEventListener("selectionchange", onSelectionChange);
    document.removeEventListener("keydown", onKey);
    article.removeEventListener("touchstart", readerTouchHandler);
    article.removeEventListener("touchend", readerTouchEnd);
    selectionBar.remove();
    tocDrawerState?.close?.();
    document.querySelector(".illustration-lightbox")?.remove();
    document.documentElement.classList.remove("is-cover-view");
    scheduleProgress.cancel?.();
    writeLocalProgress.cancel?.();
    unwrapSearchHits();
    if (findOpen) {
      findOpen = false;
      if (content.isConnected) clearFindHits(content);
    }
    if (!opts?.stale) {
      writeLocalProgress.flush();
      sendProgress(true);
    }
  };
}

/**
 * Wraps every case-insensitive occurrence of `needle` (already lowercased) in
 * the chapter body with <mark class="search-hit">. Best effort per text node: a
 * match that spans inline markup — an emphasised run or a link — is left
 * unmarked, because the scroll already landed on its block. Wrapping preserves
 * textContent, so bookmark character offsets stay valid while the marks are up.
 */
function markSearchHits(content, needle) {
  if (!needle) return 0;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let node;
  while ((node = walker.nextNode())) nodes.push(node);
  let marked = 0;
  for (const textNode of nodes) {
    const text = textNode.nodeValue ?? "";
    const hay = text.toLowerCase();
    let from = 0;
    let at = hay.indexOf(needle);
    if (at < 0) continue;
    const frag = document.createDocumentFragment();
    while (at >= 0) {
      if (at > from) frag.append(document.createTextNode(text.slice(from, at)));
      frag.append(el("mark", { class: "search-hit" }, text.slice(at, at + needle.length)));
      from = at + needle.length;
      at = hay.indexOf(needle, from);
    }
    if (from < text.length) frag.append(document.createTextNode(text.slice(from)));
    textNode.replaceWith(frag);
    marked++;
  }
  return marked;
}

/** Replaces every search-hit mark with its text and merges the split nodes. */
function clearSearchHitMarks(content) {
  for (const mark of $$("mark.search-hit", content)) {
    const text = document.createTextNode(mark.textContent ?? "");
    mark.replaceWith(text);
    text.parentElement?.normalize();
  }
}

