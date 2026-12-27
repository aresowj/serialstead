/**
 * Chapter-splitting heuristics (English + CJK), a faithful port of
 * `scripts/lib/splitter.py`.
 *
 * Absolute requirements, because the two implementations are asserted against
 * `tests/fixtures/split-cases.json`:
 *  - decorated headings (`**【Title】（01）**`) are found *inside* a line and
 *    real text before/after is preserved;
 *  - families `第N章/話/節/回/卷/幕`, `Chapter N`, `【…】`, `=====…=====`,
 *    `# heading`, circled `①`, plus bare `序章/終章/プロローグ/エピローグ`;
 *  - ASCII, full-width and CJK numerals (and Roman), via NFKC;
 *  - text before the first heading is kept as the preamble;
 *  - an oversized paragraph is broken on sentence boundaries, then by bytes.
 *
 * JS pitfalls handled here: `\d`/`\w` are ASCII-only, so digit classes are
 * explicit; the `u` flag keeps `.` code-point aware; the sentence splitter
 * avoids a lookbehind (Safari 15 cannot parse one).
 */

export const CHAPTER_INLINE_LIMIT_BYTES = 80_000;
export const CHAPTER_SPLIT_TARGET_BYTES = 72_000;

const OPEN = "([［【〔〈《「『{｛（";
const CLOSE = ")]］】〕〉》」』}｝）";
const BRACKET_OPEN = "【[［";
const ENCLOSED = /[\u2460-\u24ff]/u;
const DIGITS = "0-9０-９";
const CJK_NUMERALS = "一二三四五六七八九十百千万零〇两";

function escapeClass(chars) {
  return chars.replace(/[\\\]^[-]/g, "\\$&");
}

const OPEN_C = escapeClass(OPEN);
const CLOSE_C = escapeClass(CLOSE);
const BRACKET_OPEN_C = escapeClass(BRACKET_OPEN);

// A heading at the very start of a line, after optional list/quote/emphasis
// decoration. `#` is deliberately absent: it starts a Markdown heading.
const PREFIX_DECOR = new RegExp(
  "^(?:[ \\t\\u3000>]+|[*_~`•·●○◦▪▫■□◆◇]+|[-+](?=[ \\t\\u3000])" +
    "|(?:[0-9]{1,3}|[一二三四五六七八九十]{1,3})[.、．)）])+",
  "u",
);

// `【房东的寝取游戏】（01）` — a bracketed title, optionally followed by the
// chapter number in its own parenthesis or as an enclosed numeral.
const BRACKET_CORE = new RegExp(
  `[${BRACKET_OPEN_C}]\\s*\\S.{0,80}?[${CLOSE_C}]` +
    `(?:\\s*(?:[${OPEN_C}]\\s*[^\\s${CLOSE_C}]{1,12}\\s*[${CLOSE_C}]|[\\u2460-\\u24ff]))?`,
  "u",
);

// `=====妻子的縫紉課 (1)=====` — wiki-style or site-generated section banners.
const EQUALS_CORE = new RegExp("[=＝]{2,}\\s*[^=＝\\s](?:[^=＝\\n]{0,158}?[^=＝\\s])?\\s*(?:[=＝]{2,}|$)", "u");

