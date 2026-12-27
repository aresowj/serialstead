/**
 * Following an ongoing work: revisit the source URL the crawler recorded and
 * append the chapters the library does not have yet.
 *
 * The discovery and body-extraction halves are the ports of the CLI crawler
 * (`crawl.ts`, `htmltext.ts`); this file is the part that runs unattended, so it
 * is deliberately more conservative than `library_cli.py crawl`:
 *
 *  - **Nothing is imported from a list that may be incomplete.** The CLI warns
 *    a human and marks the work `ongoing`; a cron job has nobody to read the
 *    warning, so a shortfall against the source's announced chapter count (or a
 *    load-more control with no announced count at all) refuses the whole run and
 *    leaves the reason in `works.follow_error`. Importing a 10-chapter prefix of
 *    a 261-chapter book is the failure this project has been bitten by twice.
 *  - **Locked/paid rows are never fetched.** They are not in `targets`, and the
 *    count of them is reported as `skipped`.
 *  - **A body far under the length the source declares is not a chapter.** The
 *    index's `word_count` is the source's own statement of how long a chapter is;
 *    under half of it is a paywall stub or a truncated page, so the chapter is
 *    reported as failed instead of appended (`crawl.py`'s `_fetch_all` refuses it
 *    the same way).
 *  - **One work's failure never stops the others** (`runFollow`), and every run
 *    — clean or not — stamps `works.last_follow_at`, so the next cron picks the
 *    least recently checked work first.
 *
 * Chapters are appended through `addChapter`, which owns numbering, versions,
 * FTS and word counts; the only thing this file adds to that path is the
 * chapter's `source_url`, so the next run can tell what it already has.
 *
 * Transport is injected (`CrawlFetcher`), so the cron wiring and the tests share
 * one code path and the suite never touches the network.
 */

import { CrawlError, discover, type CrawlFetchResult, type CrawlFetcher, type Discovery } from "./crawl";
import { addChapter, countWords } from "./db";

import { charsetFromHeader, decodeBody, sniffCharset } from "./fetchproxy";
import { chapterBody, looksJsRendered } from "./htmltext";
import type { Env } from "./lib";
import { nowIso } from "./lib";

/** The transport seam is part of this module's API (see `followWork`). */
export type { CrawlFetcher, CrawlFetchResult } from "./crawl";

// ---- politeness defaults, same numbers as scripts/lib/crawl.py --------------
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ACCEPT = "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5";
const ACCEPT_LANGUAGE = "zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7";

export const FETCH_TIMEOUT_MS = 20_000;
/** Minimum spacing between two requests, whatever a run is doing. */
export const MIN_DELAY_MS = 600;
export const MAX_PAGE_BYTES = 3_000_000;
export const FETCH_RETRIES = 1;
/** The CLI backs off 2 s then 5 s; one retry here can only ever use the first. */
export const RETRY_BACKOFF_MS = 2_000;

/** A body shorter than this after cleaning is a page shell, not a chapter. */
export const MIN_CHAPTER_CHARS = 40;
/** Chapters appended per work per run; the rest wait for the next cron tick. */
export const MAX_NEW_CHAPTERS_PER_RUN = 20;
/** Works revisited per cron run, oldest check first. */
export const MAX_WORKS_PER_RUN = 3;

/**
 * Adapters the Worker can follow. Anything else (a host that needs a session
 * cookie, an unknown shape) stays CLI-only, where `--cookie` and `--dry-run`
 * exist: selecting on this list is what keeps a cron run from hammering a host
 * it cannot read.
 */
export const WORKER_ADAPTERS = ["generic"];

/** 408/425/429/5xx — the CLI's `_RETRYABLE_STATUS`, widened to every 5xx. */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function httpHint(status: number, host: string): string {
  if (status === 401 || status === 403) {
    return `${host} rejected an anonymous request. The Worker has no session for it: crawl that work with \`library_cli.py crawl --cookie\` instead.`;
  }
  if (status === 404) return "Check the URL — the work may have been removed or renamed.";
  if (status === 429) return `${host} is rate-limiting this check. It runs again on the next cron tick.`;
  return "Check the address, then use \"Check for updates\" on the work page.";
}

