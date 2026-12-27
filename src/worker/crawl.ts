/**
 * Chapter discovery for the Worker — a port of the discovery half of
 * `scripts/lib/crawl.py` (`_discover_generic`, `adapter_name_for`, and the
 * anchor helpers they use).
 *
 * Python stays the source of truth: `tests/fixtures/crawl-cases.json` pins both
 * ports against the same inputs and expected `Discovery` shapes
 * (`tests/python/test_crawl_parity.py` runs the Python side,
 * `tests/worker/crawl.test.js` the TypeScript side).
 *
 * Two rules the port keeps intact, both learned the hard way by the CLI:
 *  - **A page's visible link list is not the truth.** The announced total is
 *    returned as `expectedChapters` next to `targets`, and a page that offers an
 *    expand/load-more control keeps its truncation warning. Discovery never
 *    silently treats a capped list as complete.
 *  - **Never queue what the source says is not owned.** Locked, paid or
 *    non-`published` rows go to `blocked` with a reason and never appear in
 *    `targets`.
 *
 * The generic adapter reads two more things off the page before it numbers the
 * list (see `discoverGeneric`): the order the anchors count themselves in, and
 * the total the page prints for itself.
 *
 * Transport is injected (the `CrawlFetcher` interface, same convention as
 * `fetchproxy.ts` and the CLI's `opener`), so discovery itself never touches
 * the network: the Worker's cron wiring and the CLI's `Fetcher` both satisfy it.
 *
 * Naming note: interfaces and `extras` keys are camelCase (the Worker's style)
 * where the Python dataclasses are snake_case; the fixture test maps them.
 */

import { findHeading } from "../ui/lib/split.js";
import { htmlTitleSuggestion } from "./htmltext";

export const DEFAULT_MAX_TAGS = 10;

// ---- result shapes (lib/crawl.py dataclasses) --------------------------------
export interface ChapterTarget {
  url: string;
  title: string | null;
  number: number | null;
  free: boolean;
  blockedReason: string;
  wordCount: number | null;
}

export interface Discovery {
  source: string;
  workUrl: string;
  title: string | null;
  /** The credited author when the source states one (`null` for the generic list). */
  author: string | null;
  /** The work's own blurb — never a site-wide description, which is SEO boilerplate. */
  summary: string | null;
  status: string | null;
  tags: string[];
  expectedChapters: number | null;
  targets: ChapterTarget[];
  blocked: ChapterTarget[];
  warnings: string[];
  extras: Record<string, unknown>;
}

/**
 * The injected transport. `url` is the final URL after redirects, exactly like
 * `Fetched.url` on the Python side; `headers` is optional.
 */
export interface CrawlFetchResult {
  url: string;
  text: string;
}

export interface CrawlFetcher {
  get(url: string, headers?: Record<string, string>): Promise<CrawlFetchResult>;
}

export type CrawlErrorKind =
  | "crawl_failed"
  | "unknown_adapter"
  | "missing_books_link"
  | "missing_book_id"
  | "index_not_json"
  | "index_empty"
  | "too_few_links"
  | "bad_link_pattern";

/** A discovery failure: a stable `kind`, a message, and an actionable hint. */
export class CrawlError extends Error {
  readonly kind: CrawlErrorKind;
  readonly hint: string | undefined;

  constructor(message: string, opts: { kind?: CrawlErrorKind; hint?: string } = {}) {
    super(message);
    this.name = "CrawlError";
    this.kind = opts.kind ?? "crawl_failed";
    this.hint = opts.hint;
  }
}

export interface DiscoverOptions {
  /** `"generic"` or omitted; host adapters may be added to the table later. */
  adapter?: string | null;
  linkPattern?: string | null;
  maxTags?: number;
}

// ---- urllib-compatible helpers ----------------------------------------------
/** `re.escape` for the keys we interpolate into payload patterns. */
function reEscape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface SplitResult {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
}

interface ParseResult extends SplitResult {
  params: string;
}

const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;
/** `urlsplit` lstrips C0 controls + space and drops tab/CR/LF everywhere. */
function cleanUrl(raw: unknown): string {
  return (raw === null || raw === undefined ? "" : String(raw)).replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
}

/** First of `/?#` at or after `start` (`_splitnetloc`). */
function splitNetlocEnd(url: string, start: number): number {
  let delim = url.length;
  for (const c of "/?#") {
    const at = url.indexOf(c, start);
    if (at >= 0 && at < delim) delim = at;
  }
  return delim;
}

