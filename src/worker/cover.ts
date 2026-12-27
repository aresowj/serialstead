/**
 * Procedural cover art: a seeded, dependency-free SVG.
 *
 * `scripts/lib/cover.py` implements the same algorithm so CLI-imported works get
 * covers in the same visual language as browser-imported ones. Both sides are
 * pinned by tests/fixtures/cover-cases.json, which the JS and Python suites each
 * check byte-for-byte — change the art, and the fixtures must be regenerated.
 *
 * Every number that reaches the output is an integer derived from SHA-256 bytes,
 * and every opacity comes from a shared string table: no floating-point
 * formatting, no trigonometry, no locale-dependent conversion. Those are exactly
 * where JS and Python drift apart.
 */

export const COVER_WIDTH = 600;
export const COVER_HEIGHT = 900;
/** R2 prefix for generated art. User-supplied covers live under `media/`. */
export const COVER_KEY_PREFIX = "covers/";

const TITLE_CHARS = 14;
const TITLE_LINES = 4;

/** Fixed-point opacity strings, identical in both language ports. */
const OPACITY = [
  "0.16", "0.22", "0.28", "0.34", "0.4", "0.48",
  "0.56", "0.64", "0.72", "0.8", "0.86", "0.92",
];

export type CoverInput = {
  seed: string;
  title: string;
  author?: string | null;
  kind?: string | null;
};

const KIND_LABELS: Record<string, string> = {
  novel: "NOVEL",
  article: "ARTICLE",
  note: "NOTE",
};

/**
 * Mirrors `--font-serif` in app.css. A cover is loaded through `<img>`, which is
 * an isolated document: it cannot see the webfonts the reader injects, so CJK
 * titles only render where a system CJK face exists (iOS, macOS, Android, Windows
 * all ship one). Latin always renders.
 */
const SERIF =
  "'Iowan Old Style','Palatino Linotype','Songti SC','Noto Serif CJK SC','Hiragino Mincho ProN',Georgia,serif";

/** Two SHA-256 blocks of the seed give 64 pseudorandom bytes. */
export async function coverBytes(seed: string): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const first = await crypto.subtle.digest("SHA-256", encoder.encode(`${seed}:0`));
  const second = await crypto.subtle.digest("SHA-256", encoder.encode(`${seed}:1`));
  const out = new Uint8Array(64);
  out.set(new Uint8Array(first), 0);
  out.set(new Uint8Array(second), 32);
  return out;
}

export function randomCoverSeed(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** `covers/{slug}.svg` — the R2 key layout for generated art. */
export function coverKey(slug: string): string {
  return `${COVER_KEY_PREFIX}${slug}.svg`;
}

export function isGeneratedCover(key: string | null | undefined): boolean {
  return Boolean(key && key.startsWith(COVER_KEY_PREFIX) && key.endsWith(".svg"));
}

function op(b: Uint8Array, index: number, step: number): string {
  return OPACITY[b[index % 64 + step] % OPACITY.length];
}

function hsl(h: number, s: number, l: number): string {
  return `hsl(${((h % 360) + 360) % 360},${Math.min(100, Math.max(0, s))}%,${Math.min(100, Math.max(0, l))}%)`;
}

/** Map a byte onto an integer in [lo, hi] with integer division only. */
function span(b: number, lo: number, hi: number): number {
  return lo + ((b * (hi - lo)) >> 8);
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function cps(text: string): string[] {
  return Array.from(text);
}

/**
 * Shape ids are namespaced with the seed bytes. Covers are normally loaded
 * through `<img>`, where each SVG is its own document, but an inlined SVG would
 * otherwise resolve `url(#bg)` against the first cover in the page.
 */
function idSuffix(b: Uint8Array): string {
  return Array.from(b.slice(0, 4), (v) => v.toString(16).padStart(2, "0")).join("");
}

/**
 * Control characters become spaces (so they stay break opportunities) and can
 * never reach the SVG. Splitting on space runs matches Python's `re.split`.
 */
function normalizeText(text: string): string {
  return cps(text)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x20 || code === 0x7f ? " " : ch;
    })
    .join("")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Greedy wrap by code points; over-long words (CJK has none) are hard-chunked. */
export function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  if (cps(normalized).length <= maxChars) return [normalized];

  const pieces: string[] = [];
  let line = "";
  for (const token of normalized.split(" ").filter(Boolean)) {
    let word = token;
    while (cps(word).length > maxChars) {
      if (line) {
        pieces.push(line);
        line = "";
      }
      pieces.push(cps(word).slice(0, maxChars).join(""));
      word = cps(word).slice(maxChars).join("");
    }
    if (!line) {
      line = word;
    } else if (cps(line).length + 1 + cps(word).length <= maxChars) {
      line = `${line} ${word}`;
    } else {
      pieces.push(line);
      line = word;
    }
  }
  if (line) pieces.push(line);
  if (!pieces.length) return [];
  if (pieces.length <= maxLines) return pieces;

  const kept = pieces.slice(0, maxLines);
  const last = cps(kept[maxLines - 1]).slice(0, Math.max(1, maxChars - 1)).join("");
  kept[maxLines - 1] = `${last}…`;
  return kept;
}

