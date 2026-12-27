import { isDemo, demoNotice } from "../lib/demo.js";
/**
 * Paste-and-parse import wizard (client only, no dependencies).
 *
 * Four steps in one view: paste → review → metadata → import. The browser does
 * the parsing and numbering preview; POST /api/import re-validates and
 * renumbers server-side, so a tampered client cannot exceed the caps.
 *
 * Limits: 200 chapters and 1.5 MB per request. Bigger books belong on the CLI
 * (`library_cli.py bootstrap`), which also handles EPUB internals and encoding
 * detection.
 */

import { api } from "../lib/api.js";
import { el } from "../lib/dom.js";
import { scriptLabel, t, tn } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { detectLang, LABELED_SCRIPTS } from "../lib/lang.js";
import { navigate } from "../lib/router.js";
import { parseTagInput } from "../lib/tags.js";
import { autoSplit, detectPattern, splitBySize, splitOnLiteral, splitOnPattern, suggestPattern, utf8Len } from "../lib/split.js";
import { cleanText, stripInvisibles, dropJunkLines } from "../lib/clean.js";
import { toast } from "../components.js";

const MAX_CHAPTERS = 200;
const MAX_BYTES = 1_500_000;
const TOO_LARGE = () => t("import.too-large");
// The Web Share Target only ever hands content over for review; saying so is
// the whole point of the notice.
const SHARED_NOTE = () => t("import.shared-note");

/**
 * What `/import` was opened with by the OS share sheet (see the manifest's
 * `share_target`): `{url}` wins over `{text}` — a shared link is fetched, a
 * shared blob is pasted — and both may carry the shared `{title}`.
 * `null` when nothing was shared, so an ordinary visit changes nothing.
 * Shared text is held to the wizard's own paste cap, nothing new.
 */
function shareHandoff(params) {
  const title = (params.get("title") ?? "").trim();
  const text = (params.get("text") ?? "").trim();
  const url = (params.get("url") ?? "").trim();
  if (!title && !text && !url) return null;
  if (url) return { kind: "url", title, url };
  if (text) return utf8Len(text) > MAX_BYTES ? { kind: "too-large" } : { kind: "text", title, text };
  return { kind: "title", title };
}

const FAMILY_LABELS = {
  cjk_chapter: "第N章",
  cjk_special: "序章 / プロローグ",
  en_chapter: "Chapter N",
  en_chapter_heading: "Markdown #",
  cjk_chapter_bare: "1.0.",
  en_upper_heading: "UPPERCASE",
  bracket_heading: "【Title】",
  decorated_heading: "=====Title=====",
};

const KINDS = () => [
  ["novel", t("kind.novel")],
  ["article", t("kind.article")],
  ["note", t("kind.note")],
];
const STATUSES = () => [
  ["ongoing", t("status.ongoing")],
  ["completed", t("status.completed")],
  ["oneshot", t("status.oneshot")],
];

/**
 * Run the opt-in assist over a work that just imported, and apply what comes
 * back: the summary through the ordinary metadata PATCH, the tags through the
 * ordinary browser-tag PUT (merged, so nothing the wizard already typed is
 * dropped). The import succeeded before this ran, so every failure here is a
 * warning on the way to the work page, never a rollback — and **Summarize** on
 * that page is the retry, with a review step the wizard deliberately skips.
 */
async function applyAiAssist(slug, typedTags) {
  const draft = await api.aiSuggest(slug);
  const summary = String(draft?.summary ?? "").trim();
  if (summary) await api.updateWork(slug, { summary });
  const merged = [...typedTags];
  for (const tag of (draft?.tags ?? []).map(String)) {
    if (tag && !merged.includes(tag)) merged.push(tag);
  }
  if (merged.length !== typedTags.length) await api.setWorkTags(slug, merged);
}

