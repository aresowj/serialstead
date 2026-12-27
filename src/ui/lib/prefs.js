/**
 * Reader preferences, persisted to localStorage and applied as CSS variables.
 *
 * v2 adds per-script typography buckets: an 18px/1.8 Japanese novel and a
 * 17px/1.6 English essay remember their own size, line height, typeface and
 * first-line indent. v1 had one global set, which is migrated on first read by
 * seeding every bucket (so a device that picked 20px sans keeps 20px sans).
 */

import { store } from "./dom.js";
import { normalizeThemeSchedule, scheduledTheme } from "./theme-schedule.js";

const KEY = "library.prefs.v2";
const LEGACY_KEY = "library.prefs.v1";

export const THEMES = ["light", "sepia", "dark", "oled"];
// Theme names are UI copy and live in the locale dictionaries
// (`reader.theme-light` …); the reader reads them with `t()`.
export const SCRIPT_BUCKETS = ["latin", "zh-Hans", "zh-Hant", "ja"];
export const INDENTS = ["0", "1em", "2em"];
// `song` and `laosong` are CJK-only choices: local Song faces first instead of
// the Noto webfont (`serif`), and the older Song/Mincho cuts respectively.
export const TYPEFACES = ["serif", "sans", "song", "laosong"];
const LATIN_TYPEFACES = ["serif", "sans"];

export const DEFAULT_BUCKETS = {
  latin: { family: "serif", size: 18, lineHeight: 1.65, indent: "0" },
  "zh-Hans": { family: "serif", size: 18, lineHeight: 1.75, indent: "2em" },
  "zh-Hant": { family: "serif", size: 18, lineHeight: 1.75, indent: "2em" },
  ja: { family: "serif", size: 18, lineHeight: 1.8, indent: "1em" },
};

const DEFAULTS = {
  theme: null, // null => follow system on first run
  // Optional `{start, end}` HH:MM window; absent or null means scheduled dark
  // mode is off and `theme` rules (see lib/theme-schedule.js).
  themeSchedule: null,
  view: "grid",
  measure: 34,
  typography: {
    script: "auto", // auto | latin | zh-Hans | zh-Hant | ja
    webFonts: true,
    buckets: DEFAULT_BUCKETS,
  },
};

export function loadPrefs() {
  const saved = store.get(KEY, null);
  const prefs = saved ? normalizePrefs(saved) : migrateV1(store.get(LEGACY_KEY, null));
  // Seed v2 on the first read (including the v1 migration) and leave the v1
  // blob in place: harmless, and makes a downgrade non-destructive.
  if (!saved) savePrefs(prefs);
  return prefs;
}

function migrateV1(v1) {
  const legacy = v1 && typeof v1 === "object" ? v1 : null;
  const buckets = {};
  for (const script of SCRIPT_BUCKETS) {
    const fallback = DEFAULT_BUCKETS[script];
    buckets[script] = legacy
      ? {
          ...fallback,
          family: ["serif", "sans"].includes(legacy.fontFamily) ? legacy.fontFamily : fallback.family,
          size: clamp(Number(legacy.fontSize) || fallback.size, 14, 28),
          lineHeight: clamp(Number(legacy.lineHeight) || fallback.lineHeight, 1.3, 2.2),
        }
      : { ...fallback };
  }
  return normalizePrefs({
    ...DEFAULTS,
    theme: legacy?.theme,
    view: legacy?.view,
    measure: legacy?.measure,
    typography: { ...DEFAULTS.typography, buckets },
  });
}

function normalizeBucket(raw, fallback, script) {
  const source = raw && typeof raw === "object" ? raw : {};
  const allowed = script === "latin" ? LATIN_TYPEFACES : TYPEFACES;
  return {
    family: allowed.includes(source.family) ? source.family : fallback.family,
    size: clamp(Number(source.size) || fallback.size, 14, 28),
    lineHeight: Math.round(clamp(Number(source.lineHeight) || fallback.lineHeight, 1.3, 2.2) * 100) / 100,
    indent: INDENTS.includes(source.indent) ? source.indent : fallback.indent,
  };
}

