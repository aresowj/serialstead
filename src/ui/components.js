/** Reusable view components: covers, work cards, empty states, toasts, sheets. */

import { $, $$, el, formatWords, kindLabel, statusLabel } from "./lib/dom.js";
import { t, tn } from "./lib/i18n.js";
import { icon } from "./lib/icons.js";

export function coverNode(work, { className = "cover" } = {}) {
  const initials = (work.title || "?")
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((w) => w[0])
    .join("")
    .toUpperCase();

  const fallback = el(
    "span",
    { class: "cover-fallback", "aria-hidden": "true" },
    el("span", { class: "cf-title" }, work.title ?? ""),
    el("span", { class: "cf-author" }, work.author || initials || ""),
  );

  const node = el("span", { class: className });
  if (work.coverUrl) {
    const img = el("img", {
      src: work.coverUrl,
      alt: "",
      loading: "lazy",
      decoding: "async",
      onerror: (e) => {
        e.currentTarget.remove();
      },
    });
    node.append(fallback, img);
    if (img.complete && img.naturalWidth > 0) fallback.remove?.();
    else img.addEventListener("load", () => fallback.remove?.(), { once: true });
  } else {
    node.append(fallback);
  }
  return node;
}

/**
 * The star that marks a work as one of the best on the shelf.
 *
 * `onToggle(work, next)` owns the request; this only owns the button, so the
 * library grid, the work page and the reader all share one optimistic path.
 */
export function favoriteButton(work, onToggle) {
  let favorite = Boolean(work.favorite);
  const label = (value) => (value ? t("favorite.remove") : t("favorite.add"));
  const paint = () => {
    btn.innerHTML = icon(favorite ? "starFilled" : "star");
    btn.setAttribute("aria-pressed", String(favorite));
    btn.setAttribute("aria-label", label(favorite));
    btn.title = label(favorite);
  };
  // `.icon-btn` gives the work page and the reader their normal top-bar button
  // (the sheet has no global svg sizing, so an icon always rides on a host class).
  const btn = el("button", { class: "icon-btn favorite-btn", type: "button" });
  paint();
  btn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const next = !favorite;
    btn.disabled = true;
    try {
      await onToggle(work, next);
      favorite = next;
      paint();
      toast(next ? t("favorite.added") : t("favorite.removed"));
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

/** Chapters that arrived since the reader last opened this work (0 = none). */
function newChapterCount(work) {
  const count = Number(work?.newChapters ?? 0);
  return count > 0 ? count : 0;
}

/**
 * The "N new" pill, or `null` when there is nothing to report. It rides in the
 * card's text column: the cover's corner belongs to the favorite star, and a
 * second chip there would fight it for the same pixels.
 */
function newChaptersBadge(work) {
  const count = newChapterCount(work);
  return count ? el("span", { class: "tag new-chapters" }, tn("new-chapters.pill", count)) : null;
}

/**
 * A full-screen media viewer, shared by the cover and the paragraph photo. The
 * image itself does not dismiss it; the backdrop, the close button and Escape
 * do. `selector` guards against stacking two viewers of the same kind.
 */
export function openLightbox({ selector, className, closeClass = "", label, body, closeLabel = null, trigger = null }) {
  if (document.querySelector(selector)) return null;
  const restoreFocus =
    trigger
    ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const root = el("div", {
    class: className,
    role: "dialog",
    "aria-modal": "true",
    "aria-label": label,
    tabindex: "-1",
  });
  const close = el("button", {
    class: `icon-btn${closeClass ? ` ${closeClass}` : ""}`,
    type: "button",
    "aria-label": closeLabel ?? t("nav.close"),
    html: icon("close"),
  });
  root.append(close, body);
  document.body.append(root);
  document.documentElement.classList.add("is-cover-view");

  const releaseTrap = trapFocus(root);
  let closed = false;
  function closeViewer() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey);
    releaseTrap();
    root.classList.remove("is-open");
    document.documentElement.classList.remove("is-cover-view");
    setTimeout(() => {
      root.remove();
      if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
    }, 180);
  }
  const onKey = (ev) => {
    if (ev.key === "Escape") closeViewer();
  };
  close.addEventListener("click", closeViewer);
  root.addEventListener("click", (ev) => {
    if (ev.target === root) closeViewer();
  });
  document.addEventListener("keydown", onKey);
  requestAnimationFrame(() => root.classList.add("is-open"));
  root.focus({ preventScroll: true });
  return { close: closeViewer, root };
}

