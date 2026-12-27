/**
 * Browser port of `src/worker/htmltext.ts` (which in turn mirrors
 * `scripts/lib/text.py` and `scripts/lib/crawl.py`).
 *
 * The conversion walks the parsed DOM with `DOMParser` instead of the Worker's
 * regex pass over an HTML string. The exported surface and the output rules are
 * kept identical so `tests/fixtures/crawl-cases.json` pins both ports. The
 * title-in-`<head>` leakage of the Worker (its regex pass includes `<title>`
 * because it walks the whole document) is reproduced deliberately: the DOM
 * walk includes the document `<title>` node when no dominant main container
 * wins. `chapterBody` then drops that leaked title line exactly like the
 * Worker.
 */

import { cleanText } from "../clean.js";

const TITLE_SUFFIX_RE = /\s+[-–—|]\s+/;
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i;
const MULTI_BLANK = /\n{3,}/g;

const JS_ONLY_MARKERS = [
  "no_robot.js",
  'id="content_loading"',
  "<canvas id=",
  "var string = '",
];

const SKIP_TAGS = new Set([
  "script", "style", "noscript", "template",
  "nav", "aside", "footer", "header", "form", "button", "select",
  "textarea", "iframe", "svg",
]);

const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "header", "footer", "blockquote", "pre",
  "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "figure", "figcaption",
  "table", "ul", "ol", "dl", "dt", "dd", "br", "hr", "main", "aside",
]);

const HEADING_RE = /^h([1-6])$/;

function pyStr(value) {
  return value === null || value === undefined ? "" : String(value);
}

/** `normalize_text` with the default `collapse_blank_lines=True`. */
function normalizeText(text) {
  let out = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\ufeff+/, "");
  out = out.normalize("NFC").replace(/\u00a0/g, " ").replace(/\u3000/g, " ").replace(/\t/g, "    ");
  out = out.split("\n").map((line) => line.replace(/\s+$/u, "")).join("\n");
  out = out.replace(MULTI_BLANK, "\n\n");
  return out.trim() ? `${out.trim()}\n` : "";
}

function compactLength(text) {
  return String(text ?? "").replace(/\s+/g, "").length;
}

function parseHtml(html) {
  return new DOMParser().parseFromString(pyStr(html), "text/html");
}

/**
 * Prefer the main reading container when it holds at least half of the page
 * text. Mirrors the Worker's `article` → `main` → `[role=main]` search order.
 */
function pickMainContent(doc) {
  const total = compactLength(doc.documentElement?.textContent ?? "");
  if (total <= 0) return null;
  for (const selector of ["article", "main", '[role="main"]']) {
    const node = doc.querySelector(selector);
    if (!node) continue;
    if (compactLength(node.textContent ?? "") >= total * 0.5) return node;
  }
  return null;
}

function renderChildren(node) {
  let out = "";
  for (const child of node.childNodes) out += renderNode(child);
  return out;
}

function renderNode(node) {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType !== 1) return ""; // comments, doctype, processing instructions
  const tag = node.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) return "";

  const heading = HEADING_RE.exec(tag);
  if (heading) {
    return `\n\n${"#".repeat(Number(heading[1]))} ${node.textContent ?? ""}\n\n`;
  }
  if (tag === "blockquote") {
    const lines = (node.textContent ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `> ${line}`)
      .join("\n");
    return `\n\n${lines}\n\n`;
  }
  if (tag === "pre") {
    const inner = (node.textContent ?? "").replace(/^\n+|\n+$/g, "");
    return `\n\n\`\`\`\n${inner}\n\`\`\`\n\n`;
  }
  if (tag === "li") return `\n- ${(node.textContent ?? "").trim()}\n`;
  if (tag === "img") {
    const src = node.getAttribute("src") ?? "";
    if (!src) return "";
    const alt = node.getAttribute("alt") ?? "";
    return `\n\n![${alt}](${src})\n\n`;
  }
  if (tag === "a") {
    const href = node.getAttribute("href");
    if (href) return `[${(node.textContent ?? "").trim()}](${href})`;
    return renderChildren(node);
  }
  if (tag === "strong" || tag === "b") return `**${renderChildren(node)}**`;
  if (tag === "em" || tag === "i") return `*${renderChildren(node)}*`;
  if (tag === "code") return `\`${node.textContent ?? ""}\``;
  if (tag === "br") return "\n";
  if (tag === "hr") return "\n\n---\n\n";
  if (BLOCK_TAGS.has(tag)) return `\n\n${renderChildren(node)}\n\n`;
  return renderChildren(node);
}

