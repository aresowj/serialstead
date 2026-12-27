/**
 * Importing a work straight from its table-of-contents page.
 *
 * The follow cron already knows how to discover a chapter list and extract a
 * chapter body (`crawl.ts`, `htmltext.ts`); this module exposes the same two
 * halves to the browser wizard without the cron's "append what is new" part.
 * The split is deliberate:
 *
 *  - `discoverToc` fetches the TOC once and returns the chapter links, the
 *    work metadata the page states, and a completeness verdict. A list the
 *    source itself says is short (announced count, or a load-more control with
 *    no count) is refused rather than silently importing a prefix.
 *  - `fetchTocChapters` fetches one batch of chapter pages. The browser calls
 *    it repeatedly so a 200-chapter book fits inside the request budget; every
 *    batch is all-or-nothing, and a chapter whose body is far under the length
 *    the index declares is a paywall/truncation failure, exactly like follow.
 *
 * Unlike `follow.ts`'s cron path, these are browser-triggered and therefore
 * subject to the same guards as `POST /api/import/url`: https only, no IP
 * literals, localhost or metadata hosts, and every redirect is re-checked.
 */

import { CrawlError, discover, type CrawlErrorKind, type CrawlFetcher, type Discovery } from "./crawl";
import { countWords } from "./db";
import { fetchPage, validateFetchUrl } from "./fetchproxy";
import { chapterBody, looksJsRendered } from "./htmltext";

/** Chapters per fetch request. Ten page fetches, paced, stay inside a browser's patience. */
export const MAX_TOC_BATCH = 10;
/** Between-page pacing: one polite crawl, not a burst at the source. */
export const TOC_FETCH_DELAY_MS = 400;
/** Same floor as `follow.ts`: a page shell is not a chapter. */
export const MIN_TOC_CHAPTER_CHARS = 40;
/** The wizard's own cap; discovery can report more, the import stops here. */
export const MAX_TOC_CHAPTERS = 200;
/** `crawl.ts`'s generic adapter says this verbatim when the page has a load-more control. */
const TRUNCATION_WARNING = "may be truncated";

export interface TocChapterTarget {
  url: string;
  title: string | null;
  number: number | null;
  /** The source's own length statement, used to refuse a truncated body. */
  wordCount: number | null;
}

export type TocDiscovery =
  | {
      ok: true;
      /** The URL to save as `works.source_url` (after redirects). */
      sourceUrl: string;
      /** The adapter token (`generic`) for `works.source_adapter`. */
      sourceAdapter: string;
      title: string | null;
      author: string | null;
      summary: string | null;
      status: string | null;
      tags: string[];
      expectedChapters: number | null;
      chapters: TocChapterTarget[];
      /** Locked/paid rows that were found but cannot be read anonymously. */
      blocked: number;
      warnings: string[];
      batchSize: number;
      maxChapters: number;
    }
  | { ok: false; status: number; code: string; message: string };

export type TocChapterFetch =
  | { ok: true; chapters: { url: string; body: string }[] }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      failed?: { url: string; reason: string }[];
    };

/** Reject a non-https / internal URL through the import proxy's own rules. */
function checked(url: string): string {
  const validated = validateFetchUrl(url);
  if (!(validated instanceof URL)) {
    const failure = validated as { message: string };
    throw new CrawlError(failure.message, {
      hint: "Only https:// pages on a public host can be imported from a URL.",
    });
  }
  return validated.toString();
}

const CRAWL_KINDS: ReadonlySet<string> = new Set([
  "crawl_failed",
  "bad_url",
  "blocked_host",
  "too_large",
  "bad_content_type",
]);

/**
 * The crawler transport, backed by the import proxy's own fetch so the host
 * guard, redirect re-checks, timeout, byte cap, content-type allowlist and
 * charset decoding are the *same* code `POST /api/import/url` uses — a crawl
 * cannot reach a host the single-page importer refuses.
 *
 * Pages are paced (`TOC_FETCH_DELAY_MS`), so a batch reads like a polite
 * crawler rather than ten simultaneous hits. The route already charged the
 * crawl budget (`tocRateLimited`), so each page here is not counted against
 * the single-page allowance again.
 */
function guardedFetcher(injected?: CrawlFetcher): CrawlFetcher {
  if (injected) return injected;
  let lastRequestAt = 0;
  return {
    async get(url) {
      if (lastRequestAt) {
        const wait = TOC_FETCH_DELAY_MS - (Date.now() - lastRequestAt);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      }
      lastRequestAt = Date.now();
      const page = await fetchPage(url, null, { rateLimit: false });
      if (!page.ok) {
        const kind = CRAWL_KINDS.has(page.code) ? (page.code as CrawlErrorKind) : "crawl_failed";
        throw new CrawlError(`Fetch failed (${page.status}) for ${url}: ${page.message}`, { kind });
      }
      return { url: page.finalUrl, text: page.text };
    },
  };
}