function textSize(lines: number, longest: number): number {
  if (lines <= 1) return longest <= 10 ? 66 : longest <= 16 ? 54 : 44;
  if (lines === 2) return longest <= 12 ? 56 : 48;
  if (lines === 3) return 42;
  return 36;
}

/** Eight integer unit vectors (×100) instead of cos/sin. */
const COMPASS: [number, number][] = [
  [100, 0],
  [71, 71],
  [0, 100],
  [-71, 71],
  [-100, 0],
  [-71, -71],
  [0, -100],
  [71, -71],
];

type Palette = {
  bgTop: string;
  bgBottom: string;
  accent: string;
  accent2: string;
  ink: string;
  faint: string;
  /** Dark neutral behind the title, so text stays legible over any artwork. */
  panel: string;
};

function palette(b: Uint8Array): Palette {
  const hue = span(b[1], 0, 359);
  const sat = 42 + (b[4] % 28);
  const base = 10 + (b[5] % 10);
  return {
    bgTop: hsl(hue, sat, base),
    bgBottom: hsl(hue, sat - 8, base + 9),
    accent: hsl(hue + 150 + (b[3] % 70), sat + 18, base + 44),
    accent2: hsl(hue + 25 + (b[2] % 40), sat + 10, base + 26),
    ink: hsl(hue, 18, 96),
    faint: hsl(hue, 20, 88),
    panel: hsl(hue, sat - 25, Math.max(4, base - 7)),
  };
}

function background(b: Uint8Array, p: Palette): string[] {
  const dir = b[7] % 4;
  const x2 = dir === 0 ? 0 : COVER_WIDTH;
  const y2 = dir === 1 ? 0 : COVER_HEIGHT;
  const y1 = dir === 3 ? COVER_HEIGHT : 0;
  const uid = idSuffix(b);
  return [
    `<defs><linearGradient id="bg-${uid}" x1="0" y1="${y1}" x2="${x2}" y2="${y2}" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="${p.bgTop}"/>`,
    `<stop offset="1" stop-color="${p.bgBottom}"/>`,
    `</linearGradient></defs>`,
    `<rect width="${COVER_WIDTH}" height="${COVER_HEIGHT}" fill="url(#bg-${uid})"/>`,
  ];
}