function wordCount(text) {
  const cjkRe = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
  const cjk = (String(text).match(cjkRe) ?? []).length;
  const latin = (String(text).replace(cjkRe, " ").match(/[A-Za-z0-9_'-]+/g) ?? []).length;
  return cjk + latin;
}

function looksLikeHtml(text) {
  return /<(?:p|div|br|h[1-6]|li|ul|ol|em|strong|a|img|blockquote|pre)\b[^>]*>/i.test(String(text ?? ""));
}

// Chrome of a web page: dropped as whole subtrees, never as prose.
const DROP_TAGS = [
  "nav", "aside", "footer", "header", "form", "button", "select", "textarea",
  "iframe", "svg", "noscript", "template",
];
const SKIP_TAGS = ["script", "style", "head", "title", "meta", "link", ...DROP_TAGS];

/** Normalize pasted HTML to Markdown-lite (the reader escapes raw HTML). */
export function htmlToMarkdown(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ""), "text/html");
  const lines = [];

  const inline = (node) => {
    if (node.nodeType === 3) return node.textContent.replace(/\s+/g, " ");
    if (node.nodeType !== 1) return "";
    const tag = node.tagName.toLowerCase();
    if (SKIP_TAGS.includes(tag)) return "";
    const inner = Array.from(node.childNodes).map(inline).join("");
    if (tag === "br") return "\n";
    if (tag === "strong" || tag === "b") return inner.trim() ? `**${inner.trim()}**` : "";
    if (tag === "em" || tag === "i") return inner.trim() ? `*${inner.trim()}*` : "";
    if (tag === "code") return inner.trim() ? `\`${inner.trim()}\`` : "";
    if (tag === "a") {
      const href = node.getAttribute("href");
      const label = inner.trim();
      return href && label ? `[${label}](${href})` : label;
    }
    if (tag === "img") {
      const src = node.getAttribute("src");
      return src ? `![${node.getAttribute("alt") || ""}](${src})` : "";
    }
    return inner;
  };

  const block = (node) => {
    if (node.nodeType === 3) {
      const text = node.textContent.trim();
      if (text) lines.push(text);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (SKIP_TAGS.includes(tag)) return;
    if (/^h[1-6]$/.test(tag)) {
      const text = inline(node).trim();
      if (text) lines.push(`${"#".repeat(Number(tag[1]))} ${text}`);
      return;
    }
    if (tag === "p") {
      const text = inline(node).trim();
      if (text) lines.push(text);
      return;
    }
    if (tag === "blockquote") {
      const text = inline(node).trim();
      if (text) lines.push(text.split("\n").map((line) => `> ${line}`).join("\n"));
      return;
    }
    if (tag === "pre") {
      const text = node.textContent.trim();
      if (text) lines.push(`\`\`\`\n${text}\n\`\`\``);
      return;
    }
    if (tag === "ul" || tag === "ol") {
      let index = 1;
      const items = [];
      for (const child of node.children) {
        if (child.tagName.toLowerCase() !== "li") continue;
        const text = inline(child).trim();
        if (text) items.push(`${tag === "ol" ? `${index++}.` : "-"} ${text}`);
      }
      if (items.length) lines.push(items.join("\n"));
      return;
    }
    if (tag === "hr") {
      lines.push("---");
      return;
    }
    if (tag === "img") {
      const src = node.getAttribute("src");
      if (src) lines.push(`![${node.getAttribute("alt") || ""}](${src})`);
      return;
    }
    if (tag === "br") return;
    if (["div", "section", "article", "main", "body", "figure", "figcaption", "table", "tr", "td", "th"].includes(tag)) {
      for (const child of node.childNodes) block(child);
      return;
    }
    const text = inline(node).trim();
    if (text) lines.push(text);
  };

  // Main-content preference: when a page copy drags in menus and sidebars,
  // convert only the first article/main/[role=main] subtree if it holds at
  // least half of the body text.
  const body = doc.body ?? doc.documentElement;
  const main = pickMainContent(body);
  block(main ?? body);
  return lines.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

function compactLength(text) {
  return String(text ?? "").replace(/\s+/g, "").length;
}

function pickMainContent(body) {
  const first = body.querySelector("article, main, [role=main]");
  if (!first) return null;
  const total = compactLength(body.textContent);
  return total > 0 && compactLength(first.textContent) >= total * 0.5 ? first : null;
}

/**
 * Suggest a work title from a pasted page: og:title, then `<title>` without
 * its trailing ` - SiteName` part, then the first `<h1>`. `null` when empty.
 */
export function htmlTitleSuggestion(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ""), "text/html");
  const og = doc.querySelector('meta[property="og:title"]');
  let value = (og?.getAttribute("content") ?? "").trim();
  if (!value) {
    const title = (doc.querySelector("title")?.textContent ?? "").trim();
    if (title) value = title.split(/\s+[-–—|]\s+/)[0].trim();
  }
  if (!value) {
    const h1 = doc.querySelector("h1");
    if (h1) value = (h1.textContent ?? "").replace(/\s+/g, " ").replace(/^#+\s*/, "").trim();
  }
  return value || null;
}

export async function renderImport(root, { prefs, search } = {}) {
  // The router hands its own `route.search` in; `location.search` stays the
  // fallback so the wizard also works when a view calls it directly.
  const params = search ?? new URLSearchParams(location.search);
  const appendSlug = params.get("work") || "";
  const state = {
    step: 1,
    raw: "",
    mode: "auto",
    custom: { mode: "regex", pattern: "", example: "" },
    customError: "",
    chapters: [],
    warnings: [],
    family: null,
    clean: true,
    dropped: [],
    // Normalised paste, cached so typing a pattern never re-parses the source.
    cache: null,
    // The "From URL" box is rebuilt on every step, so its value lives here.
    fromUrl: "",
    // Set when the chapters came from a crawled TOC page: the work keeps the
    // source URL so "Check for updates" can append what the crawl did not fetch.
    toc: null,
    meta: { title: "", author: "", kind: "novel", status: "completed", lang: "auto", tags: "" },
    // The AI assist is opt-in: nothing reaches a model unless this is checked.
    ai: false,
    target: appendSlug ? "append" : "new",
    appendTitle: appendSlug,
  };

  // A share-sheet hand-off fills the wizard and says where it came from. It
  // never fetches, parses or imports: Fetch, Review and Import stay manual.
  // (Appending to an existing work still keeps that work's own title, which
  // the fetch below writes over anything shared.)
  const shared = shareHandoff(params);
  if (shared) {
    if (shared.kind === "too-large") {
      toast(TOO_LARGE(), { error: true });
    } else {
      if (shared.url) state.fromUrl = shared.url;
      if (shared.text) state.raw = shared.text;
      if (shared.title) state.meta.title = shared.title;
      toast(SHARED_NOTE());
    }
  }

  if (appendSlug) {
    try {
      const detail = await api.work(appendSlug);
      state.appendTitle = detail.work.title;
      state.meta = {
        ...state.meta,
        title: detail.work.title,
        author: detail.work.author || "",
        kind: detail.work.kind,
        status: detail.work.status,
        lang: detail.work.lang || "auto",
        tags: (detail.tags ?? []).join(", "),
      };
    } catch {
      /* keep the slug as the label */
    }
  }

  const normalizedText = () => {
    if (state.cache && state.cache.raw === state.raw && state.cache.clean === state.clean) return state.cache.text;
    const raw = state.raw.replace(/\r\n?/g, "\n").trim();
    let text = looksLikeHtml(raw) ? htmlToMarkdown(raw) : raw;
    text = stripInvisibles(text);
    if (state.clean) {
      const cleaned = dropJunkLines(text);
      text = cleaned.text;
      state.dropped = cleaned.dropped;
    } else {
      state.dropped = [];
    }
    state.cache = { raw: state.raw, clean: state.clean, text };
    return text;
  };

  const planChapters = (plan) => {
    const list = plan.chapters.map((chapter) => ({
      title: chapter.title,
      body: chapter.text,
      enabled: true,
      generated: Boolean(chapter.generated),
    }));
    if (plan.preamble) {
      if (list.length) list[0].body = `${plan.preamble}\n\n${list[0].body}`;
      else list.push({ title: t("import.front-matter"), body: plan.preamble, enabled: true, generated: false });
    }
    return list;
  };

  const parseCustom = (text) => {
    state.chapters = [];
    state.customError = "";
    const value = state.custom.pattern.trim();
    if (!text) return;
    if (!value) {
      state.customError = state.custom.mode === "literal" ? t("import.custom-empty-literal") : t("import.custom-empty-pattern");
      return;
    }
    let plan;
    try {
      plan = state.custom.mode === "literal"
        ? splitOnLiteral(text, value, { minChapters: 1 })
        : splitOnPattern(text, value, { minChapters: 1 });
    } catch (err) {
      // `split.js` raises `Invalid --split-pattern regex: <engine message>`
      // from the shared CLI wording; the engine's own message is already in
      // the reader's language, so show just that part.
      const message = err.message.replace(/^Invalid --split-pattern regex:\s*/, "");
      state.customError = message === err.message ? err.message : t("import.invalid-regex", { message });
      return;
    }
    state.warnings = plan.warnings;
    state.chapters = planChapters(plan);
    if (!state.chapters.length) state.customError = t("import.no-match-pattern");
  };

  const parseInto = () => {
    // Any ordinary parse replaces a crawled chapter list; the source URL only
    // belongs to the crawl that produced it.
    state.toc = null;
    const text = normalizedText();
    state.family = null;
    state.warnings = [];
    state.customError = "";
    if (state.mode === "custom") {
      state.chapters = [];
      parseCustom(text);
      return;
    }
    if (!text) {
      state.chapters = [];
      return;
    }
    if (state.mode === "one") {
      state.chapters = [{
        title: state.meta.title.trim() || t("import.chapter-fallback", { n: 1 }),
        body: text,
        enabled: true,
        generated: !state.meta.title.trim(),
      }];
      return;
    }
    if (state.mode === "size") {
      const plan = splitBySize(text, { maxBytes: 72_000 });
      state.warnings = plan.warnings;
      state.chapters = plan.chapters.map((chapter) => ({
        title: chapter.title,
        body: chapter.text,
        enabled: true,
        generated: Boolean(chapter.generated),
      }));
      return;
    }
    const plan = autoSplit(text);
    state.family = detectPattern(text);
    state.warnings = plan.warnings;
    const list = planChapters(plan);
    if (!list.length) {
      list.push({
        title: state.meta.title.trim() || t("import.chapter-fallback", { n: 1 }),
        body: text,
        enabled: true,
        generated: !state.meta.title.trim(),
      });
    }
    state.chapters = list;
  };

  const enabledChapters = () => state.chapters.filter((chapter) => chapter.enabled);
  const totalBytes = () => enabledChapters().reduce((sum, chapter) => sum + utf8Len(chapter.body), 0);

  // ---- Shell -------------------------------------------------------------
  const page = el("div", { class: "wrap" });
  const header = el(
    "header",
    { style: "display:flex;align-items:center;gap:.5rem;margin:.5rem 0 1rem" },
    el("button", {
      class: "icon-btn",
      type: "button",
      "aria-label": t("nav.back-to-library"),
      html: icon("arrowLeft"),
      onclick: () => navigate("/"),
    }),
    el("div", {}, el("h1", { class: "page-title", style: "font-size:1.5rem" }, t("import.title")), el("p", { class: "page-sub" }, isDemo() ? demoNotice : t("import.subtitle"))),
  );
  const steps = el("div", { class: "chip-row", role: "group", "aria-label": t("import.steps") });
  const body = el("div", {});
  page.append(header, steps, body);
  root.replaceChildren(page);

  function renderSteps() {
    steps.replaceChildren(
      ...[t("import.step-paste"), t("import.step-review"), t("import.step-metadata"), t("import.step-import")].map((label, index) => {
        const current = index + 1 === state.step;
        return el(
          "span",
          {
            class: "chip step-chip",
            "aria-current": current ? "step" : null,
            "aria-label": current ? t("import.step-aria-current", { n: index + 1, label }) : t("import.step-aria", { n: index + 1, label }),
          },
          `${index + 1}. ${label}`,
        );
      }),
    );
  }

  function field(label, node) {
    return el("label", { class: "settings-group" }, el("span", { class: "settings-label" }, label), node);
  }

  function textInput(value, placeholder, onInput, attrs = {}) {
    const input = el("input", { class: "text-input", type: "text", value, placeholder, ...attrs });
    input.addEventListener("input", () => onInput(input.value));
    return input;
  }

  function select(options, value, onChange) {
    const node = el("select", { class: "text-input" });
    for (const [key, label] of options) {
      const option = el("option", { value: key }, label);
      if (key === value) option.selected = true;
      node.append(option);
    }
    node.addEventListener("change", () => onChange(node.value));
    return node;
  }

  function segmented(options, value, onPick) {
    const group = el("div", { class: "seg", role: "group" });
    for (const [key, label] of options) {
      const button = el("button", {
        type: "button",
        "data-key": key,
        "aria-pressed": String(key === value),
        onclick: () => {
          for (const item of group.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === button));
          onPick(key);
        },
      }, label);
      group.append(button);
    }
    return group;
  }

  function setSegmented(group, key) {
    for (const button of group.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.key === key));
    }
  }

  function navRow(back = true, nextLabel = t("import.continue"), onNext = null) {
    const row = el("div", { class: "settings-group", style: "display:flex;gap:.5rem;justify-content:flex-end;flex-wrap:wrap" });
    if (back) {
      row.append(el("button", { class: "btn", type: "button", onclick: () => { state.step -= 1; render(); } }, t("import.back")));
    }
    if (nextLabel) {
      row.append(el("button", { class: "btn btn-primary", type: "button", onclick: onNext }, nextLabel));
    }
    return row;
  }

  /**
   * Direct TOC import: discover the chapter links on a book page and fetch
   * them in batches (the Worker caps one request at ten pages). Success fills
   * the normal review list, so the metadata step and the atomic
   * `POST /api/import` are unchanged. The list is refused rather than
   * truncated when the source says it is incomplete; a batch failure aborts.
   */
  async function crawlToc(url, onProgress) {
    const discovery = await api.importToc({ url });
    if (!discovery.chapters?.length) throw new Error(t("import.no-links"));
    const limit = Math.min(discovery.chapters.length, discovery.maxChapters ?? MAX_CHAPTERS);
    const batchSize = discovery.batchSize ?? 10;
    const chapters = [];
    let bytes = 0;
    let trimmed = discovery.chapters.length > limit;
    batches: for (let index = 0; index < limit; index += batchSize) {
      const batch = discovery.chapters.slice(index, Math.min(index + batchSize, limit));
      onProgress?.(Math.min(index + batch.length, limit), limit);
      const result = await api.importTocChapters({
        chapters: batch.map((target) => ({ url: target.url, wordCount: target.wordCount })),
      });
      for (const [offset, chapter] of result.chapters.entries()) {
        const target = batch[offset];
        const size = utf8Len(chapter.body);
        if (bytes + size > MAX_BYTES) {
          trimmed = true;
          break batches;
        }
        bytes += size;
        chapters.push({
          title: target.title || t("import.chapter-fallback", { n: target.number ?? index + offset + 1 }),
          body: chapter.body,
          // Recorded on `chapters.source_url`, which is what the follow cron
          // reads to tell an already-imported chapter from a new one.
          sourceUrl: target.url,
          enabled: true,
          generated: !target.title,
        });
      }
    }
    if (!chapters.length) throw new Error(t("import.no-text"));
    return { discovery, chapters, trimmed };
  }

  // ---- Step 1: paste ------------------------------------------------------
  function renderPaste() {
    const area = el("textarea", {
      class: "edit-area",
      rows: "14",
      placeholder: t("import.paste-placeholder"),
      spellcheck: "false",
      "aria-label": t("import.text-label"),
    });
    area.value = state.raw;
    area.addEventListener("input", () => {
      state.raw = area.value;
      if (!state.meta.title.trim() && looksLikeHtml(state.raw)) {
        const suggested = htmlTitleSuggestion(state.raw);
        if (suggested) {
          state.meta.title = suggested;
          toast(t("import.title-suggested"));
        }
      }
    });

    const fileInput = el("input", {
      type: "file", disabled: isDemo(),
      accept: ".txt,.md,.markdown,.html,.htm,text/plain,text/markdown,text/html",
      "aria-label": t("import.file-label"),
    });
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        state.raw = await file.text();
        area.value = state.raw;
        if (!state.meta.title) {
          const suggested = looksLikeHtml(state.raw) ? htmlTitleSuggestion(state.raw) : null;
          state.meta.title = suggested || file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
          if (suggested) toast(t("import.title-suggested"));
          render();
        }
        toast(t("import.loaded", { name: file.name }));
      } catch (err) {
        toast(err.message, { error: true });
      }
    });

    const urlInput = el("input", {
      class: "text-input",
      type: "url",
      placeholder: "https://example.com/chapter-1",
      "aria-label": t("import.fetch-url-label"),
    });
    // A shared address survives the step navigation, and an `input[type=url]`
    // blanks a schemeless value on assignment, so a bare host gets the only
    // scheme the fetcher accepts.
    urlInput.value = state.fromUrl ? (/[a-z][a-z0-9+.-]*:/i.test(state.fromUrl) ? state.fromUrl : `https://${state.fromUrl}`) : "";
    urlInput.addEventListener("input", () => {
      state.fromUrl = urlInput.value.trim();
    });
    const fetchButton = el("button", { class: "btn", type: "button", disabled: isDemo() }, t("import.fetch"));
    fetchButton.addEventListener("click", async () => {
      const url = urlInput.value.trim();
      if (!url) {
        toast(t("import.enter-url"), { error: true });
        return;
      }
      fetchButton.disabled = true;
      fetchButton.textContent = t("import.fetching");
      try {
        const result = await api.importUrl({ url });
        state.raw = result.text;
        area.value = state.raw;
        if (looksLikeHtml(result.text) && !state.meta.title.trim()) {
          const suggested = htmlTitleSuggestion(result.text);
          if (suggested) state.meta.title = suggested;
        }
        let host = "";
        try {
          host = new URL(result.finalUrl || url).hostname;
        } catch {
          /* keep the empty host */
        }
        toast(result.warning ? t("import.fetched-warning", { host: host || "page", warning: result.warning }) : t("import.fetched", { host: host || "page" }));
      } catch (err) {
        toast(err.message, { error: true });
      } finally {
        fetchButton.disabled = false;
        fetchButton.textContent = t("import.fetch");
      }
    });

    const tocButton = el("button", { class: "btn", type: "button", disabled: isDemo() }, t("import.crawl"));
    tocButton.addEventListener("click", async () => {
      const url = urlInput.value.trim();
      if (!url) {
        toast(t("import.enter-toc-url"), { error: true });
        return;
      }
      const label = tocButton.textContent;
      tocButton.disabled = fetchButton.disabled = true;
      try {
        const { discovery, chapters, trimmed } = await crawlToc(url, (done, total) => {
          tocButton.textContent = t("import.crawling", { done, total });
        });
        state.raw = "";
        state.cache = null;
        state.mode = "auto";
        state.chapters = chapters;
        // No split happened, so there is no detected heading family to show.
        state.family = null;
        state.warnings = discovery.warnings ?? [];
        state.toc = { sourceUrl: discovery.sourceUrl };
        if (discovery.title) state.meta.title = discovery.title;
        if (discovery.author) state.meta.author = discovery.author;
        if (["ongoing", "completed", "oneshot"].includes(discovery.status)) state.meta.status = discovery.status;
        if (discovery.tags?.length) state.meta.tags = discovery.tags.join(", ");
        state.meta.lang = "auto";
        state.step = 2;
        render();
        const notes = [];
        if (discovery.blocked) notes.push(t("import.blocked", { n: discovery.blocked }));
        if (trimmed) notes.push(t("import.trimmed", { n: chapters.length }));
        if (notes.length) toast(notes.join("; "));
      } catch (err) {
        toast(err.message, { error: true });
      } finally {
        tocButton.disabled = fetchButton.disabled = false;
        tocButton.textContent = label;
      }
    });

    body.replaceChildren(
      el("div", { class: "settings-group" },
        el("div", { class: "settings-label" }, t("import.text-or-file")),
        area,
        el("div", { style: "margin-top:.5rem" }, fileInput),
      ),
      el("div", { class: "settings-group" },
        el("div", { class: "settings-label" }, t("import.from-url")),
        el("div", { style: "display:flex;gap:.5rem;flex-wrap:wrap" }, urlInput, fetchButton, tocButton),
        el("p", { class: "page-sub" }, t("import.fetch-hint")),
      ),
      el("p", { class: "page-sub" }, t("import.paste-hint")),
      navRow(false, t("import.review"), () => {
        if (!state.raw.trim()) {
          toast(t("import.paste-first"), { error: true });
          return;
        }
        parseInto();
        if (!state.meta.title.trim() && state.chapters.length && !state.chapters[0].generated) {
          state.meta.title = state.chapters[0].title;
        }
        state.step = 2;
        render();
      }),
    );
  }

  // ---- Step 2: review -----------------------------------------------------
  const REGEX_EXAMPLES = ["Chapter 12: The Beginning", "第12章 风起", "十二話 出会い", "12. Title"];
  const LITERAL_EXAMPLES = ["----", "***", "◇◇◇"];

  function fillChapterList(list) {
    const items = state.chapters.map((chapter, index) => {
      const item = el("li", { class: `toc-item import-item${chapter.enabled ? "" : " is-disabled"}` });
      const check = el("input", { type: "checkbox", "aria-label": t("import.include", { title: chapter.title || t("import.chapter-fallback", { n: index + 1 }) }) });
      check.checked = chapter.enabled;
      check.addEventListener("change", () => {
        chapter.enabled = check.checked;
        render();
      });
      const title = el("input", {
        class: "text-input",
        type: "text",
        value: chapter.title,
        placeholder: t("import.chapter-title"),
        "aria-label": t("import.title-n", { n: index + 1 }),
      });
      title.addEventListener("input", () => {
        chapter.title = title.value;
      });
      const meta = el("span", { class: "page-sub import-meta" }, t("import.chapter-meta", { words: wordCount(chapter.body).toLocaleString(), bytes: utf8Len(chapter.body) }));
      item.append(check, el("span", { class: "n" }, String(index + 1)), el("div", { class: "import-main" }, title, meta));
      return item;
    });
    list.replaceChildren(...items);
  }

  function fillChips(chips) {
    const nodes = [];
    if (state.family) nodes.push(el("span", { class: "chip", "aria-pressed": "true" }, FAMILY_LABELS[state.family] ?? state.family));
    nodes.push(el("span", { class: "chip" }, t("import.chapters-count", { n: enabledChapters().length })));
    nodes.push(el("span", { class: "chip" }, `${(totalBytes() / 1024).toFixed(0)} KB`));
    if (state.clean && state.dropped.length) nodes.push(el("span", { class: "chip" }, t("import.junk-removed", { n: state.dropped.length })));
    chips.replaceChildren(...nodes);
  }

  /**
   * `lib/split.js` is shared with the Worker and keeps its warnings as plain
   * strings (the CLI prints them verbatim). The wizard is the only reader that
   * *displays* them, so it maps the known shapes onto locale copy here rather
   * than making the shared splitter depend on the UI dictionary. A warning it
   * does not recognise is shown as-is.
   */
  function translateWarning(warning) {
    const text = String(warning ?? "").trim();
    let match = text.match(/^(\d+) chapter\(s\) have no body text$/);
    if (match) return t("split.warn-empty", { n: match[1] });
    match = text.match(/^split pattern matched (\d+) heading\(s\); need at least (\d+)$/);
    if (match) return t("split.warn-few", { n: match[1], min: match[2] });
    if (text === "empty text") return t("split.warn-empty-text");
    if (text === "single chapter fits inline; no split needed") return t("split.warn-single");
    if (text === "No chapter headings found; split at paragraph boundaries by size") return t("split.warn-no-headings");
    return text;
  }

  function fillWarnings(node) {
    const children = [];
    if (state.customError && state.mode === "custom") children.push(el("p", { class: "inline-error" }, state.customError));
    for (const warning of state.warnings) children.push(el("p", { class: "page-sub" }, translateWarning(warning)));
    node.replaceChildren(...children);
  }

  /**
   * Custom split controls. Inputs are built once; typing only refreshes the
   * preview list, chips and warnings, so focus and caret stay put. The source
   * text is parsed once (`normalizedText`) and reused for every keystroke.
   */
  function customPanel({ list, chips, warnings }) {
    const panel = el("div", { class: "settings-group" });
    const modeGroup = segmented(
      [["literal", t("import.plain-text")], ["regex", t("import.regex")]],
      state.custom.mode,
      (value) => {
        if (state.custom.mode === value) return;
        state.custom.mode = value;
        updateModeUi();
      },
    );

    const input = textInput(state.custom.pattern, "", (value) => {
      state.custom.pattern = value;
      suggestNote.textContent = "";
      refreshCustom();
    }, { "aria-label": t("import.pattern-aria") });

    const examples = el("p", { class: "page-sub" });
    const hint = el("p", { class: "page-sub" });
    const suggestNote = el("p", { class: "page-sub" });

    const updateModeUi = () => {
      setSegmented(modeGroup, state.custom.mode);
      const literal = state.custom.mode === "literal";
      input.placeholder = literal ? "----" : "(?i)^Chapter\\s+[0-9]+\\b.*$";
      input.setAttribute("aria-label", literal ? t("import.separator") : t("import.pattern-aria"));
      examples.textContent = t("import.examples", { list: (literal ? LITERAL_EXAMPLES : REGEX_EXAMPLES).join("   ") });
      hint.textContent = literal ? t("import.literal-hint") : t("import.regex-hint");
      refreshCustom();
    };

    const refreshCustom = () => {
      parseCustom(normalizedText());
      fillChapterList(list);
      fillChips(chips);
      fillWarnings(warnings);
    };

    const example = textInput(state.custom.example, t("import.example-placeholder"), (value) => {
      state.custom.example = value;
    }, { "aria-label": t("import.example-label") });
    const suggest = el("button", { class: "btn", type: "button" }, t("import.suggest"));
    suggest.addEventListener("click", () => {
      const result = suggestPattern(state.custom.example);
      if (!result) {
        suggestNote.textContent = t("import.no-pattern");
        return;
      }
      state.custom.mode = result.mode;
      state.custom.pattern = result.pattern;
      input.value = result.pattern;
      suggestNote.textContent = result.mode === "literal" ? t("import.filled-literal") : t("import.filled-regex");
      updateModeUi();
    });

    panel.append(
      el("div", { class: "settings-label" }, t("import.custom-label")),
      modeGroup,
      input,
      examples,
      hint,
    );

    const suggester = el("div", { class: "settings-group" },
      el("div", { class: "settings-label" }, t("import.suggest-from-example")),
      el("div", { style: "display:flex;gap:.5rem;flex-wrap:wrap" }, example, suggest),
      suggestNote,
    );

    updateModeUi();

    return el("div", {}, panel, suggester);
  }

  function renderReview() {
    // A crawled TOC already decided the split: there is no source text to
    // re-split, so the heading-pattern and clean controls would only wipe the
    // fetched list. Titles and inclusion stay editable.
    if (state.toc) {
      const chips = el("div", { class: "chip-row" });
      const list = el("ul", { class: "toc-list import-list" });
      const warnings = el("div", {});
      fillChips(chips);
      fillChapterList(list);
      fillWarnings(warnings);
      let host = "";
      try {
        host = new URL(state.toc.sourceUrl).hostname;
      } catch {
        /* keep the empty host */
      }
      body.replaceChildren(
        el("div", { class: "settings-group" },
          el("div", { class: "settings-label" }, t("import.crawled-chapters")),
          el("p", { class: "page-sub" }, t("import.crawled-from", { host: host || t("import.crawled-chapters") })),
        ),
        chips,
        list,
        warnings,
        navRow(true, t("import.continue"), () => {
          if (!enabledChapters().length) {
            toast(t("import.enable-one"), { error: true });
            return;
          }
          state.step = 3;
          render();
        }),
      );
      return;
    }

    const head = el("div", { class: "settings-group" },
      el("div", { class: "settings-label" }, t("import.split")),
      segmented(
        [["auto", t("import.detect-headings")], ["one", t("import.one-chapter")], ["size", t("import.split-by-size")], ["custom", t("import.custom-pattern")]],
        state.mode,
        (value) => {
          state.mode = value;
          parseInto();
          render();
        },
      ),
    );

    const cleanToggle = el("div", { class: "settings-group" },
      el("label", { class: "settings-label", style: "display:flex;align-items:center;gap:.5rem;cursor:pointer" },
        el("input", {
          type: "checkbox",
          checked: state.clean,
          "aria-label": t("import.clean-junk"),
        }),
        t("import.clean-junk"),
      ),
    );
    const checkbox = cleanToggle.querySelector("input");
    checkbox.addEventListener("change", () => {
      state.clean = checkbox.checked;
      normalizedText();
      parseInto();
      render();
    });

    const chips = el("div", { class: "chip-row" });
    const list = el("ul", { class: "toc-list import-list" });
    const warnings = el("div", {});

    if (state.mode === "custom") {
      body.replaceChildren(
        head,
        cleanToggle,
        customPanel({ list, chips, warnings }),
        chips,
        list,
        warnings,
        navRow(true, t("import.continue"), () => {
          if (!enabledChapters().length) {
            toast(state.customError || t("import.enable-one"), { error: true });
            return;
          }
          if (!state.meta.title.trim()) {
            const first = enabledChapters()[0];
            if (first && !first.generated) state.meta.title = first.title;
          }
          state.step = 3;
          render();
        }),
      );
      return;
    }

    fillChips(chips);
    fillChapterList(list);
    fillWarnings(warnings);

    body.replaceChildren(
      head,
      cleanToggle,
      chips,
      list,
      warnings,
      navRow(true, t("import.continue"), () => {
        if (!enabledChapters().length) {
          toast(t("import.enable-one"), { error: true });
          return;
        }
        if (!state.meta.title.trim()) {
          const first = enabledChapters()[0];
          if (first && !first.generated) state.meta.title = first.title;
        }
        state.step = 3;
        render();
      }),
    );
  }

  // ---- Step 3: metadata ---------------------------------------------------
  function renderMetadata() {
    const titleInput = textInput(state.meta.title, t("import.meta-title"), (value) => { state.meta.title = value; }, { "aria-label": t("import.meta-title") });
    const authorInput = textInput(state.meta.author, t("newwork.field-author"), (value) => { state.meta.author = value; }, { "aria-label": t("newwork.label-author") });
    const tagsInput = textInput(state.meta.tags, t("newwork.field-tags"), (value) => { state.meta.tags = value; }, { "aria-label": t("newwork.label-tags") });
    // A crawled TOC has no paste to inspect: detect from the fetched bodies so
    // the Language row does not claim "Latin" for a Chinese book.
    const detected = detectLang(
      state.toc ? state.chapters.map((chapter) => chapter.body).join("\n") : normalizedText(),
    );

    // The consent step for the AI assist. It is deliberately absent in append
    // mode: chapters joining an existing work must not rewrite its summary.
    const aiToggle = el("input", {
      type: "checkbox",
      "aria-label": t("import.ai-tooltip"),
      checked: state.ai,
    });
    aiToggle.addEventListener("change", () => { state.ai = aiToggle.checked; });
    const aiRow = el("div", { class: "settings-group" },
      el("label", { class: "settings-label", style: "display:flex;align-items:center;gap:.5rem;cursor:pointer" },
        aiToggle, t("import.ai-toggle")),
      el("p", { class: "page-sub" }, t("import.ai-hint")),
    );

    body.replaceChildren(
      el("div", { class: "settings-group" },
        el("div", { class: "settings-label" }, t("import.target")),
        segmented(
          appendSlug
            ? [["new", t("import.new-work")], ["append", t("import.append-to", { title: state.appendTitle })]]
            : [["new", t("import.new-work")]],
          state.target,
          (value) => {
            state.target = value;
            // The toggle is not rendered for an append, so it must not stay armed
            // behind the user's back.
            if (value === "append") state.ai = false;
            render();
          },
        ),
      ),
      field(t("newwork.field-title"), titleInput),
      field(t("newwork.label-author"), authorInput),
      field(t("import.kind"), select(KINDS(), state.meta.kind, (value) => { state.meta.kind = value; })),
      field(t("import.status"), select(STATUSES(), state.meta.status, (value) => { state.meta.status = value; })),
      field(
        t("import.language"),
        select(
          [["auto", t("import.auto-detected", { script: detected ? scriptLabel(detected) : scriptLabel("latin") })], ...LABELED_SCRIPTS.map((code) => [code, scriptLabel(code)])],
          state.meta.lang,
          (value) => { state.meta.lang = value; },
        ),
      ),
      field(t("import.tags"), tagsInput),
      ...(state.target === "append" ? [] : [aiRow]),
      navRow(true, t("import.review-import"), () => {
        if (state.target === "new" && !state.meta.title.trim()) {
          toast(t("import.needs-title"), { error: true });
          return;
        }
        state.step = 4;
        render();
      }),
    );
  }

  // ---- Step 4: commit -----------------------------------------------------
  function renderCommit() {
    const chapters = enabledChapters();
    const bytes = totalBytes();
    // A crawled TOC has no single paste to inspect; detect from the bodies.
    const sourceText = state.toc ? chapters.map((chapter) => chapter.body).join("\n") : normalizedText();
    const lang = state.meta.lang === "auto" ? detectLang(sourceText) : state.meta.lang;

    const commit = async (button) => {
      if (!chapters.length) {
        toast(t("import.nothing"), { error: true });
        return;
      }
      if (chapters.length > MAX_CHAPTERS || bytes > MAX_BYTES) {
        toast(TOO_LARGE(), { error: true });
        return;
      }
      button.disabled = true;
      button.textContent = t("import.importing");
      const tags = parseTagInput(state.meta.tags);
      try {
        const result = await api.importWork({
          mode: state.target,
          targetSlug: state.target === "append" ? appendSlug : undefined,
          work: {
            title: state.meta.title.trim() || undefined,
            author: state.meta.author.trim() || undefined,
            kind: state.meta.kind,
            status: state.meta.status,
            lang: lang ?? null,
            sourceUrl: state.toc?.sourceUrl,
            tags,
          },
          chapters: chapters.map((chapter) => ({
            title: chapter.title,
            body: chapter.body,
            ...(chapter.sourceUrl ? { sourceUrl: chapter.sourceUrl } : {}),
          })),
        });
        toast(
          result.cover ? t("import.imported-cover", { n: result.chapters }) : t("import.imported", { n: result.chapters }),
        );
        if (state.ai && state.target !== "append") {
          button.textContent = t("work.summarizing");
          try {
            await applyAiAssist(result.work.slug, tags);
            toast(t("import.ai-added"));
          } catch (err) {
            toast(t("import.ai-failed", { message: err.message }), { error: true });
          }
        }
        navigate(`/w/${encodeURIComponent(result.work.slug)}`);
      } catch (err) {
        toast(err.message, { error: true });
        button.disabled = false;
        button.textContent = t("import.import");
      }
    };

    const summary = el("div", { class: "settings-group" },
      el("div", { class: "settings-label" }, t("import.summary")),
      el("p", {}, t("import.summary-line", { n: chapters.length, size: (bytes / 1024).toFixed(0), lang: lang ? scriptLabel(lang) : scriptLabel("latin") })),
      el("p", { class: "page-sub" }, state.target === "append" ? t("import.append-line", { title: state.appendTitle }) : t("import.new-line", { title: state.meta.title || t("import.untitled") })),
      el("p", { class: "page-sub" }, t("import.cover-hint")),
    );

    body.replaceChildren(
      summary,
      el("div", { class: "settings-group", style: "display:flex;gap:.5rem;justify-content:flex-end;flex-wrap:wrap" },
        el("button", { class: "btn", type: "button", onclick: () => { state.step = 3; render(); } }, t("import.back")),
        el("button", { class: "btn btn-primary", type: "button", disabled: isDemo(), onclick: (ev) => commit(ev.currentTarget) }, t("import.import")),
      ),
    );
  }

  function render() {
    renderSteps();
    if (state.step === 1) renderPaste();
    else if (state.step === 2) renderReview();
    else if (state.step === 3) renderMetadata();
    else renderCommit();
  }

  render();
  return () => {};
}
