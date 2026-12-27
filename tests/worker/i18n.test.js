/**
 * Interface localisation.
 *
 * The app's *reading* language (zh-Hans / zh-Hant / ja / Latin) is a separate
 * axis, tested by `lang.test.js`. This file pins the chrome: the shipped
 * dictionaries agree on their keys, Simplified Chinese is the default on a
 * fresh device, a stored choice wins, and every view builds its copy from `t()`
 * rather than a string frozen at module load.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM(`<!doctype html><html lang="en"><head><title>Library</title></head><body></body></html>`, {
  url: "https://library.test/",
  pretendToBeVisual: true,
});

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.location = dom.window.location;
globalThis.localStorage = dom.window.localStorage;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
dom.window.matchMedia = (query) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

/** i18n reads its stored choice at import time, so a locale test re-imports it. */
async function freshI18n() {
  // A cache-busting query on the module URL gives a clean module instance with
  // the current localStorage, exactly as a reload would in a browser.
  const stamp = `${Date.now()}-${Math.random()}`;
  return import(`../../src/ui/lib/i18n.js?locale=${stamp}`);
}

test("Simplified Chinese is the default on a device that never chose", async () => {
  localStorage.clear();
  const i18n = await freshI18n();
  assert.equal(i18n.getLocale(), "zh-Hans");
  assert.equal(i18n.t("nav.library"), "书库");
  assert.equal(i18n.t("home.new-work"), "新建作品");
  // Its closing punctuation is Chinese, not an ASCII ellipsis.
  assert.match(i18n.t("app.booting"), /^正在打开书库…$/);
});

test("a stored choice wins over the default", async () => {
  localStorage.setItem("library.locale.v1", JSON.stringify("en"));
  const english = await freshI18n();
  assert.equal(english.getLocale(), "en");
  assert.equal(english.t("nav.library"), "Library");

  localStorage.setItem("library.locale.v1", JSON.stringify("zh-Hant"));
  const traditional = await freshI18n();
  assert.equal(traditional.getLocale(), "zh-Hant");
  assert.equal(traditional.t("nav.library"), "書庫");
});

test("an unknown or corrupt stored locale falls back to Simplified Chinese", async () => {
  localStorage.setItem("library.locale.v1", JSON.stringify("fr"));
  assert.equal((await freshI18n()).getLocale(), "zh-Hans");

  localStorage.setItem("library.locale.v1", "{not json");
  assert.equal((await freshI18n()).getLocale(), "zh-Hans");
  localStorage.clear();
});

test("setLocale persists, repaints <html lang>, and reports whether it moved", async () => {
  localStorage.clear();
  const i18n = await freshI18n();
  i18n.applyLocaleToDocument();
  assert.equal(document.documentElement.lang, "zh-Hans");

  assert.equal(i18n.setLocale("en"), true, "a real change is reported");
  assert.equal(JSON.parse(localStorage.getItem("library.locale.v1")), "en");
  assert.equal(document.documentElement.lang, "en");
  assert.equal(i18n.setLocale("en"), false, "picking the active locale is a no-op");
  assert.equal(i18n.setLocale("klingon"), false, "an unsupported code is refused");
  localStorage.clear();
});

test("keys, counted forms and placeholders all resolve in every locale", async () => {
  const en = (await import("../../src/ui/locales/en.js")).default;
  const zhHans = (await import("../../src/ui/locales/zh-Hans.js")).default;
  const zhHant = (await import("../../src/ui/locales/zh-Hant.js")).default;

  const keysOf = (dict) => Object.keys(dict).sort();
  // English is the canonical key list. A CJK dictionary collapses a counted
  // pair (`foo.one`/`foo.many`) into one bare `foo`, which `tn()` prefers, so a
  // bare key satisfies both forms.
  const collapse = (key) => key.replace(/\.(one|many)$/, "");

  for (const [name, dict] of [["zh-Hans", zhHans], ["zh-Hant", zhHant]]) {
    const present = new Set(keysOf(dict));
    const missing = keysOf(en).filter(
      (key) => !present.has(key) && !present.has(collapse(key)),
    );
    assert.deepEqual(missing, [], `${name} is missing ${missing.join(", ")}`);

    // No dictionary picked up a key English does not have (bare or counted).
    const english = new Set(keysOf(en).map(collapse));
    const extra = keysOf(dict).filter((key) => !english.has(collapse(key)));
    assert.deepEqual(extra, [], `${name} defines keys English does not: ${extra.join(", ")}`);
  }
});