// Families that are only believable at the start of a (decorated) line.
const ANCHORED = [
  ["en_chapter_heading", /#{1,6}\s+\S.*$/u],
  [
    "cjk_chapter",
    new RegExp(`第\\s*[${CJK_NUMERALS}${DIGITS}]+\\s*[章节節回卷篇部話话幕巻].*$`, "u"),
  ],
  [
    "cjk_special",
    /(?:序章|終章|序幕|終幕|プロローグ|エピローグ|まえがき|あとがき)(?:\s*[-—:：·・]?\s*.*)?$/u,
  ],
  [
    "en_chapter",
    new RegExp(
      "(?:chapter|chap\\.?|book|part|section)\\s+" +
        "(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|" +
        "eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)" +
        "\\b.*$",
      "iu",
    ),
  ],
  ["cjk_chapter_bare", new RegExp(`[${DIGITS}]{1,4}\\s*[、.．]\\s*\\S.*$`, "u")],
  ["en_upper_heading", /[A-Z][A-Z0-9 '\-—:,.!?]{6,60}$/u],
];

// Compatibility summary of the families above (matches the Python constant).
export const DEFAULT_SPLIT_PATTERN =
  "(?i)^(?:" +
  `第\\s*[${CJK_NUMERALS}${DIGITS}]+\\s*[章节節回卷篇部話话幕巻]` +
  "|(?:chapter|chap\\.?|book|part|section)\\s+(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\\b" +
  "|#{1,3}\\s+\\S" +
  "|(?:序章|終章|序幕|終幕|プロローグ|エピローグ|まえがき|あとがき)" +
  `|[${DIGITS}]{1,4}\\s*[、.．]\\s*\\S` +
  `|[【\\[［]\\s*\\S.{0,40}[】\\]］]` +
  "|[=＝]{2,}\\s*[^=＝\\s]" +
  ")";

const DECORATION_CHARS = new Set(
  Array.from(
    " \t\r\n\u3000\u00a0#>*_~`=|\\/:-—–―·•●○◦▪▫■□◆◇" +
      ",，.。;；:：!！?？'\"“”‘’()（）[]［］【】「」『』《》〈〉{}｛｝",
  ),
);

const NUMBERED_STYLE = new RegExp(`^\\s*(?:#{1,6}\\s*)?(?:[=＝]{2,}|[${BRACKET_OPEN_C}])`, "u");
const TRAILING_NUMBER = new RegExp(
  `^(?<title>.+?)\\s*[${OPEN_C}]\\s*(?<n>[^\\s${CLOSE_C}]{1,12})\\s*[${CLOSE_C}]\\s*$`,
  "u",
);

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const ROMAN = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

export function utf8Len(text) {
  return new TextEncoder().encode(String(text ?? "")).length;
}

export class SplitChapter {
  constructor({ title, text, startLine = 0, number = null, generated = false }) {
    this.title = title;
    this.text = text;
    this.start_line = startLine;
    this.number = number;
    // True when the heading cleaned to nothing and `Chapter N` stood in for it.
    this.generated = generated;
  }

  get byteSize() {
    return utf8Len(this.text);
  }
}

export function splitPlan(strategy, { chapters = [], preamble = "", pattern = null, warnings = [] } = {}) {
  return { strategy, chapters, preamble, pattern, warnings, count: chapters.length };
}

function decorationStart(line) {
  const match = PREFIX_DECOR.exec(line);
  return match ? match[0].length : 0;
}

export function findHeading(line) {
  const start = decorationStart(line);
  let match = BRACKET_CORE.exec(line.slice(start));
  if (match && match.index === 0) {
    return { kind: "bracket_heading", text: match[0], start, end: start + match[0].length };
  }
  match = EQUALS_CORE.exec(line.slice(start));
  if (match && match.index === 0) {
    return { kind: "decorated_heading", text: match[0], start, end: start + match[0].length };
  }

  const rest = line.slice(start);
  for (const [kind, rx] of ANCHORED) {
    const hit = rx.exec(rest);
    if (hit && hit.index === 0) {
      return { kind, text: rest, start, end: line.length };
    }
  }

  // Last resort: a heading sharing its line with a prefix such as
  // "正文 …… 【Title】（01）". Distinctive decorations only; a bare `第3章` in
  // prose stays prose.
  match = EQUALS_CORE.exec(line.slice(start));
  if (match) {
    return { kind: "decorated_heading", text: match[0], start: start + match.index, end: start + match.index + match[0].length };
  }
  match = BRACKET_CORE.exec(line.slice(start));
  if (match) {
    return { kind: "bracket_heading", text: match[0], start: start + match.index, end: start + match.index + match[0].length };
  }
  return null;
}

export function detectPattern(text) {
  let lines = String(text ?? "").split("\n");
  if (lines.length > 400_000) lines = lines.slice(0, 400_000);
  const total = Math.max(lines.length, 1);
  const counts = {};
  for (const line of lines) {
    const stripped = line.trim();
    if (!stripped || stripped.length > 400) continue;
    const hit = findHeading(stripped);
    if (hit) counts[hit.kind] = (counts[hit.kind] ?? 0) + 1;
  }

  let best = null;
  for (const [kind, hits] of Object.entries(counts)) {
    if (hits < 2) continue;
    if (hits / total > 0.4) continue;
    let score = hits;
    if (kind.startsWith("cjk")) score += 2;
    if (kind === "en_chapter" || kind === "en_chapter_heading") score += 1;
    if (best == null || score > best[0]) best = [score, kind];
  }
  return best ? best[1] : null;
}

function compileCustom(pattern) {
  let source = String(pattern ?? "");
  if (!source.trim()) throw new Error("the pattern is empty");
  let flags = "mu";
  if (source.startsWith("(?i)")) {
    source = source.slice(4);
    flags += "i";
  }
  return new RegExp(source, flags);
}

function join(left, right) {
  return [left, right].filter(Boolean).join("\n\n").trim();
}

function substantive(text) {
  const trimmed = text.trim();
  return Boolean(trimmed) && !Array.from(trimmed).every((char) => DECORATION_CHARS.has(char));
}

/**
 * Validate a literal separator: a single trimmed line, matched exactly.
 * Empty and multi-line values are rejected with a message the UI can show.
 */
export function literalPattern(text) {
  const value = String(text ?? "").trim();
  if (!value) throw new Error("The literal separator must not be empty.");
  if (/[\r\n]/.test(value)) throw new Error("The literal separator must be a single line.");
  return value;
}

/** Collect `[lineNo, trimmedLine, hit]` for every line the matcher accepts. */
function collectMatches(text, maxLine, match) {
  const lines = String(text ?? "").split("\n");
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i].trim();
    if (!stripped || stripped.length > maxLine) continue;
    const hit = match(stripped);
    if (hit) matches.push([i, stripped, hit === true ? null : hit]);
  }
  return { lines, matches };
}

function headingsPlan(lines, matches, { pattern = null, minChapters }) {
  if (matches.length < minChapters) {
    return splitPlan("none", {
      pattern,
      warnings: [`split pattern matched ${matches.length} heading(s); need at least ${minChapters}`],
    });
  }

  const preambleParts = [lines.slice(0, matches[0][0]).join("\n").trim()];
  const chapters = [];

  matches.forEach((match, idx) => {
    const [lineNo, lineText, hit] = match;
    const end = idx + 1 < matches.length ? matches[idx + 1][0] : lines.length;
    let body = lines.slice(lineNo + 1, end).join("\n").trim();

    let heading;
    if (hit) {
      heading = hit.text;
      const prefix = lineText.slice(0, hit.start);
      const suffix = lineText.slice(hit.end);
      if (substantive(prefix)) {
        if (chapters.length) chapters[chapters.length - 1].text = join(chapters[chapters.length - 1].text, prefix.trim());
        else preambleParts.push(prefix.trim());
      }
      if (substantive(suffix)) body = join(suffix.trim(), body);
    } else {
      heading = lineText;
    }

    let title = cleanHeading(heading);
    let number = null;
    if (NUMBERED_STYLE.test(heading)) {
      [title, number] = splitTrailingNumber(title);
    }
    const generated = !title;
    chapters.push(
      new SplitChapter({ title: title || `Chapter ${idx + 1}`, text: body, startLine: lineNo + 1, number, generated }),
    );
  });

  const warnings = [];
  const empties = chapters.filter((chapter) => !chapter.text).length;
  if (empties) warnings.push(`${empties} chapter(s) have no body text`);

  const preamble = preambleParts.filter(Boolean).join("\n\n").trim();
  return splitPlan("headings", { chapters, preamble, pattern, warnings });
}

export function splitOnPattern(text, pattern = DEFAULT_SPLIT_PATTERN, { minChapters = 2 } = {}) {
  const defaultMode = pattern === DEFAULT_SPLIT_PATTERN;
  let rx = null;
  if (!defaultMode) {
    try {
      rx = compileCustom(pattern);
    } catch (err) {
      throw new Error(`Invalid --split-pattern regex: ${err.message}`);
    }
  }
  const maxLine = defaultMode ? 400 : 160;
  const { lines, matches } = collectMatches(text, maxLine, (stripped) => {
    if (defaultMode) return findHeading(stripped);
    return rx.test(stripped) ? true : null;
  });
  return headingsPlan(lines, matches, { pattern, minChapters });
}

/**
 * Split on an exact line. The whole trimmed line must equal `literal`
 * (case-sensitive); the matched line is consumed and becomes the title.
 */
export function splitOnLiteral(text, literal, { minChapters = 1 } = {}) {
  const value = literalPattern(literal);
  const { lines, matches } = collectMatches(text, Number.POSITIVE_INFINITY, (stripped) =>
    stripped === value ? true : null,
  );
  return headingsPlan(lines, matches, { pattern: value, minChapters });
}

// ---- Pattern suggester -------------------------------------------------------
// Deterministic, no network: recognise the usual ways a chapter heading states
// its number and return a general regex the user can edit.

const ENGLISH_NUMBERS =
  "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|" +
  "fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty";

const CJK_UNITS = "章节節回卷篇部話话幕巻";

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripExampleDecoration(example) {
  return example
    .replace(/^[\s>*_~`#•·●○◦▪▫■□◆◇=\-]+/, "")
    .replace(/[\s*_~`=\-]+$/, "")
    .trim();
}

/**
 * Turn an example chapter title into a split pattern, or `null` when it has no
 * recognisable chapter number (prose titles are left to the user).
 *
 * Returns `{ mode: "literal", pattern }` for punctuation-only separators
 * (`----`) and `{ mode: "regex", pattern }` otherwise.
 */
export function suggestPattern(example) {
  const raw = String(example ?? "").trim();
  if (!raw) return null;

  // A separator made only of punctuation is a literal, not a regex.
  if (!/[\p{L}\p{N}]/u.test(raw)) return { mode: "literal", pattern: raw };

  const text = stripExampleDecoration(raw);
  if (!text) return null;

  // Chapter 12 / Chapter IV / Chapter Twelve / Chapter １２
  const en = /^(chapter|chap\.?|book|part|section)\s+(.+?)(?:\s*[:：.、\-]\s*.*)?$/iu.exec(text);
  if (en) {
    const word = en[1];
    const wordPattern = escapeRegex(word.replace(/\.$/, "")) + (word.endsWith(".") ? "\\.?" : "");
    const number = en[2].trim().split(/[\s:：.、-]/)[0];
    if (/^[0-9]+$/.test(number)) {
      return { mode: "regex", pattern: `(?i)^${wordPattern}\\s+[0-9]+\\b.*$` };
    }
    if (/^[0-9０-９]+$/.test(number)) {
      return { mode: "regex", pattern: `(?i)^${wordPattern}\\s+[0-9０-９]+\\b.*$` };
    }
    if (new RegExp(`^(?:${ENGLISH_NUMBERS})$`, "i").test(number) || /^[ivxlcdm]+$/i.test(number)) {
      return {
        mode: "regex",
        pattern: `(?i)^${wordPattern}\\s+(?:[0-9]+|[ivxlcdm]+|${ENGLISH_NUMBERS})\\b.*$`,
      };
    }
    return null;
  }

  // 第12章 风起 / 第１２章 风起 / 第一回 旅立ち
  const di = new RegExp(`^第\\s*([0-9０-９]+|[${CJK_NUMERALS}]+)\\s*([${CJK_UNITS}])`, "u").exec(text);
  if (di) {
    const numeral = /^[0-9０-９]+$/.test(di[1]) ? "[0-9０-９]+" : `[${CJK_NUMERALS}]+`;
    return { mode: "regex", pattern: `^第\\s*${numeral}\\s*${di[2]}.*$` };
  }

  // 十二話 出会い / 第一回 …
  const cjk = new RegExp(`^[${CJK_NUMERALS}]+\\s*([${CJK_UNITS}])`, "u").exec(text);
  if (cjk) {
    const unit = "話章".includes(cjk[1]) ? "[話章]" : cjk[1];
    return { mode: "regex", pattern: `^[${CJK_NUMERALS}]+\\s*${unit}.*$` };
  }

  // 12. Title / １２、Title / 12．Title
  if (new RegExp(`^[${DIGITS}]{1,4}\\s*[.、．]\\s*\\S`, "u").test(text)) {
    return { mode: "regex", pattern: `^[${DIGITS}]{1,4}\\s*[.、．].*$` };
  }

  return null;
}

export function autoSplit(text, { pattern = null, maxBytes = CHAPTER_INLINE_LIMIT_BYTES } = {}) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return splitPlan("none", { warnings: ["empty text"] });

  const plan = splitOnPattern(trimmed, pattern || DEFAULT_SPLIT_PATTERN, { minChapters: pattern ? 1 : 2 });
  if (plan.strategy === "headings") {
    const max = plan.chapters.reduce((m, chapter) => Math.max(m, chapter.byteSize), 0);
    if (max <= maxBytes * 4) return plan;
  }
  if (utf8Len(trimmed) <= maxBytes) {
    return splitPlan("none", { warnings: ["single chapter fits inline; no split needed"] });
  }
  return splitBySize(trimmed, { maxBytes });
}

