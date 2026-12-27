/**
 * Theme *following*: what gets stored, and what paints while nothing is stored.
 *
 * `prefs.theme` is null until the reader picks one ("Auto"), so the device
 * decides and app.js's `prefers-color-scheme` listener keeps repainting. An
 * explicit pick stores the string and ends the follow; Auto stores null again.
 * A set schedule outranks both (the window arithmetic itself is in
 * theme-schedule.test.js).
 *
 * jsdom only — no app.js boot. The listener's body is exercised through
 * `applyTheme(resolveTheme(prefs))`, which is exactly what it calls.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM(
  `<!doctype html><html><head><title>Library</title></head><body><div id="app"></div><div id="toast-region"></div></body></html>`,
  { url: "https://library.test/", pretendToBeVisual: true },
);

globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.location = dom.window.location;
globalThis.history = dom.window.history;
globalThis.localStorage = dom.window.localStorage;
// Every assertion in this file reads the English chrome, so pin the UI
// locale before any view module is imported. i18n reads its choice at
// import time; production defaults to Simplified Chinese.
globalThis.localStorage.setItem("library.locale.v1", JSON.stringify("en"));
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

/** The device's own dark-mode setting; the tests flip this instead of the OS. */
let systemDark = false;
// Answered per query: the dark-scheme one is the interesting one, and
// `(prefers-reduced-motion)`/`(display-mode)` stay honestly unmatched.
dom.window.matchMedia = (query) => ({
  matches: query === "(prefers-color-scheme: dark)" ? systemDark : false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});
dom.window.scrollTo = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const WORK = {
  id: 7,
  slug: "demo",
  title: "Demo Novel",
  author: "A. Writer",
  kind: "novel",
  status: "completed",
  summary: "A demo.",
  coverUrl: null,
  wordCountTotal: 800,
  chapterCount: 2,
  tags: ["fantasy"],
  favorite: false,
  lang: null,
  origin: "web",
  sourceUrl: null,
  sourceAdapter: null,
  lastFollowAt: null,
  followError: null,
  progress: {
    workId: 7,
    chapterId: 70,
    chapterSlug: "001-start",
    chapterTitle: "Start",
    paragraphIndex: 0,
    scrollRatio: 0.25,
    updatedAt: new Date().toISOString(),
  },
};

const CHAPTER = {
  work: { id: 7, slug: "demo", title: "Demo Novel", kind: "novel" },
  chapter: {
    id: 70,
    slug: "001-start",
    title: "Start",
    volumeNum: 1,
    volumeLabel: null,
    chapterNumber: 1,
    activeVersionId: 700,
  },
  version: {
    id: 700,
    versionNum: 1,
    contentHash: "abc123",
    storageMode: "inline",
    wordCount: 24,
    createdAt: new Date().toISOString(),
    sourceFilename: "001-start.md",
  },
  body: "# Start\n\nFirst paragraph with a distinctive phrase.\n\nSecond paragraph.",
  prev: null,
  next: { slug: "002-next", title: "Next" },
  bookmarks: [],
};

function mockFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  const pathname = new URL(url, "https://library.test").pathname;
  const respond = (data, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));

  if (pathname === "/api/works/demo" && (!init.method || init.method === "GET")) {
    return respond({
      work: WORK,
      tags: ["fantasy"],
      tagDetails: [],
      collections: [],
      chapters: [
        { id: 70, slug: "001-start", title: "Start", volumeNum: 1, volumeLabel: null, chapterNumber: 1, wordCount: 24, updatedAt: WORK.progress.updatedAt },
        { id: 71, slug: "002-next", title: "Next", volumeNum: 1, volumeLabel: null, chapterNumber: 2, wordCount: 24, updatedAt: WORK.progress.updatedAt },
      ],
      progress: WORK.progress,
      bookmarkCount: 0,
    });
  }
  if (pathname === "/api/works/demo/chapters/001-start") return respond(CHAPTER);
  // The reader prefetches the next chapter into the offline cache.
  if (pathname === "/api/works/demo/chapters/002-next") {
    return respond({
      ...CHAPTER,
      chapter: { ...CHAPTER.chapter, id: 71, slug: "002-next", title: "Next", chapterNumber: 2 },
      prev: { slug: "001-start", title: "Start" },
      next: null,
    });
  }
  if (pathname === "/api/works/demo/bookmarks") return respond({ items: [] });
  if (pathname === "/api/works/demo/favorite" && init.method === "PUT") {
    return respond({ ok: true, slug: "demo", favorite: JSON.parse(init.body).favorite });
  }
  if (pathname.startsWith("/api/progress/7")) return respond({ ok: true, updatedAt: new Date().toISOString() });
  return respond({ error: { code: "not_found", message: `unmocked ${pathname}` } }, 404);
}