function urlSplit(raw: string, defaultScheme = ""): SplitResult {
  let url = cleanUrl(raw);
  let scheme = cleanUrl(defaultScheme).trim().toLowerCase();
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z]/.test(url) && SCHEME_CHARS.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  let netloc = "";
  if (url.slice(0, 2) === "//") {
    const end = splitNetlocEnd(url, 2);
    netloc = url.slice(2, end);
    url = url.slice(end);
  }
  let fragment = "";
  const hash = url.indexOf("#");
  if (hash >= 0) {
    fragment = url.slice(hash + 1);
    url = url.slice(0, hash);
  }
  let query = "";
  const question = url.indexOf("?");
  if (question >= 0) {
    query = url.slice(question + 1);
    url = url.slice(0, question);
  }
  return { scheme, netloc, path: url, query, fragment };
}

/** `urllib.parse.urlparse` — `urlsplit` plus the `;params` cut http keeps. */
function urlParse(raw: string, defaultScheme = ""): ParseResult {
  const split = urlSplit(raw, defaultScheme);
  if (USES_PARAMS.has(split.scheme) && split.path.includes(";")) {
    const at = split.path.includes("/") ? split.path.indexOf(";", split.path.lastIndexOf("/")) : split.path.indexOf(";");
    if (at >= 0) return { ...split, path: split.path.slice(0, at), params: split.path.slice(at + 1) };
  }
  return { ...split, params: "" };
}