/** Full-screen cover viewer. */
export function openCoverViewer(work, trigger = null) {
  return openLightbox({
    selector: ".cover-lightbox",
    className: "cover-lightbox",
    closeClass: "cover-lightbox-close",
    label: t("cover.label", { title: work.title || t("cover.work") }),
    closeLabel: t("cover.close"),
    body: coverNode(work),
    trigger,
  });
}

export function workCard(work, prefs, onToggleFavorite) {
  const href = `/w/${encodeURIComponent(work.slug)}`;
  const count = newChapterCount(work);
  const card = el("a", {
    class: "work-card",
    href,
    // The link's accessible name covers the badge: inside an aria-labelled
    // anchor the pill's own text is never announced.
    "aria-label": count ? `${work.title}, ${tn("new-chapters.pill", count)}` : work.title,
  });
  const cover = coverNode(work);
  cover.classList.add("has-flag");
  cover.append(el("span", { class: "kind-flag" }, kindLabel(work.kind)));
  card.append(cover, el("span", { class: "w-title", lang: work.lang || undefined }, work.title));
  if (prefs?.view === "list") {
    const sub = work.progress
      ? `Ch. ${work.progress.chapterTitle || work.progress.chapterId}`
      : tn("chapters.count", work.chapterCount);
    const badge = newChaptersBadge(work);
    card.append(
      el("span", { class: "w-detail" }, el("span", { class: "w-sub" }, sub), work.author ? el("span", { class: "w-sub" }, work.author) : null, badge),
      el("span", { class: "w-progress" }, work.progress ? `${Math.round((work.progress.scrollRatio || 0) * 100)}%` : ""),
    );
  } else {
    const badge = newChaptersBadge(work);
    // `badge` is null when nothing is new; `append(null)` would stringify to
    // the text "null", so the pill is appended only when it exists.
    card.append(el("span", { class: "w-sub" }, work.author || tn("chapters.short", work.chapterCount)));
    if (badge) card.append(badge);
  }
  if (!onToggleFavorite) return card;
  // The star is a sibling of the link, not a child: interactive content inside
  // <a> is invalid, and a child would be painted under the link it sits on —
  // a swallowed tap that jsdom cannot see.
  return el("div", { class: "work-cell" }, card, favoriteButton(work, onToggleFavorite));
}

export function continueCard(work) {
  const p = work.progress;
  const href = p ? `/w/${encodeURIComponent(work.slug)}/${encodeURIComponent(p.chapterSlug)}` : `/w/${encodeURIComponent(work.slug)}`;
  const pct = p ? Math.round(Math.min(1, Math.max(0, p.scrollRatio || 0)) * 100) : 0;
  const card = el("a", { class: "continue-card", href });
  const badge = newChaptersBadge(work);
  const body = el(
    "span",
    { class: "c-body" },
    el("span", { class: "c-title", lang: work.lang || undefined }, work.title),
    el("span", { class: "c-sub" }, p ? p.chapterTitle || t("home.continue") : t("home.start-reading")),
  );
  // `append(null)` would render the word "null"; the pill joins only when new
  // chapters exist.
  if (badge) body.append(badge);
  body.append(el("span", { class: "progress-track" }, el("span", { class: "progress-fill", style: `width:${pct}%` })));
  card.append(coverNode(work), body);
  return card;
}

export function emptyState(title, message, { iconName = "book", action = null } = {}) {
  return el(
    "div",
    { class: "empty" },
    el("span", { html: icon(iconName) }),
    el("h3", {}, title),
    el("p", {}, message),
    action ? el("div", { class: "empty-action" }, action) : null,
  );
}