/** The artwork; `artBottom` keeps it clear of the title panel. */
function artwork(b: Uint8Array, p: Palette, scheme: number, artBottom: number): string[] {
  const uid = idSuffix(b);
  const out: string[] = [
    `<defs><clipPath id="art-${uid}"><rect width="${COVER_WIDTH}" height="${artBottom}"/></clipPath></defs>`,
    `<g clip-path="url(#art-${uid})">`,
  ];

  if (scheme === 0) {
    const cx = span(b[8], 100, COVER_WIDTH - 100);
    const cy = span(b[9], 140, artBottom - 120);
    const rings = 4 + (b[10] % 4);
    const radius = span(b[11], 40, 110);
    const gap = span(b[12], 40, 105);
    const width = 2 + (b[13] % 7);
    out.push(`<circle cx="${cx}" cy="${cy}" r="${radius >> 1}" fill="${p.accent2}" opacity="${op(b, 14, 1)}"/>`);
    for (let i = 0; i < rings; i++) {
      const color = i % 2 === 0 ? p.accent : p.faint;
      out.push(
        `<circle cx="${cx}" cy="${cy}" r="${radius + i * gap}" fill="none" stroke="${color}" stroke-width="${width}" opacity="${op(b, 15, i)}"/>`,
      );
    }
  } else if (scheme === 1) {
    const bands = 5 + (b[8] % 4);
    let x = 0;
    for (let i = 0; i < bands && x < COVER_WIDTH; i++) {
      const w = span(b[(9 + i) % 64], 40, 150);
      const color = i % 2 === 0 ? p.accent : p.accent2;
      out.push(
        `<rect x="${x}" y="0" width="${Math.min(w, COVER_WIDTH - x)}" height="${artBottom}" fill="${color}" opacity="${op(b, 9, i)}"/>`,
      );
      x += w;
    }
    const rule = span(b[20], 6, 20) * 3;
    out.push(`<rect x="0" y="${Math.max(0, artBottom - rule)}" width="${COVER_WIDTH}" height="${rule}" fill="${p.ink}" opacity="${op(b, 21, 0)}"/>`);
  } else if (scheme === 2) {
    const cols = 4 + (b[8] % 3);
    const rows = 6 + (b[9] % 3);
    const cell = Math.floor(COVER_WIDTH / cols);
    const r = Math.max(3, cell >> 3);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const byte = b[(row * cols + col) % 64];
        if (byte % 7 === 0) continue;
        const size = r + (byte % 4) * (r >> 1);
        const color = byte % 3 === 0 ? p.accent : p.accent2;
        out.push(
          `<circle cx="${col * cell + (cell >> 1)}" cy="${row * cell + (cell >> 1)}" r="${size}" fill="${color}" opacity="${OPACITY[byte % OPACITY.length]}"/>`,
        );
      }
    }
  } else if (scheme === 3) {
    const shapes = 3 + (b[8] % 3);
    for (let i = 0; i < shapes; i++) {
      const o = 9 + i * 6;
      const points = [
        `${span(b[o % 64], 0, COVER_WIDTH)},${span(b[(o + 1) % 64], 0, artBottom)}`,
        `${span(b[(o + 2) % 64], 0, COVER_WIDTH)},${span(b[(o + 3) % 64], 0, artBottom)}`,
        `${span(b[(o + 4) % 64], 0, COVER_WIDTH)},${span(b[(o + 5) % 64], 0, artBottom)}`,
      ].join(" ");
      const color = i % 2 === 0 ? p.accent : p.accent2;
      out.push(`<polygon points="${points}" fill="${color}" opacity="${op(b, o, i)}"/>`);
    }
  } else {
    const cx = span(b[8], 150, COVER_WIDTH - 150);
    const cy = span(b[9], 150, artBottom - 150);
    const radius = span(b[10], 120, 260);
    out.push(
      `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="${p.accent}" stroke-width="${3 + (b[11] % 5)}" opacity="${op(b, 12, 0)}"/>`,
    );
    out.push(
      `<circle cx="${cx}" cy="${cy}" r="${radius >> 1}" fill="none" stroke="${p.faint}" stroke-width="2" opacity="${op(b, 13, 0)}"/>`,
    );
    const sats = 3 + (b[12] % 4);
    for (let i = 0; i < sats; i++) {
      const [dx, dy] = COMPASS[b[(13 + i) % 64 + i] % 8];
      out.push(
        `<circle cx="${cx + (((dx * radius) / 100) | 0)}" cy="${cy + (((dy * radius) / 100) | 0)}" r="${6 + (b[(17 + i) % 64] % 12)}" fill="${p.accent2}" opacity="${op(b, 17, i)}"/>`,
      );
    }
  }

  out.push(`</g>`);
  return out;
}

/**
 * The kind label and title panel, shared by procedural art and AI art. `top`
 * is where the panel starts, so procedural artwork can stay clear of it.
 */