const USES_RELATIVE = new Set(["", "ftp", "hdl", "http", "gopher", "nntp", "imap", "wais", "file", "https", "shttp", "rtsp", "rtspu", "sip", "sips", "mms", "sftp", "tel"]);
const USES_NETLOC = new Set(["", "ftp", "hdl", "http", "gopher", "nntp", "telnet", "imap", "wais", "https", "shttp", "snews", "prospero", "rtsp", "rtspu", "sip", "sips", "mms", "sftp", "tel"]);
const USES_PARAMS = new Set(["", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtspu", "sip", "sips", "mms", "sftp", "tel"]);

function urlUnsplit(scheme: string, netloc: string, path: string, query: string, fragment: string): string {
  let url = path;
  if (netloc || (scheme && USES_NETLOC.has(scheme) && url.slice(0, 2) !== "//")) {
    if (url && url.slice(0, 1) !== "/") url = "/" + url;
    url = "//" + netloc + url;
  }
  if (scheme) url = scheme + ":" + url;
  if (query) url = url + "?" + query;
  if (fragment) url = url + "#" + fragment;
  return url;
}

function urlUnparse(parts: ParseResult): string {
  const path = parts.params ? `${parts.path};${parts.params}` : parts.path;
  return urlUnsplit(parts.scheme, parts.netloc, path, parts.query, parts.fragment);
}

/** `urllib.parse.urljoin` — including its `;params` and dot-segment rules. */
function urlJoin(base: string, ref: string): string {
  if (!base) return ref;
  if (!ref) return base;
  const b = urlParse(base, "");
  const r = urlParse(ref, b.scheme);
  if (r.scheme !== b.scheme || !USES_RELATIVE.has(r.scheme)) return ref;
  let netloc = r.netloc;
  if (USES_NETLOC.has(r.scheme)) {
    if (netloc) return urlUnparse({ ...r, netloc });
    netloc = b.netloc;
  }
  let path = r.path;
  let params = r.params;
  let query = r.query;
  if (!path && !params) {
    path = b.path;
    params = b.params;
    if (!query) query = b.query;
    return urlUnsplit(r.scheme, netloc, params ? `${path};${params}` : path, query, r.fragment);
  }
  const baseParts = b.path.split("/");
  if (baseParts[baseParts.length - 1] !== "") baseParts.pop();
  let segments: string[];
  if (path.slice(0, 1) === "/") {
    segments = path.split("/");
  } else {
    segments = [...baseParts, ...path.split("/")];
    // `segments[1:-1] = filter(None, segments[1:-1])` — drop inner empties only.
    if (segments.length >= 2) {
      const middle = segments.slice(1, -1).filter((part) => part !== "");
      segments = [segments[0], ...middle, segments[segments.length - 1]];
    }
  }
  const resolved: string[] = [];
  for (const seg of segments) {
    if (seg === "..") resolved.pop();
    else if (seg !== ".") resolved.push(seg);
  }
  const last = segments[segments.length - 1];
  if (last === "." || last === "..") resolved.push("");
  const joined = resolved.join("/") || "/";
  return urlUnsplit(r.scheme, netloc, params ? `${joined};${params}` : joined, query, r.fragment);
}

function hostOf(url: string): string {
  return urlSplit(url).netloc.toLowerCase();
}

// ---- Next.js flight payload -------------------------------------------------
/**
 * Flatten `self.__next_f.push([1,"…"])` flight chunks into one string.
 *
 * The values we need (internal ids, chapter counts) live in that payload, and at
 * low `n` they are JSON-inside-a-JS-string-literal, so the quotes arrive
 * escaped. Decoding each literal makes every key searchable as plain text.
 */
export function pageText(html: string): string {
  const source = html === null || html === undefined ? "" : String(html);
  const chunks = [...source.matchAll(/self\.__next_f\.push\(\s*\[\s*1\s*,\s*"([\s\S]*?)"\s*\]\s*\)/g)].map(
    (match) => match[1],
  );
  if (!chunks.length) return source;
  return chunks.map((chunk) => decodeJsonLiteral(chunk)).join("");
}

function decodeJsonLiteral(chunk: string): string {
  try {
    const parsed = JSON.parse(`"${chunk}"`);
    return typeof parsed === "string" ? parsed : chunk;
  } catch {
    return chunk;
  }
}

const WHITESPACE_RUN = /\s+/g;

// ---- anchors ----------------------------------------------------------------
/** Markers that a chapter list on the page is deliberately incomplete. */
export const TRUNCATION_MARKERS = [
  "展开全部", "显示全部", "查看全部", "更多章节", "全部章节", "展开目录",
  "load more", "show all", "view all", "expand all", "more chapters",
];

/**
 * Anchors that name a chapter list entry without being one (`_ANCHOR_JUNK`).
 *
 * Python's `\d` matches every Unicode decimal digit, so a TOC row written with
 * full-width digits ("第１２页") is junk there too — `\p{Nd}` keeps that parity.
 */
const ANCHOR_JUNK_HEAD = new RegExp(
  "^(?:开始阅读|立即阅读|最新章节|第\\p{Nd}+页|上一页|下一页|下一章|上一章|目录|首页|" +
    "start reading|read now|table of contents|page \\p{Nd}+|prev|next)",
  "iu",
);

/** Python's `\w` for str patterns: letters, numbers and `_` (not combining marks). */
const PY_WORD = /[\p{L}\p{N}_]/u;

/** `_ANCHOR_JUNK.match(value)` — including the trailing `\b` under Unicode. */
function isAnchorJunk(value: string): boolean {
  const match = ANCHOR_JUNK_HEAD.exec(value);
  if (!match) return false;
  // Python's `\b` compares code points, so take the next full one, not a surrogate.
  const rest = Array.from(value.slice(match[0].length));
  return rest.length === 0 || !PY_WORD.test(rest[0]);
}

/** Trailing site chrome glued onto a TOC anchor: "第一章获得系统1,550字·2026.09.21 18:38". */
const ANCHOR_TAIL = new RegExp(
  "[\\s·\\-|]*(?:[\\p{Nd},]{1,9}\\s*(?:字|萬字|万字|words?)\\s*[·|]?\\s*)?" +
    "(?:\\p{Nd}{4}[./-]\\p{Nd}{1,2}[./-]\\p{Nd}{1,2})?(?:\\s*\\p{Nd}{1,2}:\\p{Nd}{2}(?::\\p{Nd}{2})?)?\\s*$",
  "gu",
);

const ANCHOR_STRIP = " \t\r\n-—–·|、,，:：";
const ANCHOR_STRIP_TAIL = " \t-—–·|、,，:：";

/** `str.strip(chars)` — strip every listed character from both ends. */
function stripChars(text: string, chars: string): string {
  const set = new Set(chars);
  let start = 0;
  let end = text.length;
  while (start < end && set.has(text[start])) start += 1;
  while (end > start && set.has(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** Anchor text as a chapter title: one line, chrome tail removed. */
export function tidyAnchor(text: string): string | null {
  let value = String(text ?? "").replace(/<[^>]+>/g, "");
  value = value.split("&nbsp;").join(" ");
  value = stripChars(value.replace(WHITESPACE_RUN, " "), ANCHOR_STRIP);
  if (!value || isAnchorJunk(value)) return null;
  const stripped = stripChars(value.replace(ANCHOR_TAIL, ""), ANCHOR_STRIP_TAIL);
  return stripped || value;
}

// ---- the number an anchor states about itself --------------------------------
/**
 * `splitter._parse_numeral`, the reader `splitter._split_trailing_number` uses.
 *
 * `src/ui/lib/split.js` carries the same port but keeps it module-private, so the
 * Worker has its own copy: NFKC brings ASCII, full-width (１２) and circled (⑫, ⑴)
 * numerals down to ASCII digits, then Roman (XII) and Chinese (十二, 三百) are read
 * directly. A token that is not a numeral at all ("点", "3.5") answers `null`,
 * which is what keeps a title from claiming a chapter number it does not state.
 * Known gap, shared with `split.js`: Python's `str.isdigit` also reads
 * Arabic-Indic and Devanagari digits, which NFKC leaves alone, so those two
 * scripts answer `null` here.
 */
const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const ROMAN_NUMERALS: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

/** `splitter._OPEN + _CLOSE` — brackets NFKC introduces (⑴ becomes "(1)"). */
const NUMERAL_BRACKETS = "([［【〔〈《「『{｛（)]］】〕〉》」』}｝）";

function parseNumeral(token: string): number | null {
  let text = String(token ?? "").normalize("NFKC").trim();
  text = stripChars(text, NUMERAL_BRACKETS).trim();
  if (!text) return null;
  if (/^[0-9]+$/.test(text)) {
    const value = Number.parseInt(text, 10);
    return value > 0 ? value : null;
  }
  const upper = text.toUpperCase();
  if (/^[IVXLCDM]+$/.test(upper)) {
    let total = 0;
    let previous = 0;
    for (let index = upper.length - 1; index >= 0; index -= 1) {
      const value = ROMAN_NUMERALS[upper[index]] ?? 0;
      total += value < previous ? -value : value;
      previous = Math.max(previous, value);
    }
    return total || null;
  }
  let total = 0;
  let current = 0;
  for (const char of text) {
    if (char in CN_DIGITS) {
      current = CN_DIGITS[char];
    } else if (char === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (char === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else {
      return null;
    }
  }
  return total + current || null;
}

/**
 * `_ANCHOR_NUMBER` — an anchor that states its own position: "第12章",
 * "Chapter 12", "12. 起风了".
 *
 * Python's `\d`/`\D` are Unicode-aware, so the digit classes here are `\p{Nd}`.
 */
const ANCHOR_NUMBER = new RegExp(
  "^\\s*(?:#{1,6}\\s*)?(?:" +
    "第\\s*([^\\s第]{1,8})\\s*[章节話话回]" +
    "|(?:chapter|chap|ch)\\.?\\s+(\\p{Nd}{1,4})" +
    "|(\\p{Nd}{1,4})[.、．)）\\s]\\s*(?=\\P{Nd})" +
  ")",
  "iu",
);

/**
 * The chapter number an anchor title states, or `null` when it states none.
 *
 * Used only to read the *order* a list was published in; the staged numbering
 * stays positional, because a site's own numbers restart per volume and skip.
 */
function anchorNumber(title: string): number | null {
  const match = ANCHOR_NUMBER.exec(String(title ?? ""));
  if (!match) return null;
  const token = [match[1], match[2], match[3]].find((group) => Boolean(group));
  return token ? parseNumeral(token) : null;
}

/**
 * `_ANNOUNCED_TOTAL` — the chapter count a page prints about itself, in the
 * shapes this shelf's hosts have met. First pattern that matches wins.
 */
const ANNOUNCED_TOTAL: RegExp[] = [
  /共\s*(\p{Nd}+)\s*[章节]/u,
  /(\p{Nd}+)\s*chapters/iu,
  /最新章节[：:]?\s*第(\p{Nd}+)章/u,
];

/**
 * A page's own claim about how many chapters it has, when it makes one.
 *
 * Read out of `pageText` so a count that only exists in the Next.js flight
 * payload still counts as printed on the page. Pagination is never followed:
 * the number is the completeness check, not a queue to chase.
 */
function announcedTotal(html: string): number | null {
  const text = pageText(html);
  for (const pattern of ANNOUNCED_TOTAL) {
    const match = pattern.exec(text);
    if (match) {
      const value = Number.parseInt(String(match[1]).normalize("NFKC"), 10);
      return Number.isFinite(value) ? value : null;
    }
  }
  return null;
}

function sameHost(base: string, candidate: string): boolean {
  const a = urlSplit(base);
  const b = urlSplit(candidate);
  if (!b.netloc) return true;
  return a.netloc.toLowerCase() === b.netloc.toLowerCase();
}

/**
 * Keep first-seen order; prefer a heading-looking title when a URL repeats.
 *
 * A book page links chapter 1 twice (`开始阅读` plus the real TOC row), so a
 * plain URL dedupe would title chapter 1 "开始阅读".
 */
function dedupeTargets(targets: ChapterTarget[]): ChapterTarget[] {
  const byUrl = new Map<string, ChapterTarget>();
  const order: string[] = [];
  for (const target of targets) {
    const key = target.url.split("#")[0];
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, target);
      order.push(key);
      continue;
    }
    const newIsHeading = target.title ? Boolean(findHeading(target.title)) : false;
    const oldIsHeading = existing.title ? Boolean(findHeading(existing.title)) : false;
    if (newIsHeading && !oldIsHeading) byUrl.set(key, target);
  }
  const kept: ChapterTarget[] = [];
  for (const key of order) {
    const target = byUrl.get(key);
    if (target) kept.push(target);
  }
  return kept;
}

function makeTarget(partial: Partial<ChapterTarget> & { url: string }): ChapterTarget {
  return {
    title: null,
    number: null,
    free: true,
    blockedReason: "",
    wordCount: null,
    ...partial,
  };
}

// ---- adapters ----------------------------------------------------------------
const ADAPTERS: Record<string, (fetcher: CrawlFetcher, url: string, maxTags: number) => Promise<Discovery>> = {};

/** Host suffix match, the same table the CLI uses. */
export function adapterNameFor(url: string): string | null {
  const host = hostOf(url);
  for (const suffix of Object.keys(ADAPTERS)) {
    if (host === suffix || host.endsWith("." + suffix)) return suffix;
  }
  return null;
}

/**
 * The `works.source_adapter` value for a URL: the token a `Discovery` reports as
 * its `source` (`"generic"`), which is what the CLI's `.source.json` sidecar
 * writes and what `migrations/0004` documents. A host-matched adapter would map
 * its host key to its source token here; with no host adapters every URL is
 * generic.
 */
export function sourceAdapterFor(url: string): string {
  const key = adapterNameFor(url);
  return key ?? "generic";
}

// ---- adapter: generic link list --------------------------------------------
/** `_common_prefix` over URL paths (the shared folder, without leading slash). */
function commonPrefix(paths: string[]): string {
  if (!paths.length) return "";
  const split = paths.map((path) => path.split("/").slice(0, -1));
  const shortest = Math.min(...split.map((parts) => parts.length));
  const common: string[] = [];
  for (let depth = 0; depth < shortest; depth += 1) {
    const segment = split[0][depth];
    if (split.some((parts) => parts[depth] !== segment)) break;
    common.push(segment);
  }
  return common.join("/");
}

/**
 * Same-host anchors in document order — the no-adapter fallback.
 *
 * Deliberately conservative: it needs a real list (>= 2 links sharing a path
 * prefix) and it warns when the page advertises more rows than it rendered,
 * which is exactly how a capped TOC smuggles a partial import past a crawler.
 * Two reads of the page make the list trustworthy: anchors that number
 * themselves reveal a newest-first TOC, and the count the page prints for
 * itself becomes the completeness target.
 */
async function discoverGeneric(fetcher: CrawlFetcher, url: string, linkPattern?: string | null): Promise<Discovery> {
  const entry = await fetcher.get(url);
  const html = entry.text;
  let rx: RegExp | null = null;
  if (linkPattern) {
    try {
      rx = new RegExp(linkPattern);
    } catch (error) {
      throw new CrawlError(`Invalid --link-pattern regex: ${error instanceof Error ? error.message : String(error)}`, {
        kind: "bad_link_pattern",
      });
    }
  }

  const candidates: ChapterTarget[] = [];
  for (const anchor of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const raw = String(anchor[1]).trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:") || raw.startsWith("tel:")) continue;
    const absolute = urlJoin(entry.url, raw);
    if (!sameHost(entry.url, absolute)) continue;
    const title = tidyAnchor(anchor[2]);
    if (title === null) continue;
    const path = urlSplit(absolute).path;
    if (rx && !rx.test(path) && !rx.test(title)) continue;
    candidates.push(makeTarget({ url: absolute, title }));
  }

  let grouped = candidates;
  if (!rx) {
    const byDir = new Map<string, ChapterTarget[]>();
    for (const target of candidates) {
      const path = urlSplit(target.url).path;
      const at = path.lastIndexOf("/");
      // `path.rsplit("/", 1)[0]`: no slash at all keeps the whole path.
      const folder = at === -1 ? path : path.slice(0, at);
      const list = byDir.get(folder);
      if (list) list.push(target);
      else byDir.set(folder, [target]);
    }
    if (byDir.size) {
      let best: string | null = null;
      for (const [folder, list] of byDir) {
        if (best === null || list.length > (byDir.get(best) ?? []).length) best = folder;
      }
      if (best !== null && (byDir.get(best) ?? []).length >= 2) grouped = byDir.get(best) ?? [];
    }
  }

  if (grouped.length < 2) {
    throw new CrawlError(`Only ${grouped.length} chapter link(s) found on ${entry.url}.`, {
      kind: "too_few_links",
      hint:
        "Pass --link-pattern (a regex matched against the href or title) to name the " +
        "chapter URLs, or give the book/TOC page instead of a chapter page.",
    });
  }

  const warnings: string[] = [];
  const numbers: number[] = [];
  for (const target of grouped) {
    const number = anchorNumber(target.title ?? "");
    if (number !== null) numbers.push(number);
  }
  if (numbers.length >= 3) {
    // A page headed 最新章节 lists its rows back to front. Only a run that is
    // overwhelmingly counting down is that: a list which merely mixes orders
    // keeps the order the site published it in.
    let descending = 0;
    for (let index = 0; index + 1 < numbers.length; index += 1) {
      if (numbers[index + 1]! < numbers[index]!) descending += 1;
    }
    if (descending * 5 >= (numbers.length - 1) * 4) {
      grouped = [...grouped].reverse();
      warnings.push("chapter list looks newest-first; reversed it into reading order");
    }
  }

  grouped.forEach((target, index) => {
    if (target.number === null) target.number = index + 1;
  });

  const lowered = html.toLowerCase();
  if (TRUNCATION_MARKERS.some((marker) => lowered.includes(marker))) {
    warnings.push(
      "this page advertises an expand/load-more control, so the link list may be truncated; " +
        "compare the count below with the site's own chapter count",
    );
  }
  const prefix = commonPrefix(grouped.map((target) => urlSplit(target.url).path));
  if (prefix) warnings.push(`grouped on the path prefix /${prefix}/`);

  return {
    source: "generic",
    workUrl: entry.url,
    title: htmlTitleSuggestion(html),
    // An anchor list states neither, so nothing is guessed; the work page is
    // where a generic import fills them in.
    author: null,
    summary: null,
    status: null,
    tags: [],
    expectedChapters: announcedTotal(html),
    targets: dedupeTargets(grouped),
    blocked: [],
    warnings,
    extras: { pathPrefix: prefix },
  };
}

/**
 * Discover the work behind one URL: per-host adapter when the host is known,
 * the generic anchor list otherwise (and whenever `adapter: "generic"` is asked
 * for), mirroring `lib.crawl.discover`.
 */
export async function discover(fetcher: CrawlFetcher, url: string, opts: DiscoverOptions = {}): Promise<Discovery> {
  const adapter = opts.adapter ?? null;
  const maxTags = opts.maxTags ?? DEFAULT_MAX_TAGS;
  if (adapter && adapter !== "generic") {
    const host = ADAPTERS[adapter];
    if (!host) {
      throw new CrawlError(`Unknown --adapter '${adapter}'`, {
        kind: "unknown_adapter",
        hint: "Adapters: " + [...Object.keys(ADAPTERS), "generic"].sort().join(", "),
      });
    }
    return host(fetcher, url, maxTags);
  }
  const name = adapterNameFor(url);
  if (name && !adapter) return ADAPTERS[name](fetcher, url, maxTags);
  return discoverGeneric(fetcher, url, opts.linkPattern ?? null);
}
