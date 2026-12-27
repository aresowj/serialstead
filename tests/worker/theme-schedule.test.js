/**
 * Scheduled dark mode: the window arithmetic and the stored form.
 *
 * `src/ui/lib/theme-schedule.js` is deliberately DOM-free, so it is unit-tested
 * directly here with an explicit clock (the window is wall-clock time in the
 * device's own zone, so a fixed local Date is deterministic in any CI zone).
 * The `prefs.js` half — does a schedule survive the localStorage round-trip,
 * and does it outrank the stored theme — is tested below, because that is where
 * the module is wired in. The settings row that edits it is in ui.test.js.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

// prefs.js persists through localStorage and reads the system theme off
// window.matchMedia, exactly as the page does.
const dom = new JSDOM(`<!doctype html><html><head></head><body></body></html>`, { url: "https://library.test/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
// Every assertion in this file reads the English chrome, so pin the UI
// locale before any view module is imported. i18n reads its choice at
// import time; production defaults to Simplified Chinese.
globalThis.localStorage.setItem("library.locale.v1", JSON.stringify("en"));

const {
  DEFAULT_THEME_SCHEDULE,
  inScheduleWindow,
  normalizeThemeSchedule,
  scheduledTheme,
} = await import("../../src/ui/lib/theme-schedule.js");
const { loadPrefs, resolveTheme, savePrefs } = await import("../../src/ui/lib/prefs.js");

/** A local wall-clock time on a fixed day: `at(19, 30)` is 19:30. */
const at = (hour, minute = 0) => new Date(2026, 0, 15, hour, minute, 0, 0);

test("normalizeThemeSchedule accepts a clock pair and canonicalizes it to HH:MM", () => {
  assert.deepEqual(normalizeThemeSchedule({ start: "19:00", end: "07:00" }), { start: "19:00", end: "07:00" });
  assert.deepEqual(normalizeThemeSchedule({ start: "9:05", end: "7:00" }), { start: "09:05", end: "07:00" });
  assert.deepEqual(normalizeThemeSchedule({ start: "0:00", end: "23:59" }), { start: "00:00", end: "23:59" });
  // Surrounding whitespace from a hand-edited blob is not a reason to lose it.
  assert.deepEqual(normalizeThemeSchedule({ start: " 23:30 ", end: " 6:15" }), { start: "23:30", end: "06:15" });
  // Anything else on the object is not part of a schedule.
  assert.deepEqual(normalizeThemeSchedule({ start: "19:00", end: "07:00", enabled: true }), {
    start: "19:00",
    end: "07:00",
  });
  // The stored value is a fresh object, so mutating prefs cannot write through
  // to the constant the settings row copies in.
  const raw = { start: "19:00", end: "07:00" };
  const out = normalizeThemeSchedule(raw);
  assert.notEqual(out, raw);
});

test("normalizeThemeSchedule rejects anything that is not a complete clock pair", () => {
  const rejected = [
    null,
    undefined,
    "19:00-07:00",
    0,
    true,
    [],
    {},
    // half a window is not a schedule
    { start: "19:00" },
    { end: "07:00" },
    { start: "19:00", end: "" },
    { start: "19:00", end: null },
    // not clock shapes
    { start: "7pm", end: "07:00" },
    { start: "19", end: "07" },
    { start: 19, end: 7 },
    { start: "19:5", end: "07:00" },
    { start: "19:00:00", end: "07:00" },
    { start: "019:00", end: "07:00" },
    // real clock faces only
    { start: "24:00", end: "07:00" },
    { start: "19:00", end: "24:00" },
    { start: "19:60", end: "07:00" },
    { start: "19:00", end: "07:70" },
  ];
  for (const raw of rejected) {
    assert.equal(normalizeThemeSchedule(raw), null, `rejected: ${JSON.stringify(raw)}`);
  }
});

test("inScheduleWindow is start-inclusive and end-exclusive inside a day", () => {
  const day = { start: "09:00", end: "17:00" };
  assert.equal(inScheduleWindow(day, at(8, 59)), false, "the minute before is outside");
  assert.equal(inScheduleWindow(day, at(9, 0)), true, "the start minute itself is inside");
  assert.equal(inScheduleWindow(day, at(12, 30)), true);
  assert.equal(inScheduleWindow(day, at(16, 59)), true, "the minute before the end is inside");
  assert.equal(inScheduleWindow(day, at(17, 0)), false, "the end minute is outside");
  assert.equal(inScheduleWindow(day, at(23, 0)), false);
  assert.equal(inScheduleWindow(day, at(0, 0)), false);
});

test("inScheduleWindow wraps midnight", () => {
  const night = { start: "22:30", end: "06:15" };
  assert.equal(inScheduleWindow(night, at(22, 29)), false);
  assert.equal(inScheduleWindow(night, at(22, 30)), true, "start is inclusive when it wraps");
  assert.equal(inScheduleWindow(night, at(23, 59)), true);
  assert.equal(inScheduleWindow(night, at(0, 0)), true, "the far side of midnight is inside");
  assert.equal(inScheduleWindow(night, at(6, 14)), true);
  assert.equal(inScheduleWindow(night, at(6, 15)), false, "end is exclusive when it wraps");
  assert.equal(inScheduleWindow(night, at(12, 0)), false);

  // The shipped default is dusk to dawn, i.e. it wraps.
  assert.deepEqual(DEFAULT_THEME_SCHEDULE, { start: "19:00", end: "07:00" });
  assert.deepEqual(normalizeThemeSchedule(DEFAULT_THEME_SCHEDULE), DEFAULT_THEME_SCHEDULE);
  assert.equal(inScheduleWindow(DEFAULT_THEME_SCHEDULE, at(22, 0)), true);
  assert.equal(inScheduleWindow(DEFAULT_THEME_SCHEDULE, at(12, 0)), false);
});