function titlePanel(b: Uint8Array, p: Palette, input: Omit<CoverInput, "seed">): { top: number; parts: string[] } {
  const title = normalizeText(input.title || "") || "Untitled";
  const author = normalizeText(input.author || "");
  const kindLabel = KIND_LABELS[String(input.kind ?? "")] ?? "LIBRARY";

  const lines = wrapLines(title, TITLE_CHARS, TITLE_LINES);
  const longest = lines.length ? Math.max(...lines.map((line) => cps(line).length)) : 0;
  const size = textSize(lines.length, longest);
  const leading = ((size * 118) / 100) | 0;
  const authorSize = 24;
  const pad = 34;
  const bodyHeight = lines.length * leading - (leading - size) + (author ? authorSize + 18 : 0);
  const panelH = bodyHeight + pad * 2;
  const panelTop = COVER_HEIGHT - 56 - panelH;
  const panelX = 48;
  const panelW = COVER_WIDTH - panelX * 2;

  const parts: string[] = [
    `<text x="${panelX}" y="76" fill="${p.ink}" font-family="${SERIF}" font-size="22" letter-spacing="6" opacity="0.88">${kindLabel}</text>`,
    `<rect x="${panelX}" y="92" width="${cps(kindLabel).length * 17}" height="3" fill="${p.accent}" opacity="0.7"/>`,
    `<rect x="${panelX}" y="${panelTop}" width="${panelW}" height="${panelH}" rx="18" fill="${p.panel}" opacity="0.78"/>`,
    `<rect x="${panelX}" y="${panelTop}" width="${panelW}" height="${panelH}" rx="18" fill="none" stroke="${p.faint}" stroke-width="2" opacity="0.38"/>`,
  ];

  let baseline = panelTop + pad + size;
  for (const line of lines) {
    parts.push(
      `<text x="${panelX + pad}" y="${baseline}" fill="${p.ink}" font-family="${SERIF}" font-size="${size}" font-weight="600">${escapeXml(line)}</text>`,
    );
    baseline += leading;
  }
  if (author) {
    const [authorLine = ""] = wrapLines(author, 24, 1);
    parts.push(
      `<text x="${panelX + pad}" y="${baseline + 6}" fill="${p.faint}" font-family="${SERIF}" font-size="${authorSize}" opacity="0.82">${escapeXml(authorLine)}</text>`,
    );
  }

  return { top: panelTop, parts };
}

/**
 * Deterministic cover SVG from precomputed bytes. Pure: no clock, no entropy,
 * no I/O — which is what lets the Python port be pinned to the same output.
 */
export function renderCoverSvg(bytes: Uint8Array, input: Omit<CoverInput, "seed">): string {
  if (bytes.length < 64) throw new Error("cover bytes must hold 64 values");
  const b = bytes;

  const p = palette(b);
  const scheme = b[0] % 5;
  const title = normalizeText(input.title || "") || "Untitled";
  const panel = titlePanel(b, p, input);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${COVER_WIDTH} ${COVER_HEIGHT}" width="${COVER_WIDTH}" height="${COVER_HEIGHT}" role="img" aria-label="${escapeXml(title)}">`,
    `<title>${escapeXml(title)}</title>`,
    ...background(b, p),
    ...artwork(b, p, scheme, panel.top - 24),
    ...panel.parts,
    `</svg>`,
  ].join("\n");
}

/**
 * AI cover art: the model's image alone, no lettering — the shelf and the work
 * page already carry the title beside the art, and a drawn panel only covered
 * it. The object keeps the `covers/{slug}.svg` key layout, so the UI, CLI and
 * cleanup rules are unchanged. `mime` is the format the model answered (JPEG
 * or PNG); the square image is cropped to the 2:3 cover by `slice`. The SVG
 * `<title>` is invisible accessibility metadata, not lettering.
 */
export function renderAiCoverSvg(imageBase64: string, mime: string, title: string): string {
  const label = normalizeText(title || "") || "Untitled";
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${COVER_WIDTH} ${COVER_HEIGHT}" width="${COVER_WIDTH}" height="${COVER_HEIGHT}" role="img" aria-label="${escapeXml(label)}">`,
    `<title>${escapeXml(label)}</title>`,
    `<image x="0" y="0" width="${COVER_WIDTH}" height="${COVER_HEIGHT}" preserveAspectRatio="xMidYMid slice" href="data:${mime};base64,${imageBase64}"/>`,
    `</svg>`,
  ].join("\n");
}

/** One-call helper for callers that only have a seed string. */
export async function generateCoverSvg(input: CoverInput): Promise<string> {
  return renderCoverSvg(await coverBytes(input.seed), input);
}