function normalizePrefs(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const typography = source.typography && typeof source.typography === "object" ? source.typography : {};
  const buckets = {};
  for (const script of SCRIPT_BUCKETS) {
    buckets[script] = normalizeBucket(typography.buckets?.[script], DEFAULT_BUCKETS[script], script);
  }
  return {
    // `null` is stored, not resolved away: it is the "follow the system" state,
    // and overwriting it here would erase the only signal the system-theme
    // listener in app.js has that nobody picked a theme yet.
    theme: THEMES.includes(source.theme) ? source.theme : null,
    themeSchedule: normalizeThemeSchedule(source.themeSchedule),
    view: ["grid", "list"].includes(source.view) ? source.view : "grid",
    measure: clamp(Number(source.measure) || DEFAULTS.measure, 24, 52),
    typography: {
      script: ["auto", "latin", ...SCRIPT_BUCKETS.filter((s) => s !== "latin")].includes(typography.script)
        ? typography.script
        : "auto",
      webFonts: typography.webFonts !== false,
      buckets,
    },
  };
}

export function savePrefs(prefs) {
  store.set(KEY, prefs);
}

export function systemTheme() {
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * Paints a theme. A null/undefined argument means nothing was picked, and the
 * device's own `prefers-color-scheme` decides — so every caller (app.js boot,
 * the reader sheet, the system-theme listener) renders the right thing without
 * having to know whether the user chose.
 */
export function applyTheme(theme) {
  const chosen = theme ?? systemTheme();
  const root = document.documentElement;
  root.dataset.theme = chosen;
  root.style.colorScheme = chosen === "dark" || chosen === "oled" ? "dark" : "light";
  // Keep the iOS status bar / chrome colour in sync.
  const meta = document.querySelector('meta[name="theme-color"]:not([media])');
  const color = chosen === "oled" ? "#000000" : chosen === "dark" ? "#16171a" : chosen === "sepia" ? "#f2e8d5" : "#f7f4ee";
  if (meta) meta.setAttribute("content", color);
  else {
    const m = document.createElement("meta");
    m.name = "theme-color";
    m.content = color;
    document.head.append(m);
  }
}

/** The theme to show right now: a schedule wins over the stored theme. */
export function resolveTheme(prefs, now = new Date()) {
  return scheduledTheme(prefs?.themeSchedule, now) ?? prefs?.theme ?? null;
}

/** The bucket a resolved script reads from (`latin` when unknown). */
export function typographyFor(prefs, script) {
  const key = SCRIPT_BUCKETS.includes(script) ? script : "latin";
  const bucket = prefs?.typography?.buckets?.[key] ?? DEFAULT_BUCKETS[key];
  return { key, bucket };
}

export function activeBucket(prefs, script) {
  return typographyFor(prefs, script).bucket;
}

/**
 * Sets numbers only on <html>; the font stacks live in CSS keyed off
 * `[data-script]` and `[data-typeface]`, so there is one source of truth.
 *
 * `<html lang>` is deliberately **not** touched here: it belongs to the
 * interface locale (`lib/i18n.js`), which is a different axis. The reading
 * script's own language is carried by the `<article lang>` the reader builds,
 * so line-breaking, hyphenation and a screen reader all still see it for the
 * body, while the chrome stays in the UI language.
 */
export function applyReadingPrefs(prefs, script = "latin") {
  const root = document.documentElement;
  const { key, bucket } = typographyFor(prefs, script);
  root.dataset.script = key;
  root.dataset.typeface = bucket.family;
  root.style.setProperty("--reader-size", `${bucket.size}px`);
  root.style.setProperty("--reader-line", String(bucket.lineHeight));
  root.style.setProperty("--reader-indent", bucket.indent);
  root.style.setProperty("--measure", `${prefs.measure}rem`);
}

export function applyPrefs(prefs, script = "latin") {
  applyTheme(resolveTheme(prefs));
  applyReadingPrefs(prefs, script);
}

export function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}