export function splitBySize(text, { maxBytes = CHAPTER_INLINE_LIMIT_BYTES, minBytes = 4_000 } = {}) {
  const paragraphs = String(text ?? "")
    .trim()
    .split(/\n\s*\n+/)
    .filter((part) => part.trim());
  const units = [];
  for (const para of paragraphs) {
    if (utf8Len(para) <= maxBytes) units.push(para);
    else units.push(...breakOversized(para, maxBytes));
  }

  const chunks = [[]];
  let current = 0;
  for (const unit of units) {
    const size = utf8Len(unit) + 2;
    if (current + size > maxBytes && chunks[chunks.length - 1].length) {
      chunks.push([]);
      current = 0;
    }
    chunks[chunks.length - 1].push(unit);
    current += size;
  }

  if (chunks.length > 1) {
    const first = chunks[0].join("\n\n");
    const second = chunks[1].join("\n\n");
    if (utf8Len(first) < minBytes && utf8Len(second) + utf8Len(first) + 2 <= maxBytes + 512) {
      chunks[1] = [...chunks[0], ...chunks[1]];
      chunks.shift();
    }
  }
  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1].join("\n\n");
    const prev = chunks[chunks.length - 2].join("\n\n");
    if (utf8Len(last) < minBytes && utf8Len(prev) + utf8Len(last) + 2 <= maxBytes + 512) {
      chunks[chunks.length - 2].push(...chunks[chunks.length - 1]);
      chunks.pop();
    }
  }

  const chapters = [];
  chunks.forEach((parts, index) => {
    const body = parts.join("\n\n").trim();
    if (!body) return;
    chapters.push(new SplitChapter({ title: `Part ${index + 1}`, text: body }));
  });
  const warnings = chapters.length > 1 ? ["No chapter headings found; split at paragraph boundaries by size"] : [];
  return splitPlan(chapters.length > 1 ? "size" : "none", { chapters, warnings });
}

