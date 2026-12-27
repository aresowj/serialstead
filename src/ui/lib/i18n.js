/**
 * Interface language for the app shell — English (default), Simplified
 * Chinese and Traditional Chinese.
 *
 * This file holds the keys, not the copy. The copy lives in `locales/*.js` and
 * every key here exists in all three, so switching the language never leaves a
 * blank control. `t()` falls through to English for a key a locale omits, and
 * returns the key itself for one nobody defines, so a missing string is
 * visible in the page rather than silently empty.
 *
 * The reading language of a work is a different axis: that is `lib/lang.js`
 * (zh-Hans / zh-Hant / ja / Latin) and it drives typography, not chrome.
 */

import { store } from "./store.js";
import { isDemo } from "./demo.js";
import en from "../locales/en.js";
import zhHans from "../locales/zh-Hans.js";
import zhHant from "../locales/zh-Hant.js";

/** The shipped locales, in the order the picker shows them. */
export const LOCALES = ["zh-Hans", "zh-Hant", "en"];

/**
 * The language a fresh device speaks. Simplified Chinese is the default for
 * this library; English and Traditional remain one tap away in the display
 * sheet (`reader.js`), and a stored choice always wins.
 */
export const DEFAULT_LOCALE = "zh-Hans";

/** Every language is named in that language, never translated. */
export const LOCALE_LABELS = {
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
  en: "English",
};

/** The short forms the display sheet's segmented control shows. */
export const LOCALE_SHORT = { "zh-Hans": "简", "zh-Hant": "繁", en: "EN" };

const HTML_LANG = { "zh-Hans": "zh-Hans", "zh-Hant": "zh-Hant", en: "en" };

const KEY = "library.locale.v1";

const DICTS = { "zh-Hans": zhHans, "zh-Hant": zhHant, en };

const FALLBACK = en;

let locale = readLocale();

function readLocale() {
  const saved = store.get(KEY, null);
  return LOCALES.includes(saved) ? saved : isDemo() ? "en" : DEFAULT_LOCALE;
}

/** The locale in use right now. */
export function getLocale() {
  return locale;
}

/**
 * Switch the interface language and persist it. Returns true when the value
 * changed, so a caller knows whether the page it is on has to repaint.
 */
export function setLocale(next) {
  if (!LOCALES.includes(next) || next === locale) return false;
  locale = next;
  store.set(KEY, next);
  applyLocaleToDocument();
  return true;
}

/** Mirrors the UI locale onto <html lang>, which CSS and screen readers read. */
export function applyLocaleToDocument() {
  document.documentElement.lang = htmlLang();
}

/**
 * Translates the `data-i18n="key"` nodes `index.html` ships, so the skip link
 * and the boot line are in the stored language at first paint, before the
 * router has rendered a view. Anything the views build calls `t()` directly.
 */
export function localizeStaticMarkup(root = document) {
  for (const node of root.querySelectorAll("[data-i18n]")) {
    const key = node.dataset.i18n;
    if (key) node.textContent = t(key);
  }
}

/** The BCP-47 tag for a locale, used for `<html lang>`. */
function htmlLang(code = locale) {
  return HTML_LANG[code] ?? HTML_LANG[DEFAULT_LOCALE];
}

/**
 * The copy for a key, with `{name}` placeholders filled from `vars`. Counted
 * strings use `tn()` instead: `key.one` / `key.many` for English, one bare key
 * for the CJK locales.
 */
export function t(key, vars) {
  return interpolate(lookup(key), vars);
}

/**
 * A counted string. `{n}` is the number, always filled. English inflects, so
 * it defines `key.one` and `key.many`; a locale that does not inflect (Chinese)
 * may define the bare `key`, and the bare key must win over the *English*
 * plural form or a Chinese page would count in English.
 */
export function tn(key, count, vars) {
  const form = Number(count) === 1 ? `${key}.one` : `${key}.many`;
  const dict = DICTS[locale] ?? {};
  const text =
    dict[form] ?? dict[key]
    ?? FALLBACK[form] ?? FALLBACK[key]
    ?? key;
  return interpolate(text, { n: count, ...vars });
}

function lookup(key) {
  const dict = DICTS[locale] ?? {};
  return dict[key] ?? FALLBACK[key] ?? key;
}

function interpolate(text, vars) {
  if (!vars) return text;
  return String(text).replace(/\{(\w+)\}/g, (match, name) =>
    vars[name] === undefined || vars[name] === null ? match : String(vars[name]));
}

/**
 * The label for a reading script in a language picker. `简体` / `繁體` /
 * `日本語` are proper nouns shown the same in every UI language; `auto` and
 * `latin` are interface words and follow the locale.
 */
export function scriptLabel(code) {
  if (code === "zh-Hans") return "简体";
  if (code === "zh-Hant") return "繁體";
  if (code === "ja") return "日本語";
  return code === "latin" ? t("script.latin") : t("script.auto");
}