export function skeletonGrid(count = 8) {
  const wrap = el("div", { class: "library-grid", "aria-hidden": "true" });
  for (let i = 0; i < count; i++) {
    wrap.append(
      el(
        "div",
        { class: "work-card" },
        el("span", { class: "cover skeleton" }),
        el("span", { class: "skeleton", style: "height:.8rem;width:85%" }),
        el("span", { class: "skeleton", style: "height:.6rem;width:55%" }),
      ),
    );
  }
  return wrap;
}

let toastTimer = null;
export function toast(message, { error = false, action = null, duration = 3200 } = {}) {
  const region = $("#toast-region");
  if (!region) return;
  region.replaceChildren();
  const node = el("div", { class: `toast${error ? " err" : ""}`, role: error ? "alert" : "status" }, message);
  if (action) {
    node.append(
      el("button", {
        class: "toast-action",
        type: "button",
        onclick: () => {
          remove();
          action.onClick?.();
        },
      }, action.label),
    );
  }
  region.append(node);
  if (toastTimer) clearTimeout(toastTimer);
  const remove = () => {
    node.remove();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
  };
  if (duration > 0) toastTimer = setTimeout(remove, duration);
  return remove;
}

export function banner({ text, tone = "info", iconName = "info", actions = [] }) {
  const node = el("div", { class: `banner${tone === "warn" ? " warn" : ""}`, role: "status" });
  node.append(el("span", { html: icon(iconName) }), el("div", { class: "b-body" }, text));
  if (actions.length) {
    const row = el("div", { class: "b-actions" });
    for (const a of actions) row.append(el("button", { class: "btn", type: "button", onclick: a.onClick }, a.label));
    node.querySelector(".b-body").append(row);
  }
  return node;
}

/**
 * Stop the page scrolling behind an open layer. Sheets stack (the reader opens
 * a note sheet over its bookmarks drawer), so the page stays locked until the
 * last one closes rather than the first.
 */
let scrollLocks = 0;
function lockPageScroll() {
  scrollLocks += 1;
  document.documentElement.classList.add("is-scroll-locked");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scrollLocks = Math.max(0, scrollLocks - 1);
    if (!scrollLocks) document.documentElement.classList.remove("is-scroll-locked");
  };
}

/**
 * Modal-ish bottom sheet controller.
 *
 * `initialFocus` is the field the sheet was opened to type in — an element, or
 * a function for sites that also want to select a pre-filled name. It runs
 * after the slide-up so the mobile keyboard does not open over the animation,
 * and never steals focus from something the reader already reached inside.
 */
export function sheet({ title, body, footer = null, onClose, tabs = null, id = null, initialFocus = null }) {
  const scrim = el("div", { class: "scrim" });
  const root = el("div", {
    class: "drawer-sheet",
    role: "dialog",
    "aria-modal": "true",
    "aria-label": title,
    tabindex: "-1",
  });
  if (id) root.id = id;
  const head = el(
    "div",
    { class: "drawer-head" },
    el("span", { class: "sheet-grip", "aria-hidden": "true" }),
    el("h2", {}, title),
    el("button", { class: "icon-btn", type: "button", "aria-label": t("nav.close"), html: icon("close"), onclick: () => close() }),
  );
  root.append(head);
  if (tabs) root.append(tabs);
  const content = el("div", { class: "drawer-body" });
  content.append(body);
  root.append(content);
  if (footer) {
    const foot = el("div", { class: "drawer-foot" });
    foot.append(...(Array.isArray(footer) ? footer : [footer]));
    root.append(foot);
    root.classList.add("has-foot");
  }
  document.body.append(scrim, root);

  const restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const releaseTrap = trapFocus(root);
  const releaseScrollLock = lockPageScroll();
  let closed = false;
  const onKey = (ev) => {
    if (ev.key === "Escape") close();
  };
  function close() {
    if (closed) return;
    closed = true;
    releaseScrollLock();
    document.removeEventListener("keydown", onKey);
    releaseTrap();
    scrim.classList.remove("is-open");
    root.classList.remove("is-open");
    setTimeout(() => {
      scrim.remove();
      root.remove();
      if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
    }, 300);
    onClose?.();
  }
  scrim.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  const focusInitial =
    typeof initialFocus === "function"
      ? initialFocus
      : initialFocus
        ? () => initialFocus.focus({ preventScroll: true })
        : null;
  requestAnimationFrame(() => {
    scrim.classList.add("is-open");
    root.classList.add("is-open");
    if (focusInitial) {
      // Enter the dialog at once so the focus trap and screen readers see it,
      // then move the caret in once the slide-up settles. A field the reader
      // reached in the meantime keeps focus.
      if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
      setTimeout(() => {
        const active = document.activeElement;
        if (!closed && (active === root || !root.contains(active))) focusInitial();
      }, 320);
    } else if (!root.contains(document.activeElement)) {
      root.focus({ preventScroll: true });
    }
  });
  return { close, root, content, scrim };
}