test("a zero-length window darkens nothing, all day", () => {
  for (const hour of [0, 8, 12, 19, 23]) {
    assert.equal(inScheduleWindow({ start: "08:00", end: "08:00" }, at(hour)), false, `hour ${hour}`);
  }
  // 24/7 dark is the Dark theme, not a schedule, so this must not read as
  // "always on" when the two ends coincide.
  assert.equal(scheduledTheme({ start: "03:00", end: "03:00" }, at(3, 0)), "light");
});

test("inScheduleWindow is false for a missing or malformed window", () => {
  for (const schedule of [null, undefined, {}, { start: "19:00" }, { start: "7pm", end: "07:00" }, { start: "24:00", end: "07:00" }]) {
    assert.equal(inScheduleWindow(schedule, at(23, 0)), false, `no window: ${JSON.stringify(schedule)}`);
  }
});

test("scheduledTheme is dark inside, light outside, null when off", () => {
  const night = { start: "19:00", end: "07:00" };
  assert.equal(scheduledTheme(night, at(23, 0)), "dark");
  assert.equal(scheduledTheme(night, at(12, 0)), "light", "outside the window means light, not off");
  assert.equal(scheduledTheme(night, at(19, 0)), "dark");
  assert.equal(scheduledTheme(night, at(7, 0)), "light");
  // It normalizes first, so an unpadded stored window still decides.
  assert.equal(scheduledTheme({ start: "19:00", end: "7:00" }, at(6, 0)), "dark");
  // Off is off: no schedule, and never a partial one.
  assert.equal(scheduledTheme(null, at(23, 0)), null);
  assert.equal(scheduledTheme(undefined, at(23, 0)), null);
  assert.equal(scheduledTheme({ start: "19:00" }, at(23, 0)), null);
  assert.equal(scheduledTheme("19:00-07:00", at(23, 0)), null);
});

test("scheduledTheme defaults to the current time", () => {
  const night = { start: "19:00", end: "07:00" };
  assert.equal(scheduledTheme(night), scheduledTheme(night, new Date()));
  // Not the constant "light" you would get from a broken default argument.
  const day = { start: "09:00", end: "17:00" };
  assert.equal(scheduledTheme(day), scheduledTheme(day, new Date()));
});

test("prefs keep a valid themeSchedule and drop a malformed one", () => {
  localStorage.clear();

  const prefs = loadPrefs();
  assert.equal(prefs.themeSchedule ?? null, null, "scheduled dark mode is off by default");

  prefs.themeSchedule = { ...DEFAULT_THEME_SCHEDULE };
  savePrefs(prefs);
  assert.deepEqual(loadPrefs().themeSchedule, { start: "19:00", end: "07:00" });
  assert.deepEqual(JSON.parse(localStorage.getItem("library.prefs.v2")).themeSchedule, {
    start: "19:00",
    end: "07:00",
  }, "the schedule is what actually lands in storage");

  // Canonicalized on the way back in, like every other stored field.
  savePrefs({ ...prefs, themeSchedule: { start: "9:05", end: "7:00" } });
  assert.deepEqual(loadPrefs().themeSchedule, { start: "09:05", end: "07:00" });

  // Malformed is "off", never a partial schedule that darkens all day.
  for (const broken of [{ start: "24:00", end: "07:00" }, { start: "19:00" }, "19:00-07:00", [], null]) {
    savePrefs({ ...prefs, themeSchedule: broken });
    assert.equal(loadPrefs().themeSchedule, null, `dropped: ${JSON.stringify(broken)}`);
  }

  localStorage.clear();
});

test("resolveTheme: a schedule outranks the stored theme, none falls back to it", () => {
  localStorage.clear();

  const prefs = loadPrefs();
  prefs.theme = "sepia";
  assert.equal(resolveTheme(prefs, at(12, 0)), "sepia", "no schedule means the picked theme");

  prefs.themeSchedule = { start: "19:00", end: "07:00" };
  assert.equal(resolveTheme(prefs, at(23, 0)), "dark", "inside the window it is dark");
  assert.equal(resolveTheme(prefs, at(12, 0)), "light", "outside it is light, not sepia");

  // A malformed schedule must not silently force light mode all day.
  prefs.themeSchedule = { start: "19:00" };
  assert.equal(resolveTheme(prefs, at(23, 0)), "sepia");

  // A schedule set on a prefs object that never had a theme still resolves.
  assert.equal(resolveTheme({ themeSchedule: { start: "19:00", end: "07:00" } }, at(23, 0)), "dark");
  assert.equal(resolveTheme({}, at(23, 0)), null);

  localStorage.clear();
});
