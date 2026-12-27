/**
 * Junk-line cleaning for messy web clippings, a faithful port of
 * `scripts/lib/clean.py`.
 *
 * The cleaner runs BEFORE chapter splitting so the splitter only ever sees the
 * body text. Two passes:
 *  - `stripInvisibles` removes zero-width/format/control characters (Unicode
 *    Cf/Cc) except newline and tab;
 *  - `dropJunkLines` removes site navigation, ad/watermark lines, cookie-consent
 *    banners, end markers, and site headers/footers repeated at least three
 *    times.
 *
 * Headings (the same families `split.js` detects) and blank lines are never
 * dropped. The thresholds are exported for tests and the review UI.
 *
 * Safari 15 note: no lookbehind here; `\p{Cf}`/`\p{Cc}` property escapes are
 * fine, `\d`/`\w` are never relied on for non-ASCII.
 */

import { findHeading } from "./split.js";

export const MAX_JUNK_LINE_CHARS = 120;
export const REPEATED_LINE_MAX_CHARS = 80;
export const REPEATED_LINE_MIN_COUNT = 3;
// A consent banner is one long paragraph, so it is exempt from
// MAX_JUNK_LINE_CHARS up to this bound; the anchored pattern plus the cookie
// token is the guard that keeps prose alive.
export const CONSENT_MAX_JUNK_LINE_CHARS = 600;

const INVISIBLE = /[\p{Cf}\p{Cc}]/gu;