/** Side drawer controller (left or right). */
export function drawer({ side = "right", title, body, tabs = null, onClose }) {
  const scrim = el("div", { class: "scrim" });
  const root = el("aside", {
    class: `drawer ${side === "left" ? "from-left" : "from-right"}`,
    role: "dialog",
    "aria-modal": "true",
    "aria-label": title,
    tabindex: "-1",
  });
  const head = el(
    "div",
    { class: "drawer-head" },
    el("h2", {}, title),
    el("button", { class: "icon-btn", type: "button", "aria-label": t("nav.close"), html: icon("close"), onclick: () => close() }),
  );
  root.append(head);
  if (tabs) root.append(tabs);
  const content = el("div", { class: "drawer-body" });
  content.append(body);
  root.append(content);
  document.body.append(scrim, root);

  const restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const releaseTrap = trapFocus(root);
  const releaseScrollLock = lockPageScroll();
  let closed = false;
  const onKey = (ev) => {
    if (ev.key === "Escape") close();
  };
  function close() {
    if (closed) return;
    closed = true;
    releaseScrollLock();
    document.removeEventListener("keydown", onKey);
    releaseTrap();
    scrim.classList.remove("is-open");
    root.classList.remove("is-open");
    setTimeout(() => {
      scrim.remove();
      root.remove();
      if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
    }, 280);
    onClose?.();
  }
  scrim.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  requestAnimationFrame(() => {
    scrim.classList.add("is-open");
    root.classList.add("is-open");
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
  });
  return { close, root, content, scrim };
}

export function segmented(options, value, onChange, ariaLabel = "") {
  const group = el("div", { class: "seg", role: "group", "aria-label": ariaLabel });
  for (const opt of options) {
    const btn = el("button", {
      type: "button",
      "aria-pressed": String(opt.value === value),
      onclick: () => {
        for (const b of $$("button", group)) b.setAttribute("aria-pressed", String(b === btn));
        onChange(opt.value);
      },
    }, opt.label);
    group.append(btn);
  }
  return group;
}

export function setBusy(button, busy, labelWhenBusy = null) {
  if (!button) return;
  if (busy) {
    button.dataset.prevLabel = button.textContent;
    button.textContent = labelWhenBusy ?? t("action.working");
    button.disabled = true;
  } else {
    if (button.dataset.prevLabel) button.textContent = button.dataset.prevLabel;
    delete button.dataset.prevLabel;
    button.disabled = false;
  }
}

/** Focus trap for dialogs; returns a cleanup fn. */
export function trapFocus(container) {
  const selector = 'a[href],button:not([disabled]),input,select,textarea,[tabindex]:not([tabindex="-1"])';
  const onKey = (ev) => {
    if (ev.key !== "Tab") return;
    const nodes = $$(selector, container).filter((n) => n.offsetParent !== null);
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  };
  container.addEventListener("keydown", onKey);
  return () => container.removeEventListener("keydown", onKey);
}

export function statusMeta(work) {
  return `${kindLabel(work.kind)} · ${statusLabel(work.status)} · ${formatWords(work.wordCountTotal)}`;
}