export interface CrawlFetcherOptions {
  /** Transport seam: defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Minimum spacing between requests; the floor a polite crawl uses. */
  delayMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  retries?: number;
  retryBackoffMs?: number;
  userAgent?: string;
  /** Backoff seam: tests pass a no-op so a retry costs nothing. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `urllib`'s scheme rule, kept because the owner's own URLs may be plain http. */
function checkedScheme(raw: string): string {
  const text = String(raw ?? "").trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CrawlError(`Not a valid URL: ${text.slice(0, 200)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CrawlError("Refusing to fetch a non-HTTP URL", {
      hint: "Only http:// and https:// addresses can be crawled.",
    });
  }
  return url.toString();
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // An unread error body is irrelevant; the status code is the answer.
  }
}

/** Declared length first, then the stream: a page over the cap never lands in memory. */
async function readCapped(response: Response, maxBytes: number, url: string): Promise<Uint8Array> {
  const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new CrawlError(`Page is ${declared} bytes, over the ${maxBytes} byte page limit`, {
      hint: "Read that work with the CLI crawler, which has no page-size default.",
    });
  }
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const chunk = value as Uint8Array;
    chunks.push(chunk);
    total += chunk.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new CrawlError(`Page is larger than the ${maxBytes} byte page limit`, {
        hint: "Read that work with the CLI crawler, which has no page-size default.",
      });
    }
  }
  if (chunks.length === 1) return chunks[0] ?? new Uint8Array(0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Header charset, then a `<meta charset>` sniff, then UTF-8 — the same priority
 * order as `fetchproxy.ts` and the CLI's `_decode`. GBK/Big5 pages are exactly
 * why `response.text()` is not used here.
 */
function decodePage(bytes: Uint8Array, contentType: string): string {
  const media = String(contentType || "").split(";")[0].trim().toLowerCase();
  const htmlish = !media || media === "text/html" || media === "application/xhtml+xml";
  const charset = charsetFromHeader(contentType) ?? (htmlish ? sniffCharset(bytes) : null);
  return decodeBody(bytes, charset).text;
}

/**
 * The production fetcher: browser-like headers and the CLI's politeness limits
 * (0.6 s between requests, 20 s timeout, 3 MB page cap, one retry on a transient
 * status), because this runs unattended against the owner's own shelf.
 *
 * Unlike `POST /api/import/url` there is no SSRF host list and https is not
 * forced: this Worker is single-user, the URLs are the owner's, and the cron
 * must reach the same hosts `library_cli.py crawl` does — including plain http.
 */
export function createCrawlFetcher(options: CrawlFetcherOptions = {}): CrawlFetcher {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const delayMs = Math.max(0, options.delayMs ?? MIN_DELAY_MS);
  const maxBytes = options.maxBytes ?? MAX_PAGE_BYTES;
  const retries = Math.max(0, options.retries ?? FETCH_RETRIES);
  const backoffMs = options.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const userAgent = options.userAgent ?? USER_AGENT;
  const sleep = options.sleep ?? defaultSleep;

  // Per fetcher, not per request: one crawl's worth of pacing, across every work
  // in the run, the same way the CLI's `Fetcher` instance is reused.
  let lastRequestAt = 0;
  const throttle = async (): Promise<void> => {
    if (!delayMs || !lastRequestAt) return;
    const wait = delayMs - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
  };

  return {
    async get(url: string, headers?: Record<string, string>): Promise<CrawlFetchResult> {
      const target = checkedScheme(url);
      const requestHeaders: Record<string, string> = {
        "User-Agent": userAgent,
        Accept: ACCEPT,
        "Accept-Language": ACCEPT_LANGUAGE,
        ...(headers ?? {}),
      };
      let lastError: unknown = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (attempt > 0) await sleep(backoffMs);
        await throttle();
        lastRequestAt = Date.now();

        let response: Response;
        try {
          response = await doFetch(target, {
            headers: requestHeaders,
            redirect: "follow",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          // Timeout or connection failure: retried once, like the CLI's OSError path.
          lastError = error;
          continue;
        }

        const status = response.status;
        if (retryableStatus(status) && attempt < retries) {
          await discardBody(response);
          lastError = new CrawlError(`Fetch failed (${status}) for ${target}`);
          continue;
        }
        if (status < 200 || status >= 300) {
          await discardBody(response);
          const host = new URL(target).host;
          throw new CrawlError(`Fetch failed (${status}) for ${target}`, { hint: httpHint(status, host) });
        }

        const bytes = await readCapped(response, maxBytes, target);
        return { url: response.url || target, text: decodePage(bytes, response.headers.get("content-type") ?? "") };
      }
      const reason = lastError instanceof Error ? lastError.message : String(lastError ?? "unknown error");
      throw new CrawlError(`Could not fetch ${target}: ${reason}`, {
        hint: "The host did not answer. The next cron tick retries it; use \"Check for updates\" to retry now.",
      });
    },
  };
}

// ---- one work ---------------------------------------------------------------
/** The provenance a follow needs; `getWorkDetail`/`runFollow` supply these. */
export interface FollowWorkRow {
  slug: string;
  sourceUrl: string;
  sourceAdapter: string | null;
}

export interface FollowFailure {
  url: string;
  title: string | null;
  reason: string;
}

export interface FollowResult {
  /** Chapters appended this run. */
  added: number;
  /** Discovered chapters the source says are locked/paid, never fetched. */
  skipped: number;
  /** Per-chapter failures: a bad page never sinks the rest of the run. */
  failed: FollowFailure[];
  /** What to warn the reader about: a refusal, a discovery failure, or a summary. */
  error: string | null;
  /** New chapters past the per-run cap, left for the next run. */
  remaining: number;
}

/**
 * crawl.ts's generic adapter warns verbatim that the list may be truncated.
 * The refusal below keys on that sentence; `follow.test.js` pins both halves so
 * a wording change cannot silently re-open partial imports.
 */
const TRUNCATION_WARNING = "may be truncated";

/**
 * `works.source_adapter` holds the discovery `source` token the CLI's sidecar
 * writes (`generic`). `discover` takes the same token; host adapters would be
 * selected through their adapter key instead.
 */
function discoveryAdapter(sourceAdapter: string | null): string | null {
  return sourceAdapter === "generic" ? "generic" : null;
}

function failureMessage(error: unknown): string {
  if (error instanceof CrawlError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Stamp the check itself. Never `updated_at`: a re-check is not an edit. */
async function recordFollow(env: Env, slug: string, error: string | null): Promise<void> {
  await env.DB.prepare(`UPDATE works SET last_follow_at = ?, follow_error = ? WHERE slug = ?`)
    .bind(nowIso(), error, slug)
    .run();
}

/**
 * Re-check one work's source and append what is new.
 *
 * Never throws: every failure is reported in the result (`error` for the run,
 * `failed[]` per chapter) and stamped into `works.follow_error` /
 * `works.last_follow_at`, which is what the work page and the next cron read.
 * Metadata (title, summary, status) is never touched — a check that found
 * nothing is not a signal that the reader's own edits are wrong.
 */
export async function followWork(
  env: Env,
  work: FollowWorkRow,
  fetcher: CrawlFetcher = createCrawlFetcher(),
): Promise<FollowResult> {
  const result: FollowResult = { added: 0, skipped: 0, failed: [], error: null, remaining: 0 };

  const finish = async (error: string | null): Promise<FollowResult> => {
    result.error = error;
    await recordFollow(env, work.slug, error);
    return result;
  };

  const sourceUrl = String(work.sourceUrl ?? "").trim();
  if (!sourceUrl) return finish("no source URL to follow");

  let discovery: Discovery;
  try {
    discovery = await discover(fetcher, sourceUrl, { adapter: discoveryAdapter(work.sourceAdapter) });
  } catch (error) {
    return finish(failureMessage(error));
  }

  result.skipped = discovery.blocked.length;

  // ---- completeness guard: an incomplete list is never partially imported.
  const expected = discovery.expectedChapters;
  const found = discovery.targets.length + discovery.blocked.length;
  if (expected !== null && found < expected) {
    return finish(`source announced ${expected} chapters, discovery found ${found}`);
  }
  if (expected === null && discovery.warnings.some((warning) => warning.includes(TRUNCATION_WARNING))) {
    return finish(
      "the page offers a load-more control and announces no chapter count, so the list may be truncated",
    );
  }

  const known = await existingSourceUrls(env, work.slug);
  // Discovery order is reading order; the CLI sorts the same way before fetching,
  // so the cap always keeps the earliest unread chapters rather than an arbitrary
  // slice.
  const fresh = discovery.targets
    .filter((target) => !known.has(keyOf(target.url)))
    .sort((a, b) => {
      const byNumber = (a.number ?? 0) - (b.number ?? 0);
      return byNumber !== 0 ? byNumber : a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
    });

  result.remaining = Math.max(0, fresh.length - MAX_NEW_CHAPTERS_PER_RUN);
  const batch = fresh.slice(0, MAX_NEW_CHAPTERS_PER_RUN);
  const sourceFilename = `crawl:${discovery.source}`;

  for (const target of batch) {
    let page: CrawlFetchResult;
    try {
      page = await fetcher.get(target.url);
    } catch (error) {
      result.failed.push({ url: target.url, title: target.title, reason: failureMessage(error) });
      continue;
    }
    if (looksJsRendered(page.text)) {
      result.failed.push({
        url: target.url,
        title: target.title,
        reason: `${new URL(target.url).host} paints the chapter text from a script: the Worker cannot read it. Use the CLI crawler or paste the chapter.`,
      });
      continue;
    }
    const body = chapterBody(page.text);
    if (body.text.length < MIN_CHAPTER_CHARS) {
      result.failed.push({
        url: target.url,
        title: target.title,
        reason: `no chapter text found on the page (${body.text.length} characters)`,
      });
      continue;
    }
    // Same 50% threshold and wording as the CLI's `_fetch_all`: the index says
    // how long this chapter is, and under half of that is not a short chapter
    // but a sample — a paywall stub or a truncated page must never be filed as
    // the real text, because a cron run has nobody to go back and fetch more.
    const declared =
      typeof target.wordCount === "number" && Number.isInteger(target.wordCount) && target.wordCount > 0
        ? target.wordCount
        : null;
    if (declared !== null) {
      const words = countWords(body.text);
      if (words * 2 < declared) {
        result.failed.push({
          url: target.url,
          title: target.title,
          reason:
            `body has ${words} words but the source declares ${declared} — ` +
            "likely a paywall stub or truncated page",
        });
        continue;
      }
    }
    const added = await addChapter(
      env,
      work.slug,
      { title: target.title ?? undefined, body: body.text, sourceUrl: target.url },
      sourceFilename,
    );
    if (!added.ok) {
      result.failed.push({ url: target.url, title: target.title, reason: added.message });
      continue;
    }
    result.added += 1;
  }

  if (result.failed.length) {
    // A run that answered every chapter cleanly is clean; one with holes is not,
    // and the first reason is the one worth reading on the work page.
    const first = result.failed[0]!;
    return finish(`${result.failed.length} of ${batch.length} new chapter(s) failed: ${first.reason}`);
  }
  return finish(null);
}

/**
 * Every `chapters.source_url` of this work — the "already have it" test, and
 * the only thing that decides whether a discovered chapter is new.
 *
 * Deliberately unfiltered by `archived_at`: a chapter the library archived (an
 * `ingest --prune` after its staged file disappeared) is still a chapter this
 * URL was read for, and appending it again would resurrect what was removed.
 * The opposite edge is real too and is the accepted cost: deleting a chapter
 * *hard* (`deleteChapter`, what the work page does) removes the URL with it, so
 * the next check re-reads that chapter. A crawl that re-derives the library
 * from the source is what this feature is; a per-chapter "never again" table
 * would need a migration and is not worth inventing here.
 *
 * `keyOf` is applied to both sides: `crawl.ts`'s own dedupe keys targets by the
 * URL without its fragment and the CLI stores the target verbatim, so a
 * `#page-2` anchor must not read as a new chapter forever. Nothing else is
 * normalized — `urljoin` already resolved the stored URLs, and inventing an
 * equivalence (`…/a` for `…/a/`) would silently skip a real chapter instead.
 */
async function existingSourceUrls(env: Env, slug: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare(
    `SELECT c.source_url AS url FROM chapters c JOIN works w ON w.id = c.work_id
      WHERE w.slug = ? AND c.source_url IS NOT NULL`,
  )
    .bind(slug)
    .all<{ url: string | null }>();
  return new Set((results ?? []).map((row) => keyOf(String(row.url))));
}

function keyOf(url: string): string {
  return url.split("#")[0];
}

// ---- the cron run -----------------------------------------------------------
export interface FollowRunItem {
  slug: string;
  added: number;
  remaining: number;
  error: string | null;
}

export interface FollowRunResult {
  checked: FollowRunItem[];
  added: number;
}

/**
 * One cron tick: the ongoing, source-backed works the Worker can read, least
 * recently checked first. A work whose adapter is not in `WORKER_ADAPTERS` is
 * not selected at all — it belongs to the CLI, and a failing re-check every six
 * hours would only fill `follow_error` with noise the owner cannot act on.
 *
 * One work's failure never stops the others: `followWork` already swallows its
 * own errors, and the guard below covers the stamping itself.
 */
export async function runFollow(env: Env, fetcher: CrawlFetcher = createCrawlFetcher()): Promise<FollowRunResult> {
  const { results } = await env.DB.prepare(
    `SELECT slug, source_url, source_adapter FROM works
      WHERE archived_at IS NULL AND status = 'ongoing' AND source_url IS NOT NULL
        AND source_adapter IN (${WORKER_ADAPTERS.map(() => "?").join(", ")})
      ORDER BY (last_follow_at IS NULL) DESC, last_follow_at ASC, slug ASC
      LIMIT ${MAX_WORKS_PER_RUN}`,
  )
    .bind(...WORKER_ADAPTERS)
    .all<{ slug: string; source_url: string | null; source_adapter: string | null }>();

  const checked: FollowRunItem[] = [];
  let added = 0;
  for (const row of results ?? []) {
    const slug = String(row.slug);
    try {
      const result = await followWork(
        env,
        { slug, sourceUrl: String(row.source_url ?? ""), sourceAdapter: row.source_adapter ?? null },
        fetcher,
      );
      added += result.added;
      checked.push({ slug, added: result.added, remaining: result.remaining, error: result.error });
    } catch (error) {
      // Only a broken stamp can get here, but a second work must still be read.
      checked.push({ slug, added: 0, remaining: 0, error: failureMessage(error) });
    }
  }
  return { checked, added };
}