function splitSentences(para) {
  const out = [];
  let start = 0;
  for (let i = 0; i < para.length; i++) {
    const ch = para[i];
    if (ch === "\n") {
      const piece = para.slice(start, i);
      if (piece.trim()) out.push(piece);
      start = i + 1;
      continue;
    }
    if ("。！？.!?".includes(ch)) {
      let j = i + 1;
      let hasSpace = false;
      while (j < para.length && /\s/.test(para[j])) {
        hasSpace = true;
        j += 1;
      }
      if (hasSpace) {
        const piece = para.slice(start, i + 1);
        if (piece.trim()) out.push(piece);
        start = j;
        i = j - 1;
      }
    }
  }
  const tail = para.slice(start);
  if (tail.trim()) out.push(tail);
  return out;
}

function breakOversized(para, maxBytes) {
  // Prefer sentence boundaries, then hard-slice by UTF-8 bytes.
  const sentences = splitSentences(para);
  if (sentences.length <= 1) return hardSlice(para, maxBytes);
  const out = [];
  let buf = [];
  let size = 0;
  for (const sentence of sentences) {
    const sentenceLen = utf8Len(sentence);
    if (sentenceLen > maxBytes) {
      if (buf.length) {
        out.push(buf.join(" ").trim());
        buf = [];
        size = 0;
      }
      out.push(...hardSlice(sentence, maxBytes));
      continue;
    }
    if (size + sentenceLen + 1 > maxBytes && buf.length) {
      out.push(buf.join(" ").trim());
      buf = [];
      size = 0;
    }
    buf.push(sentence);
    size += sentenceLen + 1;
  }
  if (buf.length) out.push(buf.join(" ").trim());
  return out;
}

