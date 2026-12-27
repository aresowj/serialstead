/**
 * HTML → Markdown-lite and chapter-body extraction, for the Worker.
 *
 * A port of `scripts/lib/text.py`'s `html_to_markdown` converter together with
 * the body pipeline of `scripts/lib/crawl.py` (`chapter_body`,
 * `_drop_leaked_title_line`, `_looks_js_rendered`, `_JS_ONLY_MARKERS`). The
 * Python CLI stays the source of truth: every rule here mirrors it, and
 * `tests/fixtures/crawl-cases.json` pins the two ports against each other
 * (the Python half is `tests/python/test_crawl_parity.py`).
 *
 * Junk cleaning is deliberately NOT re-implemented: `cleanText` is the shared
 * port of `scripts/lib/clean.py` that the browser importer and the Worker
 * already use (see `src/worker/lang.ts` for the same reuse pattern).
 */

import { cleanText } from "../ui/lib/clean.js";

// ---- regexes, one for one with scripts/lib/text.py --------------------------
const TAG_RE = /<[^>]+>/g;
const SCRIPT_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const BLOCK_TAGS = [
  "p", "div", "section", "article", "header", "footer", "blockquote", "pre",
  "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "figure", "figcaption",
  "table", "ul", "ol", "dl", "dt", "dd", "br", "hr", "main", "aside",
];
const BLOCK_RE = new RegExp(`</?(?:${BLOCK_TAGS.join("|")})\\b[^>]*>`, "gi");
const IMG_ATTR_RE = /([\w:-]+)\s*=\s*["']([^"']*)["']/g;

/**
 * Page chrome dropped as whole subtrees (the same list as the browser port in
 * `src/ui/views/import.js`). The match runs to the *first* closing tag of the
 * same name — nested containers of the same tag are not tracked, an accepted
 * limitation of this small converter.
 */
const DROP_TAGS = "nav|aside|footer|header|form|button|select|textarea|iframe|svg|noscript|template";
const DROP_RE = new RegExp(`<(?:${DROP_TAGS})\\b[^>]*>[\\s\\S]*?<\\/(?:${DROP_TAGS})\\s*>`, "gi");

