import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bundleModule } from "../tests/worker/harness.mjs";

const { default: worker } = await bundleModule("demo/worker.js");
const env = {
  APP_NAME: "Serialstead Demo",
  CLI_TOKEN: "demo-test",
  ASSETS: { fetch: () => new Response(readFileSync("public/index.html", "utf8")) },
};
const request = (path, method = "GET", headers = {}) =>
  worker.fetch(new Request("https://demo.example" + path, { method, headers }), env);

test("guests can open the library, create and import UI, search and read", async () => {
  for (const path of ["/", "/library", "/import", "/w/alice/1"]) {
    const html = await (await request(path)).text();
    assert.match(html, /<html data-demo /);
    assert.match(html, /Serialstead Demo/);
  }
  const { items } = await (await request("/api/works")).json();
  assert.deepEqual(items.map(w => w.chapterCount), [12, 29, 61, 100, 11, 9, 19, 5]);
  for (const work of items) {
    const cover = await request(work.coverUrl);
    if (work.coverUrl.endsWith(".jpg")) {
      assert.equal(cover.headers.get("content-type"), "image/jpeg");
      assert.equal(new DataView(await cover.arrayBuffer()).getUint16(0), 0xffd8);
    } else assert.match(await cover.text(), /<svg /);
    const chapter = await (await request(`/api/works/${work.slug}/chapters/1`)).json();
    assert.ok(chapter.body.length > 500);
  }
  for (const path of ["alice/chapters/2", "pride-and-prejudice/chapters/34"]) {
    const { illustrations } = await (await request("/api/works/" + path)).json();
    assert.equal((await request(illustrations[0].url)).headers.get("content-type"), "image/jpeg");
  }
  const hits = await (await request("/api/search?q=Darcy")).json();
  assert.ok(hits.items.some(hit => hit.workSlug === "pride-and-prejudice"));
});

test("all mutations fail before routing, even with credentials", async () => {
  assert.equal(worker.scheduled, undefined);
  for (const headers of [{}, { "X-Library-CLI-Token": env.CLI_TOKEN, "Cf-Access-Jwt-Assertion": "test" }]) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of ["/", "/api/import", "/api/import/url", "/api/works", "/api/media/file", "/assets/app.js"]) {
        const res = await request(path, method, headers);
        assert.equal(res.status, 403, method + " " + path);
        assert.equal((await res.json()).error.code, "read_only");
      }
    }
  }
});