function crawlFailure(error: unknown): { ok: false; status: number; code: string; message: string } {
  if (error instanceof CrawlError) {
    return { ok: false, status: 502, code: error.kind, message: error.hint ? `${error.message} — ${error.hint}` : error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, status: 502, code: "crawl_failed", message };
}

/** The list is trustworthy only when the source has not said it is partial. */
function partialReason(discovery: Discovery): string | null {
  const expected = discovery.expectedChapters;
  const found = discovery.targets.length + discovery.blocked.length;
  if (expected !== null && found < expected) {
    return `source announced ${expected} chapters, discovery found ${found}`;
  }
  if (expected === null && discovery.warnings.some((warning) => warning.includes(TRUNCATION_WARNING))) {
    return "the page offers a load-more control and announces no chapter count, so the list may be truncated";
  }
  return null;
}

/**
 * Fetch one TOC page and describe the work. `linkPattern` is the same regex
 * `--link-pattern` takes on the CLI: it selects chapter anchors when the
 * generic adapter cannot infer the list itself.
 */
export async function discoverToc(
  url: string,
  options: { linkPattern?: string | null; fetcher?: CrawlFetcher } = {},
): Promise<TocDiscovery> {
  let entry: string;
  try {
    entry = checked(url);
  } catch (error) {
    return { ok: false, status: 400, code: "bad_url", message: error instanceof Error ? error.message : "Invalid URL" };
  }

  let discovery: Discovery;
  try {
    discovery = await discover(guardedFetcher(options.fetcher), entry, {
      linkPattern: options.linkPattern ?? null,
    });
  } catch (error) {
    return crawlFailure(error);
  }

  const partial = partialReason(discovery);
  if (partial) return { ok: false, status: 409, code: "incomplete_toc", message: partial };

  return {
    ok: true,
    sourceUrl: discovery.workUrl || entry,
    sourceAdapter: discovery.source,
    title: discovery.title,
    author: discovery.author,
    summary: discovery.summary,
    status: discovery.status,
    tags: discovery.tags,
    expectedChapters: discovery.expectedChapters,
    chapters: discovery.targets.map((target) => ({
      url: target.url,
      title: target.title,
      number: target.number,
      wordCount: target.wordCount,
    })),
    blocked: discovery.blocked.length,
    warnings: discovery.warnings,
    batchSize: MAX_TOC_BATCH,
    maxChapters: MAX_TOC_CHAPTERS,
  };
}

/**
 * Fetch and clean one batch of chapter pages, in the order asked for.
 *
 * All-or-nothing per batch: a batch that lost a page is rejected with the
 * first reason, so the wizard never quietly imports a book with holes. The
 * caller retries the same batch, not a smaller one.
 */
export async function fetchTocChapters(
  requests: { url: string; wordCount?: number | null }[],
  options: { fetcher?: CrawlFetcher } = {},
): Promise<TocChapterFetch> {
  if (!Array.isArray(requests) || !requests.length) {
    return { ok: false, status: 400, code: "bad_body", message: "chapters must be a non-empty array" };
  }
  if (requests.length > MAX_TOC_BATCH) {
    return { ok: false, status: 400, code: "bad_body", message: `fetch at most ${MAX_TOC_BATCH} chapters at a time` };
  }

  const fetcher = guardedFetcher(options.fetcher);
  const chapters: { url: string; body: string }[] = [];
  const failed: { url: string; reason: string }[] = [];

  for (const request of requests) {
    const raw = typeof request?.url === "string" ? request.url : "";
    let url: string;
    try {
      url = checked(raw);
    } catch (error) {
      failed.push({ url: raw, reason: error instanceof Error ? error.message : "Invalid chapter URL" });
      continue;
    }

    let page;
    try {
      page = await fetcher.get(url);
    } catch (error) {
      failed.push({ url, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (looksJsRendered(page.text)) {
      failed.push({ url, reason: "the page paints its text from a script; paste the chapter instead" });
      continue;
    }
    const body = chapterBody(page.text);
    if (body.text.length < MIN_TOC_CHAPTER_CHARS) {
      failed.push({ url, reason: `no chapter text found on the page (${body.text.length} characters)` });
      continue;
    }
    const declared =
      typeof request.wordCount === "number" && Number.isInteger(request.wordCount) && request.wordCount > 0
        ? request.wordCount
        : null;
    if (declared !== null && countWords(body.text) * 2 < declared) {
      failed.push({
        url,
        reason: `body has ${countWords(body.text)} words but the source declares ${declared} — likely a paywall stub or truncated page`,
      });
      continue;
    }
    chapters.push({ url, body: body.text });
  }

  if (failed.length) {
    return {
      ok: false,
      status: 502,
      code: "chapter_fetch_failed",
      message: `${failed.length} of ${requests.length} chapter(s) failed: ${failed[0]!.reason}`,
      failed,
    };
  }
  return { ok: true, chapters };
}
