/**
 * Text encoding detection for dragged-in files.
 *
 * A browser port of the strategy in `scripts/lib/text.py` (`decode_bytes`):
 * BOMs win, then a UTF-16-without-BOM heuristic (NUL bytes must be frequent),
 * then strict UTF-8, then a plausibility score over the legacy candidates
 * documented in the README: gb18030, gbk, big5, shift_jis, windows-1252.
 *
 * The probe uses `TextDecoder(..., {fatal: true})` for validity and a
 * printable/penalty score adapted from the Python port, with light script
 * coherence adjustments so Big5 and Shift-JIS are not shadowed by gb18030
 * (which syntactically decodes almost every byte pair).
 *
 * The function never throws: any unexpected decode failure falls back to a
 * lossy UTF-8 decode with a warning.
 */

const BOMS = [
  { bytes: [0xef, 0xbb, 0xbf], encoding: "utf-8-sig", decoder: "utf-8" },
  { bytes: [0xff, 0xfe], encoding: "utf-16-le", decoder: "utf-16le" },
  { bytes: [0xfe, 0xff], encoding: "utf-16-be", decoder: "utf-16be" },
];

const LEGACY_CANDIDATES = [
  { encoding: "gb18030", decoder: "gb18030" },
  { encoding: "gbk", decoder: "gbk" },
  { encoding: "big5", decoder: "big5" },
  { encoding: "shift_jis", decoder: "shift_jis" },
  { encoding: "windows-1252", decoder: "windows-1252" },
];

const DECODERS = {
  "utf-8": "utf-8",
  "utf-8-sig": "utf-8",
  "utf-16-le": "utf-16le",
  "utf-16-be": "utf-16be",
  gb18030: "gb18030",
  gbk: "gbk",
  big5: "big5",
  shift_jis: "shift_jis",
  "windows-1252": "windows-1252",
};

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === "string") return new TextEncoder().encode(data);
  return new Uint8Array(0);
}

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\ufeff+/, "");
}