globalThis.fetch = mockFetch;

// Imported after the globals exist: these modules read `window` at import time.
const { applyPrefs, applyTheme, loadPrefs, resolveTheme, savePrefs, systemTheme } = await import(
  "../../src/ui/lib/prefs.js"
);
const { renderReader } = await import("../../src/ui/views/reader.js");

function waitFor(predicate, timeout = 3000, label = "condition") {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        if (predicate()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start > timeout) return reject(new Error(`timeout waiting for UI: ${label}`));
      setTimeout(tick, 15);
    };
    tick();
  });
}

/** `HH:MM` on the device clock, `minutes` from now (negative is earlier). */
const clockOffset = (minutes) => {
  const d = new Date(Date.now() + minutes * 60_000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** `at(23, 0)` is 23:00 on a fixed date, for the schedule cases. */
const at = (hours, minutes) => new Date(2026, 0, 15, hours, minutes, 0);

/** What `loadPrefs` actually wrote to storage, not what it handed back. */
const stored = (key = "theme") => JSON.parse(localStorage.getItem("library.prefs.v2"))[key];

/** Renders the reader and opens the Display sheet, saving for real. */
async function openDisplaySheet(prefs) {
  const cleanup = await renderReader(document.querySelector("#app"), {
    slug: "demo",
    chapter: "001-start",
    prefs,
    savePrefs,
  });
  await waitFor(() => document.querySelector('.reader-topbar button[aria-label="Reading settings"]'), 3000, "topbar");
  document
    .querySelector('.reader-topbar button[aria-label="Reading settings"]')
    .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await waitFor(() => document.querySelector(".drawer-sheet .theme-swatch"), 3000, "theme grid");
  return cleanup;
}

const swatch = (label) =>
  [...document.querySelectorAll(".drawer-sheet .theme-swatch")].find((node) => node.textContent === label);
const press = (label) => swatch(label)?.getAttribute("aria-pressed");
const click = (node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

test("fresh prefs store no theme and persist that null, so the OS can be followed", () => {
  localStorage.clear();
  systemDark = false;
  const prefs = loadPrefs();
  assert.equal(prefs.theme, null, "nothing was picked, so nothing is invented");
  assert.equal(stored(), null, "that null is what lands in storage on first run");
  assert.equal(systemTheme(), "light", "and the device is what answers for it");

  // A stored pick is kept verbatim: normalization only rejects what nobody chose.
  savePrefs({ ...prefs, theme: "oled" });
  assert.equal(loadPrefs().theme, "oled");
  assert.equal(stored(), "oled");

  // A junk stored theme is "no choice" — again, not a resolved one. Prefs are
  // normalized on read, so the clean value reaches storage on the next save.
  savePrefs({ ...prefs, theme: "midnight" });
  assert.equal(loadPrefs().theme, null);
  savePrefs(loadPrefs());
  assert.equal(stored(), null, "the junk value is not echoed back to storage");

  // Re-reading a stored null keeps it null: normalization is not lossy here.
  assert.equal(loadPrefs().theme, null);
  localStorage.clear();
});

test("applyTheme(null) paints the device theme; a picked one is painted as itself", () => {
  systemDark = true;
  applyTheme(null);
  assert.equal(document.documentElement.dataset.theme, "dark", "null means the matchMedia answer");
  assert.equal(document.documentElement.style.colorScheme, "dark");
  assert.equal(
    document.querySelector('meta[name="theme-color"]:not([media])')?.getAttribute("content"),
    "#16171a",
    "the status-bar colour follows the theme that painted",
  );

  systemDark = false;
  applyTheme(undefined);
  assert.equal(document.documentElement.dataset.theme, "light", "undefined is Auto too");
  assert.equal(document.documentElement.style.colorScheme, "light");

  // A concrete theme wins whichever way the device is set.
  systemDark = true;
  applyTheme("sepia");
  assert.equal(document.documentElement.dataset.theme, "sepia");
  assert.equal(document.documentElement.style.colorScheme, "light", "sepia is a light page");
  applyTheme("oled");
  assert.equal(document.documentElement.dataset.theme, "oled");
  assert.equal(document.documentElement.style.colorScheme, "dark");
});

test("boot paints the device theme, and repainting the theme alone leaves the bucket alone", () => {
  localStorage.clear();
  systemDark = false;
  const prefs = loadPrefs();
  applyPrefs(prefs, "ja");
  assert.equal(document.documentElement.dataset.theme, "light", "boot renders the system theme");
  assert.equal(document.documentElement.dataset.script, "ja");

  // The body of app.js's system-theme listener. It must not reset the reader's
  // script bucket mid-read, which is why it applies the theme and nothing else.
  systemDark = true;
  applyTheme(resolveTheme(prefs));
  assert.equal(document.documentElement.dataset.theme, "dark", "the flip repaints");
  assert.equal(document.documentElement.dataset.script, "ja", "and touches nothing else");
  assert.equal(document.documentElement.dataset.typeface, "serif", "the typeface survives too");
  localStorage.clear();
});

test("resolveTheme: a schedule outranks Auto, and Auto stays an unresolved null", () => {
  const prefs = { theme: null, themeSchedule: { start: "19:00", end: "07:00" } };
  assert.equal(resolveTheme(prefs, at(23, 0)), "dark", "the schedule wins over nothing chosen");
  assert.equal(resolveTheme(prefs, at(12, 0)), "light", "outside the window it is light, not the device");
  assert.equal(resolveTheme({ theme: null, themeSchedule: null }, at(23, 0)), null, "Auto resolves to null");
  assert.equal(resolveTheme({ theme: "sepia", themeSchedule: null }, at(23, 0)), "sepia");
});

test("v1 migration keeps a legacy theme, and has none of its own otherwise", () => {
  localStorage.clear();
  localStorage.setItem(
    "library.prefs.v1",
    JSON.stringify({ theme: "sepia", fontFamily: "sans", fontSize: 21, lineHeight: 1.9, measure: 40, view: "list" }),
  );
  const prefs = loadPrefs();
  assert.equal(prefs.theme, "sepia", "a v1 pick survives the migration");
  assert.equal(stored(), "sepia", "and is what v2 stores");
  assert.equal(prefs.typography.buckets.ja.size, 21, "the rest of v1 still migrates");

  // A v1 blob that never named a theme (typography only) arrives on Auto.
  localStorage.clear();
  localStorage.setItem("library.prefs.v1", JSON.stringify({ fontSize: 20, view: "list" }));
  assert.equal(loadPrefs().theme, null, "no legacy theme means nothing was chosen");
  localStorage.clear();
});

test("reader sheet: Auto leads the grid, a pick stops the follow, Auto resumes it", async () => {
  localStorage.clear();
  systemDark = false;
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  applyPrefs(prefs);
  const cleanup = await openDisplaySheet(prefs);
  try {
    assert.deepEqual(
      [...document.querySelectorAll(".drawer-sheet .theme-swatch")].map((node) => node.textContent),
      ["Auto", "Light", "Sepia", "Dark", "OLED"],
      "Auto is the first choice, ahead of the four concrete swatches",
    );
    assert.match(
      swatch("Auto").querySelector(".sw").getAttribute("style"),
      /linear-gradient\(135deg,\s*#f7f4ee 50%,\s*#16171a 50%\)/,
      "Auto is two-tone so it cannot read as a fifth light theme",
    );

    // Fresh device: Auto is the pressed one, and no swatch claims the resolved theme.
    assert.equal(press("Auto"), "true", "Auto is pressed while nothing is chosen");
    assert.equal(press("Light"), "false", "the resolved light theme is not stored as a pick");
    assert.equal(press("Dark"), "false");
    assert.equal(document.documentElement.dataset.theme, "light");

    // The device goes dark with no explicit pick: the listener repaints.
    systemDark = true;
    applyTheme(resolveTheme(prefs));
    assert.equal(document.documentElement.dataset.theme, "dark", "a fresh device follows the OS live");
    assert.equal(press("Auto"), "true", "and the sheet still says Auto");

    // An explicit pick persists the string and ends the follow.
    click(swatch("Dark"));
    assert.equal(prefs.theme, "dark");
    assert.equal(stored(), "dark", "the pick is saved, not just remembered in memory");
    assert.equal(press("Auto"), "false");
    assert.equal(press("Dark"), "true");
    assert.equal(document.documentElement.dataset.theme, "dark");
    systemDark = false;
    applyTheme(resolveTheme(prefs));
    assert.equal(document.documentElement.dataset.theme, "dark", "the OS no longer overrides a pick");

    // Auto is the way back: it persists null, not the theme that just painted.
    click(swatch("Auto"));
    assert.equal(prefs.theme, null);
    assert.equal(stored(), null, "Auto stores null, so the follow re-arms");
    assert.equal(press("Auto"), "true");
    assert.equal(press("Dark"), "false", "the concrete swatch re-renders as unpressed");
    assert.equal(document.documentElement.dataset.theme, "light", "the page went back to the OS");

    // The concrete swatches still behave exactly as they did, OLED included.
    click(swatch("OLED"));
    assert.equal(stored(), "oled");
    assert.equal(document.documentElement.dataset.theme, "oled");
    assert.equal(press("Auto"), "false");
  } finally {
    cleanup?.();
    localStorage.clear();
  }
});

test("reader sheet: Auto leaves an armed schedule alone, and the schedule still wins", async () => {
  localStorage.clear();
  systemDark = false;
  document.body.innerHTML = `<div id="app"></div><div id="toast-region"></div>`;
  const prefs = loadPrefs();
  prefs.themeSchedule = { start: "19:00", end: "07:00" };
  const cleanup = await openDisplaySheet(prefs);
  try {
    const toggle = () => document.querySelector('.drawer-sheet button[aria-label="Dark mode schedule"]');

    assert.equal(toggle().getAttribute("aria-pressed"), "true");
    assert.equal(press("Auto"), "true", "no theme was ever picked under the schedule");

    // Auto means "hand it back to the OS", not "turn my schedule off".
    click(swatch("Auto"));
    assert.equal(prefs.theme, null);
    assert.deepEqual(prefs.themeSchedule, { start: "19:00", end: "07:00" }, "the window survives clicking Auto");
    assert.deepEqual(stored("themeSchedule"), { start: "19:00", end: "07:00" }, "and stays saved");
    assert.equal(toggle().getAttribute("aria-pressed"), "true", "the row still says on");

    // A window covering now paints dark over Auto: the schedule still outranks all.
    prefs.themeSchedule = { start: clockOffset(-60), end: clockOffset(60) };
    savePrefs(prefs);
    applyPrefs(loadPrefs());
    assert.equal(document.documentElement.dataset.theme, "dark", "a set schedule wins over everything");

    // A concrete pick hands control back, exactly as before.
    click(swatch("Sepia"));
    assert.equal(prefs.themeSchedule, null, "choosing a theme still turns the schedule off");
    assert.equal(prefs.theme, "sepia");
    assert.equal(document.documentElement.dataset.theme, "sepia");
    assert.equal(toggle().getAttribute("aria-pressed"), "false");
  } finally {
    cleanup?.();
    localStorage.clear();
  }
});
