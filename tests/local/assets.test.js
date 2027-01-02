import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FsAssetsAdapter } from "../../src/local/assets.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function request(pathname, init = {}) {
  return new Request(`https://library.test${pathname}`, init);
}

test("serves the real public/ directory with accurate MIME types", async () => {
  const assets = new FsAssetsAdapter(path.join(ROOT, "public"));

  const index = await assets.fetch(request("/"));
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.match(await index.text(), /<!doctype html>/i);

  const cases = [
    ["/assets/app.js", "text/javascript; charset=utf-8"],
    ["/assets/app.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "image/svg+xml"],
    ["/icons/icon-192.png", "image/png"],
    ["/fonts/song-sc.woff2", "font/woff2"],
    ["/manifest.webmanifest", "application/manifest+json; charset=utf-8"],
    ["/fonts/ATTRIBUTION.md", "text/markdown; charset=utf-8"],
    ["/fonts/OFL.txt", "text/plain; charset=utf-8"],
    ["/build-manifest.json", "application/json; charset=utf-8"],
  ];
  for (const [pathname, type] of cases) {
    const res = await assets.fetch(request(pathname));
    assert.equal(res.status, 200, pathname);
    assert.equal(res.headers.get("Content-Type"), type, pathname);
  }

  assert.equal((await assets.fetch(request("/missing.js"))).status, 404);
  assert.equal((await assets.fetch(request("/assets/app.js", { method: "HEAD" }))).status, 200);
  assert.equal(await (await assets.fetch(request("/assets/app.js", { method: "HEAD" }))).text(), "");
  assert.equal((await assets.fetch(request("/assets/app.js", { method: "POST" }))).status, 405);
});

test("rejects traversal, null bytes, backslashes, and symlink escapes with 404", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "serialstead-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const publicDir = path.join(dir, "public");
  mkdirSync(path.join(publicDir, "assets"), { recursive: true });
  writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>ok</title>");
  writeFileSync(path.join(publicDir, "assets/app.js"), "console.log('ok')");
  writeFileSync(path.join(dir, "secret.txt"), "top secret");
  symlinkSync(path.join(dir, "secret.txt"), path.join(publicDir, "leak.txt"));
  symlinkSync(dir, path.join(publicDir, "leak-dir"));

  const assets = new FsAssetsAdapter(publicDir);
  assert.equal((await assets.fetch(request("/assets/app.js"))).status, 200);

  for (const pathname of [
    "/../secret.txt",
    "/assets/../../secret.txt",
    "/%2e%2e%2fsecret.txt",
    "/assets/%2e%2e/%2e%2e/secret.txt",
    "/secret%00.txt",
    "/assets%5c..%5csecret.txt",
    "/leak.txt",
    "/leak-dir/secret.txt",
  ]) {
    const res = await assets.fetch(request(pathname));
    assert.equal(res.status, 404, pathname);
  }

  // Encoded traversal that the URL parser keeps intact must still be rejected.
  const raw = { url: "https://library.test/..%2fsecret.txt", method: "GET" };
  const res = await assets.fetch(raw);
  assert.equal(res.status, 404);
});