function decodeUtf8(bytes) {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function hardSlice(text, maxBytes) {
  const pieces = [];
  let remaining = String(text ?? "");
  while (remaining) {
    let data = new TextEncoder().encode(remaining);
    if (data.length <= maxBytes) {
      pieces.push(remaining);
      break;
    }
    let cut = data.slice(0, maxBytes);
    while (cut.length && (cut[cut.length - 1] & 0xc0) === 0x80) cut = cut.slice(0, -1);
    let piece = decodeUtf8(cut);
    if (piece.length > 80) {
      for (const separator of [" ", "\n", "。", "，"]) {
        const at = piece.lastIndexOf(separator, Math.floor(piece.length * 0.75));
        if (at >= 0) {
          piece = piece.slice(0, at + separator.length);
          break;
        }
      }
    }
    pieces.push(piece.trim());
    remaining = remaining.slice(piece.length);
  }
  return pieces.filter(Boolean);
}

function parseNumeral(token) {
  let text = String(token ?? "").normalize("NFKC").trim();
  text = stripChars(text, OPEN + CLOSE).trim();
  if (!text) return null;
  if (/^[0-9]+$/.test(text)) {
    const value = Number(text);
    return value > 0 ? value : null;
  }
  const upper = text.toUpperCase();
  if (/^[IVXLCDM]+$/.test(upper)) {
    let total = 0;
    let previous = 0;
    for (let i = upper.length - 1; i >= 0; i--) {
      const value = ROMAN[upper[i]];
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

function stripChars(text, chars) {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start])) start += 1;
  while (end > start && chars.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

function splitTrailingNumber(title) {
  const match = TRAILING_NUMBER.exec(title);
  if (match && match.groups.title.trim()) {
    const number = parseNumeral(match.groups.n);
    if (number !== null) return [match.groups.title.trim(), number];
  }
  const chars = Array.from(title);
  if (chars.length >= 2 && ENCLOSED.test(chars[chars.length - 1])) {
    const number = parseNumeral(chars[chars.length - 1]);
    if (number !== null && chars.slice(0, -1).join("").trim()) {
      return [chars.slice(0, -1).join("").trim(), number];
    }
  }
  return [title, null];
}

function cleanHeading(heading) {
  let title = String(heading ?? "").replace(/^#{1,6}\s*/, "").trim();
  title = title.replace(/^[=＝]{2,}\s*/, "");
  title = title.replace(/\s*[=＝]{2,}$/, "").trim();
  title = title.replace(/[【\[［]\s*|\s*[】\]］]/g, "").trim();
  title = title.replace(
    new RegExp(`^第\\s*([${CJK_NUMERALS}${DIGITS}]+)\\s*([章节節回卷篇部話话幕巻])\\s*`, "u"),
    "第$1$2 ",
  );
  title = title.replace(/^[*_~`]+|[*_~`]+$/g, "").trim();
  return title.replace(/\s{2,}/g, " ").replace(/^[ \-—:·.]+|[ \-—:·.]+$/g, "");
}

/** Compact preview rows for the wizard (mirrors splitter.preview). */
export function preview(plan, limit = 8) {
  return plan.chapters.slice(0, limit).map((chapter, index) => ({
    n: index + 1,
    title: chapter.title,
    bytes: chapter.byteSize,
  }));
}
