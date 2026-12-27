/**
 * The app owns scrolling, so a same-document history pop cannot rely on the
 * browser's own scroll restoration: Back would land at the top of the view it
 * re-rendered. The router therefore records the offset of the entry being
 * left, and hands the target entry's offset to the render as `restoreScroll`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM(`<!doctype html><html><body><a id="link" href="/w/demo">Demo</a></body></html>`, {
  url: "https://library.test/",
});

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.location = dom.window.location;
globalThis.history = dom.window.history;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;

/** The router reads `window.scrollY`; jsdom's is a fixed 0 on the prototype. */
let scrollY = 0;
Object.defineProperty(dom.window, "scrollY", { configurable: true, get: () => scrollY });
dom.window.scrollTo = () => {};

const { startRouter, navigate, onNavigate } = await import("../../src/ui/lib/router.js");

const routes = [];
onNavigate((route) => routes.push(route));
startRouter();

function waitForPath(pathname, timeout = 1000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (location.pathname === pathname) return resolve();
      if (Date.now() - start > timeout) return reject(new Error(`no popstate to ${pathname}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test("Back hands the render the offset the shelf was left at", async () => {
  scrollY = 1200;
  navigate("/w/demo");
  assert.equal(location.pathname, "/w/demo");
  assert.equal(routes.at(-1).restoreScroll, undefined, "a forward navigation restores nothing");

  history.back();
  await waitForPath("/");
  const back = routes.at(-1);
  assert.equal(back.name, "home");
  assert.equal(back.restoreScroll, 1200, "the shelf's offset travels with the pop");
});

test("a pop to a URL that was never left from carries no offset", async () => {
  // Forward again, then replace the entry so the current URL has no recorded
  // offset (nothing navigated away from it).
  navigate("/w/demo");
  scrollY = 800;
  history.replaceState({}, "", "/w/other");
  history.back();
  await waitForPath("/");

  const back = routes.at(-1);
  assert.equal(back.restoreScroll, 1200, "the shelf's own entry kept its offset");

  history.forward();
  await waitForPath("/w/other");
  assert.equal(routes.at(-1).restoreScroll, undefined, "an unknown entry has no offset to restore");
});