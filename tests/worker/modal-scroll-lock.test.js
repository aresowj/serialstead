/**
 * The page behind a sheet or drawer must not scroll away under it.
 *
 * The cover viewer already locked the page with `html.is-cover-view`, but the
 * sheet and drawer controllers never did — the sheet body had
 * `overscroll-behavior: contain`, which only stops one scroll container from
 * chaining into its parent, not a wheel or touch on the backdrop from moving
 * the document. Layers also stack (the reader opens a note sheet over its
 * bookmarks drawer), so the lock is counted rather than a boolean: the first
 * layer to close must not free the page while another is still open.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const APP_CSS = readFileSync(new URL("../../src/ui/app.css", import.meta.url), "utf8");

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

const { sheet, drawer } = await import("../../src/ui/components.js");

const locked = () => document.documentElement.classList.contains("is-scroll-locked");
const body = () => document.createElement("div");

test("a sheet locks the page behind it and releases it on close", () => {
  const dialog = sheet({ title: "Test sheet", body: body() });
  assert.ok(locked(), "opening the sheet locks the page");

  dialog.close();
  assert.ok(!locked(), "closing the sheet releases the page");
});

test("a drawer locks the page behind it and releases it on close", () => {
  const panel = drawer({ title: "Test drawer", body: body() });
  assert.ok(locked(), "opening the drawer locks the page");

  panel.close();
  assert.ok(!locked(), "closing the drawer releases the page");
});

test("stacked layers keep the page locked until the last one closes", () => {
  const panel = drawer({ title: "Drawer", body: body() });
  const dialog = sheet({ title: "Note over the drawer", body: body() });
  assert.ok(locked(), "either layer locks the page");

  panel.close();
  assert.ok(locked(), "the sheet still holds the lock after the drawer closes");

  dialog.close();
  assert.ok(!locked(), "the page unlocks only with the last layer");
});

test("closing one layer twice cannot release another layer's lock", () => {
  const panel = drawer({ title: "Drawer", body: body() });
  const dialog = sheet({ title: "Sheet", body: body() });

  panel.close();
  panel.close();
  assert.ok(locked(), "the second close is a no-op, not a second release");

  dialog.close();
  assert.ok(!locked());
});

test("the shared lock styles hide overflow on the document", () => {
  assert.match(APP_CSS, /html\.is-scroll-locked[^{]*\{[^}]*overflow:\s*hidden/, "the page cannot scroll while locked");
});