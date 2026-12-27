/**
 * The self-hosted CJK webfonts are app assets: they must be deployed under
 * /fonts with a woff2 content type, or every Chinese work silently falls back
 * to a system face. The subset files themselves are produced by
 * scripts/build_fonts.py (see public/fonts/ATTRIBUTION.md).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createWorker } from "./harness.mjs";

test("hosted webfonts are served as woff2", async () => {
  const w = await createWorker();
  try {
    const expected = [
      ["song-sc.woff2", 1_000_000],
      ["song-tc.woff2", 2_000_000],
      ["old-song.woff2", 3_000_000],
    ];
    for (const [name, minBytes] of expected) {
      const res = await w.fetch(`/fonts/${name}`);
      assert.equal(res.status, 200, `${name} is deployed`);
      assert.equal(res.headers.get("content-type"), "font/woff2");
      assert.ok((await res.arrayBuffer()).byteLength > minBytes, `${name} looks truncated`);
    }
    assert.equal((await w.fetch("/fonts/ATTRIBUTION.md")).status, 200, "licence ships with the fonts");
  } finally {
    await w.dispose();
  }
});