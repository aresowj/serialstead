/**
 * Thin fetch proxy for the browser import wizard (`POST /api/import/url`).
 *
 * The Worker only fetches and decodes — every parsing/cleaning decision lives
 * client-side in the existing wizard, and nothing auto-commits. Guards:
 *  - `https:` only, default port; no IP literals, localhost/*.local/*.internal
 *    or metadata hosts (SSRF); redirects are followed manually (≤3) and
 *    re-validated;
 *  - 10 s timeout, 3 MB body cap (declared length first, then actual bytes);
 *  - content-type allowlist (`text/html`, `application/xhtml+xml`,
 *    `text/plain`; a missing type is allowed only for a `<`-prefixed body);
 *  - charset from the header, then a `<meta charset>` sniff of the first 4 KB,
 *    then UTF-8 — mirroring `scripts/lib/text.py` priorities, via the WHATWG
 *    labels workerd's `TextDecoder` supports (gbk, big5, shift_jis, …);
 *  - best-effort per-isolate rate limit (see `RATE_*` note below).
 */

import type { Env } from "./lib";

export type FetchForImportResult =
  | {
      ok: true;
      finalUrl: string;
      contentType: string;
      charset: string;
      text: string;
      truncated?: boolean;
      warning?: string;
    }
  | { ok: false; status: number; code: string; message: string };

const MAX_BYTES = 3_000_000;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ALLOWED_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain"]);

const bad = (status: number, code: string, message: string): FetchForImportResult => ({ ok: false, status, code, message });

// Per-isolate, best-effort: Workers have no shared state, so this smooths
// bursts within one isolate but is not a global quota. Keyed by the Access
// identity email (or "cli").
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 10;
/**
 * A TOC import legitimately fetches a whole book (`MAX_TOC_BATCH` pages per
 * request), so it gets its own, larger allowance instead of the single-page
 * one: three 200-chapter books a minute. Still per-isolate and best-effort.
 */
export const TOC_RATE_MAX = 600;
const rateHits = new Map<string, number[]>();

function rateLimited(key: string, max: number = RATE_MAX, cost = 1): boolean {
  const now = Date.now();
  const hits = (rateHits.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length + cost > max) {
    rateHits.set(key, hits);
    return true;
  }
  for (let index = 0; index < cost; index += 1) hits.push(now);
  rateHits.set(key, hits);
  if (rateHits.size > 500) {
    for (const [k, times] of rateHits) {
      if (!times.length || now - times[times.length - 1] >= RATE_WINDOW_MS) rateHits.delete(k);
    }
  }
  return false;
}

/**
 * Count `cost` TOC page fetches against the caller's minute, before spending
 * them. Returns true when the budget is exhausted; the route then answers
 * `429` instead of crawling a site without limit.
 */
export function tocRateLimited(identity: string | null, cost: number): boolean {
  return rateLimited(`toc:${identity ?? "cli"}`, TOC_RATE_MAX, Math.max(1, cost));
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Reject loopback/metadata/internal targets. Returns null when allowed. */
export function hostBlockReason(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  if (!host) return "empty hostname";
  if (IPV4.test(host)) return "IP literal";
  if (host.includes(":")) return "IPv6 literal";
  if (host === "localhost" || host.endsWith(".localhost")) return "localhost";
  if (host.endsWith(".local")) return ".local";
  if (host.endsWith(".internal")) return ".internal";
  if (host === "metadata" || host === "metadata.google.internal") return "metadata host";
  if (host.startsWith("0.")) return "unspecified address";
  return null;
}

/** Parse + validate a URL for fetching. Returns the URL object or an error. */
export function validateFetchUrl(raw: string | URL): URL | ReturnType<typeof bad> {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    return bad(400, "bad_url", "Not a valid URL");
  }
  if (url.protocol !== "https:") {
    return bad(400, "bad_url", "Only https:// URLs can be fetched");
  }
  if (url.port && url.port !== "443") {
    return bad(400, "bad_url", "Only the default https port (443) is allowed");
  }
  const blocked = hostBlockReason(url.hostname);
  if (blocked) return bad(400, "blocked_host", `Host not allowed: ${blocked}`);
  return url;
}

function mediaType(header: string | null): string {
  return String(header ?? "").split(";")[0].trim().toLowerCase();
}

/** Header charset, the first decode priority. Also used by `follow.ts`'s fetcher. */
export function charsetFromHeader(header: string | null): string | null {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(String(header ?? ""));
  return match ? match[1].trim() : null;
}