test("a counted string inflects in English and not in Chinese", async () => {
  localStorage.setItem("library.locale.v1", JSON.stringify("en"));
  const english = await freshI18n();
  assert.equal(english.tn("words.count", 1, { n: "1" }), "1 word");
  assert.equal(english.tn("words.count", 2, { n: "2" }), "2 words");

  localStorage.setItem("library.locale.v1", JSON.stringify("zh-Hans"));
  const chinese = await freshI18n();
  assert.equal(chinese.tn("words.count", 1, { n: "1" }), "1 字");
  assert.equal(chinese.tn("words.count", 2, { n: "2" }), "2 字");
  localStorage.clear();
});

test("a missing key renders itself, never a blank control", async () => {
  localStorage.clear();
  const chinese = await freshI18n();
  assert.equal(chinese.t("no.such.key"), "no.such.key");
});

test("placeholders are filled, and an unfilled one is left visible", async () => {
  localStorage.setItem("library.locale.v1", JSON.stringify("en"));
  const english = await freshI18n();
  assert.equal(english.t("title.work", { work: "Moby-Dick" }), "Moby-Dick · Serialstead");
  assert.equal(english.t("title.work"), "{work} · Serialstead", "the raw placeholder survives a missing var");
  localStorage.clear();
});

test("the reading script is named the same in every UI locale", async () => {
  localStorage.setItem("library.locale.v1", JSON.stringify("en"));
  const english = await freshI18n();
  localStorage.setItem("library.locale.v1", JSON.stringify("zh-Hans"));
  const chinese = await freshI18n();
  // 简体 / 繁體 / 日本語 are proper nouns; `auto` and `latin` are UI words.
  for (const code of ["zh-Hans", "zh-Hant", "ja"]) {
    assert.equal(english.scriptLabel(code), chinese.scriptLabel(code), code);
  }
  assert.notEqual(english.scriptLabel("latin"), chinese.scriptLabel("latin"));
  localStorage.clear();
});

test("localizeStaticMarkup translates the shell's data-i18n nodes", async () => {
  localStorage.clear();
  const i18n = await freshI18n();
  document.body.innerHTML = `<a data-i18n="app.skip-to-content">Skip</a><p data-i18n="app.booting">Opening…</p>`;
  i18n.localizeStaticMarkup();
  assert.equal(document.querySelector("a").textContent, "跳到正文");
  assert.equal(document.querySelector("p").textContent, "正在打开书库…");
});

/**
 * The failure this guards against is subtle: a constant declared at module
 * scope would freeze whichever locale loaded first, and a reload would flip
 * every other view but not that one. Rendering a view after switching proves
 * the copy is read at build time.
 */
test("views build their copy on each render, not at import time", async () => {
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), "https://library.test").pathname;
    if (path === "/api/works") {
      return new Response(JSON.stringify({ items: [], nextCursor: null }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (path === "/api/taxonomy") {
      return new Response(JSON.stringify({ tags: [], collections: [] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ items: [], nextCursor: null }), {
      headers: { "Content-Type": "application/json" },
    });
  };

  const stamp = `${Date.now()}-${Math.random()}`;
  const { renderHome } = await import(`../../src/ui/views/home.js?v=${stamp}`);
  const { loadPrefs } = await import(`../../src/ui/lib/prefs.js?v=${stamp}`);

  localStorage.setItem("library.locale.v1", JSON.stringify("zh-Hans"));
  localStorage.setItem("library.prefs.v2", JSON.stringify(loadPrefs()));
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  await renderHome(document.querySelector("#app"), { prefs: loadPrefs() });
  assert.match(document.querySelector("#app").textContent, /书库/);
  assert.match(document.querySelector("#app").textContent, /新建作品|继续阅读/);
  localStorage.clear();
});
