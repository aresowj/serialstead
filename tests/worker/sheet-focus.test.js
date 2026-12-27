/**
 * A sheet opened for a field should put the caret there.
 *
 * Views used to schedule their own `setTimeout(() => field.focus(), 320)` after
 * building the sheet, and only some of them did — New work, the reader's note
 * sheets and the chapter editors had the timer, while Edit bookmark and the AI
 * summary sheet left focus on the dialog. `sheet({ initialFocus })` owns the
 * timing once: wait out the slide-up, do not steal focus from a field the
 * reader already reached, and let a function select a pre-filled name.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM(`<!doctype html><html><head><title>Library</title></head><body></body></html>`, {
  url: "https://library.test/",
  pretendToBeVisual: true,
});

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const { sheet } = await import("../../src/ui/components.js");

/** The sheet's slide-up is 280ms; the view-focused delay is 320ms. */
const FOCUS_WAIT = 380;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a sheet focuses the field it was opened for, after the slide-up", async () => {
  const input = document.createElement("input");
  const dialog = sheet({ title: "Edit", body: input, initialFocus: input });

  assert.notEqual(document.activeElement, input, "focus waits for the slide-up");
  await sleep(FOCUS_WAIT);
  assert.equal(document.activeElement, input, "the field owns the caret once the sheet is open");
  dialog.close();
});

test("initialFocus can select a pre-filled name", async () => {
  const input = document.createElement("input");
  input.value = "old name";
  const dialog = sheet({ title: "Rename", body: input, initialFocus: () => input.select() });

  await sleep(FOCUS_WAIT);
  // jsdom's select() sets the range without moving activeElement, unlike a
  // browser; the callback running at all is what this pins.
  assert.equal(input.selectionStart, 0, "the whole name is selected");
  assert.equal(input.selectionEnd, "old name".length);
  dialog.close();
});

test("a field the reader already reached is not stolen back", async () => {
  const first = document.createElement("input");
  const second = document.createElement("input");
  const wrap = document.createElement("div");
  wrap.append(first, second);
  const dialog = sheet({ title: "Edit", body: wrap, initialFocus: second });

  first.focus();
  await sleep(FOCUS_WAIT);
  assert.equal(document.activeElement, first, "focus stays where the reader put it");
  dialog.close();
});

test("a sheet closed before the timer lands does not move focus", async () => {
  const input = document.createElement("input");
  const dialog = sheet({ title: "Edit", body: input, initialFocus: input });

  dialog.close();
  await sleep(FOCUS_WAIT);
  assert.notEqual(document.activeElement, input, "a closed sheet never steals focus");
});