function decodeFatal(bytes, decoderLabel) {
  try {
    return new TextDecoder(decoderLabel, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function countMatches(text, rx) {
  const matches = text.match(rx);
  return matches ? matches.length : 0;
}

/** Approximation of Python's `str.isprintable()`. */
function isPrintable(ch) {
  const cp = ch.codePointAt(0);
  if (cp === 0x20) return true;
  return !/[\p{C}\p{Z}]/u.test(ch);
}

const SUSPICIOUS_RX = /[\ufffd\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const LATIN1_HIGH_RX = /[\u00c0-\u00ff]/g;
const HIRAGANA_KATAKANA_RX = /[\u3040-\u30ff]/g;
const HALFWIDTH_KANA_RX = /[\uff61-\uff9f]/g;

/** 0..1 plausibility score for a decoded string (port of Python `_score`). */
export function scoreText(text) {
  if (!text) return 0;
  const sample = text.slice(0, 20000);
  const length = sample.length;
  const replacement = countMatches(sample, /\ufffd/g);
  if (replacement) return Math.max(0, 0.2 - replacement / Math.max(1, length));
  const suspicious = countMatches(sample, SUSPICIOUS_RX);
  const latin1High = countMatches(sample, LATIN1_HIGH_RX);

  let printable = 0;
  for (const ch of sample) {
    if (ch === "\n" || ch === "\t" || isPrintable(ch)) printable += 1;
  }
  const base = printable / Math.max(1, length);
  const penalty = Math.min(0.5, (latin1High / Math.max(1, length)) * 3);
  return Math.max(0, Math.min(1, base - penalty - (suspicious / Math.max(1, length)) * 20));
}

function scriptAdjustedScore(candidate, text) {
  let score = scoreText(text);
  const sample = text.slice(0, 20000);
  const length = Math.max(1, sample.length);
  const kana = countMatches(sample, HIRAGANA_KATAKANA_RX) / length;
  const halfwidthKana = countMatches(sample, HALFWIDTH_KANA_RX) / length;
  if (candidate === "shift_jis") {
    if (halfwidthKana > 0.3) score *= 0.6;
    else if (kana > 0) score *= 1.15;
  } else if (candidate === "gb18030" || candidate === "gbk" || candidate === "big5") {
    if (kana > 0.2) score *= 0.7;
    else if (halfwidthKana > 0.2) score *= 0.5;
  }
  return score;
}

/** Plausibility of a UTF-16 decode: real letters/punctuation, not CJK-random. */
export function scoreUtf16(text) {
  const sample = text.slice(0, 20000);
  if (!sample) return 0;
  if (sample.includes("\ufffd")) return 0;
  const length = sample.length;
  let good = 0;
  let bad = 0;
  let asciiLetters = 0;
  let cjk = 0;
  const special = new Set(["\u3000", "\u3001", "\u3002", "\u2018", "\u2019", "\u201c", "\u201d", "\u2014", "\u2026"]);
  for (const ch of sample) {
    const printable = ch === "\n" || ch === "\t" || isPrintable(ch);
    const cp = ch.codePointAt(0);
    const goodScript =
      cp <= 0x7f ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      special.has(ch);
    if (printable && goodScript) good += 1;
    if (!printable) bad += 1;
    if (/[A-Za-z0-9]/.test(ch) || " .,;:!?'\"-()".includes(ch)) asciiLetters += 1;
    if (cp >= 0x4e00 && cp <= 0x9fff) cjk += 1;
  }
  const signal = (asciiLetters + cjk) / length;
  return Math.max(0, Math.min(1, good / length - (bad / length) * 4)) * (0.5 + signal);
}

function detectBom(bytes) {
  for (const bom of BOMS) {
    if (bytes.length >= bom.bytes.length && bom.bytes.every((b, i) => bytes[i] === b)) {
      return bom;
    }
  }
  return null;
}

function makeResult(text, encoding, { hadBom = false, replaced = 0, confidence = 1, warnings = [] } = {}) {
  return {
    encoding,
    text: normalizeNewlines(text),
    hadBom,
    replaced,
    confidence,
    warnings,
    warning: warnings.length > 0,
  };
}

function decodeInternal(data) {
  const warnings = [];
  const bytes = toBytes(data);
  if (bytes.length === 0) return makeResult("", "utf-8", { warnings: ["empty file"] });

  let payload = bytes;
  const bom = detectBom(bytes);
  if (bom) {
    payload = bytes.subarray(bom.bytes.length);
    const decoded = decodeFatal(payload, bom.decoder);
    if (decoded !== null) return makeResult(decoded, bom.encoding, { hadBom: true });
    warnings.push(`BOM said ${bom.encoding} but decoding failed`);
    // Continue with the payload (BOM stripped), like the Python port.
  }

  // UTF-16 without BOM: lots of NUL bytes. Must run before strict UTF-8,
  // because ASCII UTF-16LE is technically valid UTF-8 once you accept NULs.
  let nulCount = 0;
  for (let i = 0; i < payload.length; i += 1) if (payload[i] === 0) nulCount += 1;
  if (payload.length >= 8 && nulCount > payload.length * 0.2) {
    const scored = [];
    for (const { encoding, decoder } of [
      { encoding: "utf-16-le", decoder: "utf-16le" },
      { encoding: "utf-16-be", decoder: "utf-16be" },
    ]) {
      const text = decodeFatal(payload, decoder);
      if (text === null) continue;
      scored.push({ score: scoreUtf16(text), encoding, text });
    }
    if (scored.length) {
      scored.sort((a, b) => b.score - a.score);
      const best = scored[0];
      if (best.score > 0.5 && (scored.length === 1 || best.score > scored[1].score * 1.15)) {
        return makeResult(best.text, best.encoding, {
          confidence: Math.min(1, best.score),
          warnings: [...warnings, "UTF-16 without BOM"],
        });
      }
    }
  }

  // Strict UTF-8 first: if it decodes cleanly it almost certainly is UTF-8.
  const utf8 = decodeFatal(payload, "utf-8");
  if (utf8 !== null) {
    if (utf8.includes("\u0000")) warnings.push("NUL bytes present; file may be UTF-16 without a BOM");
    return makeResult(utf8, "utf-8", { warnings });
  }

  let best = null;
  for (const candidate of LEGACY_CANDIDATES) {
    const text = decodeFatal(payload, candidate.decoder);
    if (text === null) continue;
    const score = scriptAdjustedScore(candidate.encoding, text);
    if (best === null || score > best.score) best = { score, encoding: candidate.encoding, text };
  }

  if (best === null) {
    const text = new TextDecoder("utf-8").decode(payload);
    const replaced = countMatches(text, /\ufffd/g);
    warnings.push("No clean decode found; unreadable bytes replaced with U+FFFD");
    return makeResult(text, "utf-8", { replaced, confidence: 0.1, warnings });
  }

  const replaced = countMatches(best.text, /\ufffd/g);
  if (best.score < 0.4) warnings.push(`Low-confidence decode as ${best.encoding} (${best.score.toFixed(2)}); check the preview`);
  if (replaced) warnings.push(`${replaced} unreadable byte sequence(s) replaced`);
  return makeResult(best.text, best.encoding, {
    replaced,
    confidence: Math.min(1, best.score),
    warnings,
  });
}

/**
 * Decode raw bytes with a best-effort encoding guess.
 * @param {ArrayBuffer | Uint8Array | string} data
 * @returns {{encoding: string, text: string, hadBom: boolean, replaced: number,
 *   confidence: number, warnings: string[], warning: boolean}}
 */
export function decodeBytes(data) {
  try {
    return decodeInternal(data);
  } catch (error) {
    let text = "";
    let replaced = 0;
    try {
      const bytes = toBytes(data);
      text = new TextDecoder("utf-8").decode(bytes);
      replaced = countMatches(text, /\ufffd/g);
    } catch {
      text = "";
      replaced = 0;
    }
    return makeResult(text, "utf-8", {
      replaced,
      confidence: 0.1,
      warnings: [`decode failed: ${error?.message ?? String(error)}`],
    });
  }
}

/** Alias kept explicit for callers that prefer the verb form. */
export const detectEncoding = decodeBytes;