/** Sniff `<meta charset>` / `Content-Type` declarations from the first 4 KB. */
export function sniffCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes.subarray(0, 4096));
  const direct = /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)["']?[^>]*>/i.exec(head);
  if (direct) return direct[1];
  const httpEquiv = /<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset=([\w-]+)[^"']*["'][^>]*>/i.exec(head);
  return httpEquiv ? httpEquiv[1] : null;
}

function looksLikeHtmlBytes(bytes: Uint8Array): boolean {
  let i = 0;
  const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  const utf32 =
    (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) ||
    (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff);
  if (utf32) i = 4;
  else if (utf16) i = 2;
  else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  if (bytes[i] === 0x3c) return true; // '<'
  if (utf16 && (bytes[i] === 0x3c || bytes[i + 1] === 0x3c)) return true;
  return false;
}

/** Declared label first (fatal), then UTF-8 tolerance. Shared with `follow.ts`. */
export function decodeBody(bytes: Uint8Array, charset: string | null): { text: string; charset: string; warning?: string } {
  if (!charset) {
    return { text: new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes), charset: "utf-8" };
  }
  try {
    return { text: new TextDecoder(charset, { fatal: true, ignoreBOM: false }).decode(bytes), charset };
  } catch {
    return {
      text: new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes),
      charset: "utf-8",
      warning: `Could not decode as ${charset}; used UTF-8`,
    };
  }
}

/**
 * Fetch + decode only. All parsing/cleaning stays in the client wizard.
 * `identity` keys the per-isolate rate limit.
 */
export async function fetchForImport(rawUrl: string, _env: Env, identity: string | null = null): Promise<FetchForImportResult> {
  return fetchPage(rawUrl, identity);
}

/**
 * The import fetch itself: validated URL, manual redirects (each hop checked
 * against the same host rules), 10 s timeout, 3 MB cap, content-type
 * allowlist and charset decoding.
 *
 * `rateLimit: false` is for callers that already charge their own budget —
 * a TOC crawl spends hundreds of fetches a minute against the single-page
 * allowance, so it counts them up front instead (`tocRateLimited`).
 */
export async function fetchPage(
  rawUrl: string,
  identity: string | null = null,
  { rateLimit = true }: { rateLimit?: boolean } = {},
): Promise<FetchForImportResult> {
  if (rateLimit && rateLimited(identity ?? "cli")) {
    return bad(429, "rate_limited", "Too many URL fetches — try again in a minute");
  }

  const validated = validateFetchUrl(rawUrl);
  if (!(validated instanceof URL)) return validated;
  let url = validated;

  let res: Response | null = null;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
          "Accept-Language": "en,zh;q=0.8,ja;q=0.7",
        },
      });
    } catch (err) {
      const why = (err as Error)?.name === "TimeoutError" ? "timed out after 10s" : `failed: ${(err as Error)?.message ?? err}`;
      return bad(502, "fetch_failed", `Fetch ${why}`);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) return bad(502, "fetch_failed", `Redirect ${response.status} without a Location header`);
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        return bad(502, "fetch_failed", `Bad redirect target: ${location}`);
      }
      const check = validateFetchUrl(next);
      if (!(check instanceof URL)) return check;
      url = check;
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      return bad(502, "fetch_failed", `Upstream responded ${response.status}`);
    }
    res = response;
    break;
  }
  if (!res) return bad(502, "fetch_failed", "Too many redirects");
  const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    return bad(413, "too_large", "Response is larger than the 3 MB fetch limit");
  }

  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > MAX_BYTES) {
    return bad(413, "too_large", "Response is larger than the 3 MB fetch limit");
  }

  const contentType = mediaType(res.headers.get("content-type"));
  if (contentType && !ALLOWED_TYPES.has(contentType)) {
    return bad(415, "bad_content_type", `Content type ${contentType} is not supported — fetch HTML or plain text`);
  }
  if (!contentType && !looksLikeHtmlBytes(bytes)) {
    return bad(415, "bad_content_type", "Response is not HTML or plain text");
  }

  const htmlish = !contentType || contentType === "text/html" || contentType === "application/xhtml+xml";
  const charsetHint = charsetFromHeader(res.headers.get("content-type")) ?? (htmlish ? sniffCharset(bytes) : null);
  const decoded = decodeBody(bytes, charsetHint);
  const finalUrl = res.url || url.toString();

  const out: FetchForImportResult = {
    ok: true,
    finalUrl,
    contentType: contentType || "text/html",
    charset: decoded.charset,
    text: decoded.text,
  };
  if (decoded.warning) out.warning = decoded.warning;
  return out;
}