const MAIN_PATTERNS: Array<{ rx: RegExp; group: number }> = [
  { rx: /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i, group: 1 },
  { rx: /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i, group: 1 },
  { rx: /<(\w[\w-]*)\b[^>]*\brole=["']?main["']?[^>]*>([\s\S]*?)<\/\1\s*>/i, group: 2 },
];

const OG_TITLE_RE = /<meta\b[^>]*property=["']og:title["'][^>]*>/i;
const CONTENT_ATTR_RE = /content=["']([^"']*)["']/i;
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i;
const H1_RE = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i;
const TITLE_SUFFIX_RE = /\s+[-–—|]\s+/;

/** Insertion order matters: the map is applied pairwise, like the Python dict. */
const ENTITY_MAP: Array<[string, string]> = [
  ["&nbsp;", " "], ["&amp;", "&"], ["&lt;", "<"], ["&gt;", ">"], ["&quot;", '"'],
  ["&#39;", "'"], ["&apos;", "'"], ["&mdash;", "—"], ["&ndash;", "–"],
  ["&hellip;", "…"], ["&ldquo;", "“"], ["&rdquo;", "”"], ["&lsquo;", "‘"],
  ["&rsquo;", "’"], ["&middot;", "·"], ["&bull;", "•"],
];

const MULTI_BLANK = /\n{3,}/g;

/** Body page markers that mean "the text is not in this HTML". */
const JS_ONLY_MARKERS = [
  "no_robot.js",
  'id="content_loading"',
  "<canvas id=",
  "var string = '",
];

// ---- small Python-compatible text helpers ----------------------------------
function pyStr(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function unescapeHtml(text: string): string {
  let out = String(text ?? "");
  for (const [entity, char] of ENTITY_MAP) out = out.split(entity).join(char);
  out = out.replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
  return out.replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function stripTags(html: string): string {
  return String(html ?? "").replace(TAG_RE, "");
}

function stripInline(html: string): string {
  return unescapeHtml(stripTags(html));
}

/** `re.sub(r"\s+", "", s)` — the collapse used for length and title compares. */
function squeezeAllWhitespace(text: string): string {
  return String(text ?? "").replace(/\s+/g, "");
}

/** Visible text length of a fragment, ignoring whitespace (`_tag_text_length`). */
function tagTextLength(html: string): number {
  return squeezeAllWhitespace(unescapeHtml(stripTags(html))).length;
}

/** `str.strip(chars)` — strip every listed character from both ends. */
function stripChars(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  const set = new Set(chars);
  while (start < end && set.has(text[start])) start += 1;
  while (end > start && set.has(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** `normalize_text` with the default `collapse_blank_lines=True`. */
function normalizeText(text: string): string {
  let out = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\ufeff+/, "");
  out = out.normalize("NFC").replace(/\u00a0/g, " ").replace(/\u3000/g, " ").replace(/\t/g, "    ");
  out = out.split("\n").map((line) => line.replace(/\s+$/u, "")).join("\n");
  out = out.replace(MULTI_BLANK, "\n\n");
  return out.trim() ? `${out.trim()}\n` : "";
}

// ---- the converter ----------------------------------------------------------
/** Prefer the main reading container when it holds ≥50% of the body text. */
function mainContent(html: string): string {
  for (const { rx, group } of MAIN_PATTERNS) {
    const match = rx.exec(html);
    if (!match) continue;
    const inner = match[group] ?? "";
    const total = tagTextLength(html);
    if (total > 0 && tagTextLength(inner) >= total * 0.5) return inner;
  }
  return html;
}

function imgToMarkdown(attrs: string): string {
  const found: Record<string, string> = {};
  for (const match of attrs.matchAll(IMG_ATTR_RE)) found[match[1]] = match[2];
  const src = found.src ?? "";
  const alt = found.alt ?? "";
  if (!src) return "";
  return `\n\n![${alt}](${src})\n\n`;
}

/**
 * Very small, dependency-free HTML → Markdown converter for prose: headings,
 * paragraphs, blockquotes, lists, emphasis, links, images, code and `<br>`.
 * Page chrome is dropped as whole subtrees and a dominant
 * `article`/`main`/`[role=main]` container wins over the full body. Anything
 * unknown is unwrapped. Mirrors `html_to_markdown` step for step.
 */
export function htmlToMarkdown(html: string): string {
  let text = mainContent(pyStr(html));
  text = text.replace(SCRIPT_RE, "");
  text = text.replace(COMMENT_RE, "");
  text = text.replace(DROP_RE, "");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");

  for (let level = 1; level <= 6; level += 1) {
    const hashes = "#".repeat(level);
    text = text.replace(
      new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)</h${level}>`, "gi"),
      (_m, inner: string) => `\n\n${hashes} ${stripInline(inner)}\n\n`,
    );
  }

  text = text.replace(
    /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_m, inner: string) =>
      `\n\n${stripInline(inner)
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => `> ${line.trim()}`)
        .join("\n")}\n\n`,
  );
  text = text.replace(
    /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi,
    (_m, inner: string) => `\n\n\`\`\`\n${unescapeHtml(stripTags(inner)).replace(/^\n+|\n+$/g, "")}\n\`\`\`\n\n`,
  );
  text = text.replace(
    /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
    (_m, inner: string) => `\n- ${stripInline(inner).trim()}\n`,
  );
  text = text.replace(/<img\b([^>]*)\/?>/gi, (_m, inner: string) => imgToMarkdown(inner));
  text = text.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => `[${stripInline(inner).trim()}](${href})`,
  );
  text = text.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => `**${inner}**`);
  text = text.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => `*${inner}*`);
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => `\`${inner}\``);

  text = text.replace(BLOCK_RE, "\n\n");
  text = text.replace(TAG_RE, "");
  text = unescapeHtml(text);
  return normalizeText(text);
}

/**
 * `html_title_suggestion`: og:title, then `<title>` minus its site-name suffix,
 * then the first `<h1>`; null when nothing usable is found.
 */
export function htmlTitleSuggestion(html: string): string | null {
  const text = pyStr(html);
  const tag = OG_TITLE_RE.exec(text);
  if (tag) {
    const content = CONTENT_ATTR_RE.exec(tag[0]);
    if (content) {
      const value = unescapeHtml(content[1]).trim();
      if (value) return value;
    }
  }
  const title = TITLE_TAG_RE.exec(text);
  if (title) {
    const value = splitTitleSuffix(unescapeHtml(stripTags(title[1])).trim())[0].trim();
    if (value) return value;
  }
  const h1 = H1_RE.exec(text);
  if (h1) {
    let value = unescapeHtml(stripTags(h1[1])).replace(/\s+/g, " ").trim();
    value = value.replace(/^#+\s*/, "");
    if (value) return value;
  }
  return null;
}

/** `re.split(r"\s+[-–—|]\s+", value, maxsplit=1)[0]` — the site-name suffix cut. */
function splitTitleSuffix(value: string): string[] {
  const match = TITLE_SUFFIX_RE.exec(value);
  if (!match) return [value];
  return [value.slice(0, match.index), value.slice(match.index + match[0].length)];
}

// ---- body extraction (scripts/lib/crawl.py) ---------------------------------
/** Two or more script-rendering markers mean the HTML carries no chapter text. */
export function looksJsRendered(html: string): boolean {
  const text = pyStr(html);
  return JS_ONLY_MARKERS.filter((marker) => text.includes(marker)).length >= 2;
}

/**
 * The Python converter walks the whole document, so `<title>` arrives as prose.
 * `src/ui/lib/clean.js`'s browser counterpart parses from `body` and never sees
 * it; dropping the leading duplicate keeps the two import paths identical.
 */
export function dropLeakedTitleLine(markdown: string, html: string): string {
  const match = TITLE_TAG_RE.exec(pyStr(html));
  if (!match) return markdown;
  // No entity decoding here, exactly like the Python side: a title that reads
  // `Chapter &mdash; 1` in HTML does not match the converted `Chapter — 1` line.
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

export interface ChapterBodyResult {
  text: string;
  dropped: number;
}

/** Page HTML → `{text, dropped}`: markdown-lite, minus the leaked title, cleaned. */
export function chapterBody(html: string, opts: { clean?: boolean } = {}): ChapterBodyResult {
  const clean = opts.clean !== false;
  const source = pyStr(html);
  let text: string;
  if (/<(p|div|br|h[1-6]|article|section)\b/i.test(source)) {
    text = dropLeakedTitleLine(htmlToMarkdown(source), source);
  } else {
    text = source;
  }
  const result = cleanText(text, { dropJunk: clean });
  return { text: pyStr(result.text).trim(), dropped: (result.dropped ?? []).length };
}