/** Remove zero-width/format/control characters anywhere in the text. */
export function stripInvisibles(text) {
  return String(text ?? "").replace(INVISIBLE, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

// Characters used to dress up a nav line (`· 上一章 ·`, `--- Next ---`).
const DECOR = new Set(Array.from(" \t\r\n\u3000>*_~`•·●○◦▪▫■□◆◇|｜/\\-—–=+"));
// Punctuation trimmed from both ends before comparing against EN phrases.
const PUNCT = new Set(Array.from("\"'“”‘’()[]【】.。!！?？:：;；,，»«、"));

function stripChars(text, chars) {
  let start = 0;
  let end = text.length;
  while (start < end && chars.has(text[start])) start += 1;
  while (end > start && chars.has(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

function coreOf(line) {
  return stripChars(line, DECOR).trim();
}

export const CN_NAV = [
  "上一章", "下一章", "上一页", "下一页", "目录", "章节目录", "加入书签", "推荐本书",
  "加入书架", "章节错误", "举报", "翻页", "本书网址", "天才一秒记住", "最快更新",
  "无广告", "请收藏", "内容来自", "笔趣阁", "求月票", "求订阅",
];

const CN_NAV_SET = new Set(CN_NAV);

const END_MARKERS = [
  /^[（(\[【]\s*本章完\s*[)）\]】]$/u,
  /^[（(\[【]\s*未完待续[.…]*\s*[)）\]】]$/u,
];

const EN_NAV = [
  /^(?:previous|next)(?: chapter)?$/u,
  /^(?:table of contents|contents|toc|index)$/u,
  /^report(?: an)? error$/u,
  /^add to (?:bookmarks|favourites|favorites)$/u,
  /^(?:sign up|sign in|log in|login|register)$/u,
  /^subscribe(?: now| to .*)?$/u,
  /^(?:cookie|privacy) policy$/u,
  /^share on \S+$/u,
  /^follow us(?: on .*)?$/u,
  /^read more (?:at|on) .+$/u,
  /^continue reading(?: .*)?$/u,
];

// Cookie-consent banners ("We use cookies to ensure…", "本网站使用Cookies…").
// Every phrase is anchored to the line start the way EN_NAV / CN_NAV are, a
// sentence phrase may run past the match, and a button row ("Accept all
// cookies", "Cookie settings") has to be the whole line. Matching runs on the
// lowercased, punctuation-trimmed core, so "Cookie" and "COOKIE" fold.
const COOKIE_TOKEN = /cookie/u;

const CONSENT_EN = [
  /^(?:we|this (?:site|website|page|blog)|our (?:site|website|page|blog)) (?:use|uses|collect|collects) cookie/u,
  /^by continuing to (?:brows|us|navigat)/u,
  /^by using (?:this|our|the) (?:site|website|webpage|page|service|platform|app)\b/u,
  /^accept(?: all)? cookies?$/u,
  /^cookie (?:settings?|preferences?|consent|notice)$/u,
];

const CONSENT_CN = [
  /^本?(?:网站|站点|网页|页面)(?:将|会)?使用\s*cookie/u,
  /^我们?(?:将|会)?使用\s*cookie/u,
  /^继续浏览即表示/u,
  /^(?:接受|同意)(?:所有)?\s*cookies?$/u,
  /^cookie\s*(?:设置|偏好)$/u,
];

const URL_RE =
  /(?:https?:\/\/|www\.)|(?:^|[^a-z0-9-])(?:[a-z0-9-]+\.)+(?:com|net|org|cc|me|io|co|info|xyz|top|la|tv|biz|cn|jp|tw|hk|uk|us)(?![a-z0-9-])/iu;
const WATERMARK_RE = /[请记住收藏访问]|source|originally|posted/iu;
// Splits a nav bar into single tokens: separators *and* spaces.
const SEG_WS = /[|｜·•—–>＞、，,;；/／\s]+/u;
// Splits a nav bar into phrases: separators only, spaces kept inside a phrase.
const SEG_PUNCT = /[|｜·•—–>＞、，,;；/／]+/u;

function matchesEnPhrase(core) {
  const lower = stripChars(core.toLowerCase(), PUNCT).trim();
  return EN_NAV.some((rx) => rx.test(lower));
}

function matchesCnPhrase(core) {
  const value = stripChars(core, PUNCT);
  if (CN_NAV_SET.has(value)) return true;
  // "求订阅", "请举报": a polite prefix carries no meaning on its own.
  return CN_NAV_SET.has(value.replace(/^请/u, ""));
}

function matchesConsent(core) {
  // True for a cookie-consent banner: a cookie token *and* an anchored consent
  // phrase. Requiring both is what lets prose that merely mentions cookies
  // ("She baked cookies for the children") survive.
  const lower = stripChars(core.toLowerCase(), PUNCT).trim();
  if (!COOKIE_TOKEN.test(lower)) return false;
  return [...CONSENT_EN, ...CONSENT_CN].some((rx) => rx.test(lower));
}

/**
 * Length gate for the junk pass: the prose cap, waived for the long
 * single-paragraph consent banners the cap would otherwise keep.
 */
function withinJunkCap(trimmed) {
  if (trimmed.length <= MAX_JUNK_LINE_CHARS) return true;
  return trimmed.length <= CONSENT_MAX_JUNK_LINE_CHARS && matchesConsent(coreOf(trimmed));
}

function junkReason(trimmed) {
  const core = coreOf(trimmed);
  if (!core) return null;
  if (matchesEnPhrase(core) || matchesCnPhrase(core)) return "nav";
  if (END_MARKERS.some((rx) => rx.test(core))) return "end-marker";
  // Site footers are token bars: "上一章 目录 下一章", "章节错误，请举报",
  // "笔趣阁 | 最快更新 | 无广告". Every whitespace-split token must be a known
  // nav token, so a prose line mentioning one word survives.
  const tokens = core.split(SEG_WS).filter(Boolean);
  if (tokens.length >= 2 && tokens.every(matchesCnPhrase)) return "nav";
  // Phrase bars: "Cookie Policy | Privacy Policy" (spaces are part of the
  // phrase, so split on punctuation only and allow English phrases too).
  const phrases = core.split(SEG_PUNCT).map((s) => s.trim()).filter(Boolean);
  if (phrases.length >= 2 && phrases.every((p) => matchesCnPhrase(p) || matchesEnPhrase(p))) return "nav";
  if (matchesConsent(core)) return "nav";
  if (URL_RE.test(core) && WATERMARK_RE.test(core)) return "watermark";
  return null;
}

/**
 * Remove obvious junk lines. Returns the cleaned text, the distinct dropped
 * lines (first-occurrence order) and one warning per dropped line.
 */
export function dropJunkLines(text) {
  const lines = String(text ?? "").split("\n");

  const counts = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > REPEATED_LINE_MAX_CHARS) continue;
    if (findHeading(trimmed)) continue;
    counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }

  const kept = [];
  const dropped = [];
  const seen = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    let drop = false;
    if (trimmed && withinJunkCap(trimmed) && !findHeading(trimmed)) {
      if (junkReason(trimmed)) {
        drop = true;
      } else if (trimmed.length <= REPEATED_LINE_MAX_CHARS && (counts.get(trimmed) ?? 0) >= REPEATED_LINE_MIN_COUNT) {
        drop = true;
      }
    }
    if (drop) {
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        dropped.push(trimmed);
      }
    } else {
      kept.push(line);
    }
  }

  const warnings = dropped.map((line) => `removed junk line: ${line}`);
  return { text: kept.join("\n"), dropped, warnings };
}

/** Strip invisibles and (optionally) junk lines, mirroring `clean_text`. */
export function cleanText(text, { dropJunk = true } = {}) {
  const stripped = stripInvisibles(text);
  if (!dropJunk) return { text: stripped, dropped: [], warnings: [] };
  return dropJunkLines(stripped);
}