/**
 * Very small HTML → Markdown converter for prose — the same rules as the
 * Worker: headings, paragraphs, blockquotes, lists, emphasis, links, images,
 * code, `<br>`, and `<hr>`. Page chrome is skipped and a dominant
 * `article`/`main`/`[role=main]` container wins over the full document.
 */
export function htmlToMarkdown(html) {
  const doc = parseHtml(html);
  const main = pickMainContent(doc);
  const root = main ?? doc.documentElement;
  if (!root) return "";
  return normalizeText(renderChildren(root));
}

/**
 * `html_title_suggestion`: og:title, then `<title>` minus its site-name suffix,
 * then the first `<h1>`; null when nothing usable is found.
 */
export function htmlTitleSuggestion(html) {
  const doc = parseHtml(html);
  const text = pyStr(html);

  // og:title is looked up from the raw markup to keep the Worker's exact
  // requirement that the property attribute precedes nothing in particular.
  const ogTag = /<meta\b[^>]*property=["']og:title["'][^>]*>/i.exec(text);
  if (ogTag) {
    const content = /content=["']([^"']*)["']/i.exec(ogTag[0]);
    if (content) {
      const value = decodeEntities(content[1]).trim();
      if (value) return value;
    }
  }
  const titleEl = doc.querySelector("title");
  if (titleEl) {
    const rawTitle = (titleEl.textContent ?? "").trim();
    const match = TITLE_SUFFIX_RE.exec(rawTitle);
    const value = (match ? rawTitle.slice(0, match.index) : rawTitle).trim();
    if (value) return value;
  }
  const h1 = doc.querySelector("h1");
  if (h1) {
    let value = (h1.textContent ?? "").replace(/\s+/g, " ").trim();
    value = value.replace(/^#+\s*/, "");
    if (value) return value;
  }
  return null;
}

const ENTITY_MAP = [
  ["&nbsp;", " "], ["&amp;", "&"], ["&lt;", "<"], ["&gt;", ">"], ["&quot;", '"'],
  ["&#39;", "'"], ["&apos;", "'"], ["&mdash;", "—"], ["&ndash;", "–"],
  ["&hellip;", "…"], ["&ldquo;", "“"], ["&rdquo;", "”"], ["&lsquo;", "‘"],
  ["&rsquo;", "’"], ["&middot;", "·"], ["&bull;", "•"],
];

function decodeEntities(value) {
  let out = String(value ?? "");
  for (const [entity, char] of ENTITY_MAP) out = out.split(entity).join(char);
  out = out.replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
  return out.replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

/** Two or more script-rendering markers mean the HTML carries no chapter text. */
export function looksJsRendered(html) {
  const text = pyStr(html);
  return JS_ONLY_MARKERS.filter((marker) => text.includes(marker)).length >= 2;
}

function stripTags(html) {
  return String(html ?? "").replace(/<[^>]+>/g, "");
}

function squeezeAllWhitespace(text) {
  return String(text ?? "").replace(/\s+/g, "");
}

function stripChars(text, chars) {
  let start = 0;
  let end = text.length;
  const set = new Set(chars);
  while (start < end && set.has(text[start])) start += 1;
  while (end > start && set.has(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/**
 * The Worker's converter walks the whole document, so `<title>` arrives as
 * prose; `chapterBody` removes that leaked line so the browser and Worker
 * import paths produce identical chapter text.
 */
export function dropLeakedTitleLine(markdown, html) {
  const match = TITLE_TAG_RE.exec(pyStr(html));
  if (!match) return markdown;
  const title = squeezeAllWhitespace(stripTags(match[1]));
  if (!title) return markdown;
  const lines = String(markdown ?? "").split("\n");
  for (let index = 0; index < Math.min(3, lines.length); index += 1) {
    if (stripChars(squeezeAllWhitespace(lines[index]), "#").slice(0, 80) === title.slice(0, 80)) {
      return lines.slice(index + 1).join("\n").replace(/^\n+/, "");
    }
  }
  return markdown;
}

/**
 * Page HTML → `{text, dropped}`: markdown-lite, minus the leaked title, cleaned.
 */
export function chapterBody(html, opts = {}) {
  const clean = opts.clean !== false;
  const source = pyStr(html);
  let text;
  if (/<(p|div|br|h[1-6]|article|section)\b/i.test(source)) {
    text = dropLeakedTitleLine(htmlToMarkdown(source), source);
  } else {
    text = source;
  }
  const result = cleanText(text, { dropJunk: clean });
  return { text: pyStr(result.text).trim(), dropped: (result.dropped ?? []).length };
}
