/**
 * URL fetch import: guards and decoding.
 *
 * Route-level tests run through Miniflare + `fetchMock` (undici MockAgent for
 * the Worker's outbound fetch). Manual-redirect logic and the rate limiter are
 * tested against `fetchForImport` directly with a global MockAgent dispatcher,
 * because Miniflare's Node-side fetch follows redirects before the Worker
 * layer can see them.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";
import { createWorker, jsonRequest } from "./harness.mjs";
import { fetchPage, fetchForImport, hostBlockReason, sniffCharset, tocRateLimited, TOC_RATE_MAX, validateFetchUrl } from "../../src/worker/fetchproxy.ts";

const json = (res) => res.json();

async function withMock(fn) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const w = await createWorker({ fetchMock: mock });
  try {
    return await fn(w, mock);
  } finally {
    await w.dispose();
    await mock.close();
  }
}

function fetchUrl(w, url) {
  return jsonRequest(w.fetch, "/api/import/url", { method: "POST", body: { url } });
}

async function withGlobalMock(fn) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  try {
    return await fn(mock);
  } finally {
    await mock.close();
  }
}

// ---- unit guards -------------------------------------------------------------

test("validateFetchUrl: https-only, default port, parse errors", () => {
  assert.ok(validateFetchUrl("https://example.com/x") instanceof URL);
  assert.equal(validateFetchUrl("http://example.com").code, "bad_url");
  assert.equal(validateFetchUrl("not a url").code, "bad_url");
  assert.equal(validateFetchUrl("https://example.com:8443/x").code, "bad_url");
  assert.ok(validateFetchUrl("https://example.com:443/x") instanceof URL);
});

test("hostBlockReason blocks IPs, localhost and metadata hosts", () => {
  for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "localhost", "db.local", "x.internal", "metadata.google.internal"]) {
    assert.ok(hostBlockReason(host), host);
  }
  assert.equal(hostBlockReason("novel.example.com"), null);
});

test("sniffCharset reads meta charset declarations", () => {
  const enc = new TextEncoder();
  assert.equal(sniffCharset(enc.encode('<html><head><meta charset="gbk">')), "gbk");
  assert.equal(
    sniffCharset(enc.encode('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">')),
    "Shift_JIS",
  );
  assert.equal(sniffCharset(enc.encode("<html><p>plain</p>")), null);
});

// ---- route happy paths -------------------------------------------------------

test("happy path: HTML with declared charset", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/ch1", method: "GET" })
      .reply(200, "<html><body><article><p>正文内容。</p></article></body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const res = await fetchUrl(w, "https://novel.example/ch1");
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.equal(body.contentType, "text/html");
    assert.equal(body.charset, "utf-8");
    assert.match(body.text, /正文内容/);
    assert.equal(body.finalUrl, "https://novel.example/ch1");
  }));

test("meta-charset sniffing decodes a GBK body (fixture bytes from Python)", () =>
  withMock(async (w, mock) => {
    const gbk = Buffer.from(
      "PGh0bWw+PGhlYWQ+PG1ldGEgY2hhcnNldD0iZ2JrIj48L2hlYWQ+PGJvZHk+PHA+1tDOxNX9zsTE2sjdsuLK1DwvcD48L2JvZHk+PC9odG1sPg==",
      "base64",
    );
    mock.get("https://novel.example")
      .intercept({ path: "/gbk.html", method: "GET" })
      .reply(200, gbk, { headers: { "content-type": "text/html" } });
    const res = await fetchUrl(w, "https://novel.example/gbk.html");
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.charset, "gbk");
    assert.match(body.text, /中文正文内容测试/);
  }));

test("undecodable charset label falls back to UTF-8 with a warning", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/odd.html", method: "GET" })
      .reply(200, "<html><p>plain text</p></html>", {
        headers: { "content-type": "text/html; charset=not-a-real-charset" },
      });
    const res = await fetchUrl(w, "https://novel.example/odd.html");
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.equal(body.charset, "utf-8");
    assert.match(body.warning, /not-a-real-charset/);
  }));

test("plain text responses are accepted", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/chapter.txt", method: "GET" })
      .reply(200, "Just plain text.\n\nTwo paragraphs.", { headers: { "content-type": "text/plain" } });
    const res = await fetchUrl(w, "https://novel.example/chapter.txt");
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.match(body.text, /Two paragraphs/);
  }));

test("missing content-type is allowed when the body starts with '<'", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/bare.html", method: "GET" })
      .reply(200, "<!doctype html><html><body><p>Bare page.</p></body></html>");
    const res = await fetchUrl(w, "https://novel.example/bare.html");
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.match(body.text, /Bare page/);
  }));

// ---- route rejections --------------------------------------------------------

test("http:// rejected before any fetch", () =>
  withMock(async (w) => {
    const res = await fetchUrl(w, "http://novel.example/ch1");
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error.code, "bad_url");
  }));

test("IP and localhost hostnames rejected", () =>
  withMock(async (w) => {
    for (const url of ["https://127.0.0.1/ch", "https://[::1]/ch", "https://localhost/ch", "https://169.254.169.254/latest/meta-data"]) {
      const res = await fetchUrl(w, url);
      assert.equal(res.status, 400, url);
      assert.equal((await json(res)).error.code, "blocked_host", url);
    }
  }));

test("oversize response rejected via declared content-length", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/huge", method: "GET" })
      .reply(200, "x".repeat(3_100_000), { headers: { "content-type": "text/plain" } });
    const res = await fetchUrl(w, "https://novel.example/huge");
    assert.equal(res.status, 413);
    assert.equal((await json(res)).error.code, "too_large");
  }));

test("unsupported content type rejected", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/api.json", method: "GET" })
      .reply(200, JSON.stringify({ hello: "world" }), { headers: { "content-type": "application/json" } });
    const res = await fetchUrl(w, "https://novel.example/api.json");
    assert.equal(res.status, 415);
    assert.equal((await json(res)).error.code, "bad_content_type");
  }));

test("non-200 upstream maps to fetch_failed with the status in the message", () =>
  withMock(async (w, mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/gone", method: "GET" })
      .reply(404, "not found", { headers: { "content-type": "text/plain" } });
    const res = await fetchUrl(w, "https://novel.example/gone");
    assert.equal(res.status, 502);
    const body = await json(res);
    assert.equal(body.error.code, "fetch_failed");
    assert.match(body.error.message, /404/);
  }));

test("upstream network failure maps to fetch_failed", () =>
  withMock(async (w) => {
    // No intercept registered: disableNetConnect makes the outbound fetch fail.
    const res = await fetchUrl(w, "https://never.mocked/ch");
    assert.equal(res.status, 502);
    assert.equal((await json(res)).error.code, "fetch_failed");
  }));

test("URL import requires authentication", async () => {
  const w = await createWorker({ devBypass: false });
  try {
    const res = await jsonRequest(w.fetch, "/api/import/url", { method: "POST", body: { url: "https://example.com" } });
    assert.equal(res.status, 401);
  } finally {
    await w.dispose();
  }
});

// ---- redirect + rate limit (direct: undici honours redirect:"manual") -------

test("redirect chain is re-validated and followed", () =>
  withGlobalMock(async (mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/a", method: "GET" })
      .reply(301, "", { headers: { location: "/final.txt" } });
    mock.get("https://novel.example")
      .intercept({ path: "/final.txt", method: "GET" })
      .reply(200, "Followed text.", { headers: { "content-type": "text/plain" } });
    const out = await fetchForImport("https://novel.example/a", {}, "chain@example.com");
    assert.equal(out.ok, true);
    assert.equal(out.finalUrl, "https://novel.example/final.txt");
    assert.match(out.text, /Followed text/);
  }));

test("redirect into a blocked host is rejected", () =>
  withGlobalMock(async (mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/jump", method: "GET" })
      .reply(302, "", { headers: { location: "http://169.254.169.254/latest" } });
    const out = await fetchForImport("https://novel.example/jump", {}, "jump@example.com");
    assert.equal(out.ok, false);
    assert.equal(out.status, 400);
    assert.equal(out.code, "bad_url"); // http: target fails the protocol check first

    mock.get("https://novel.example")
      .intercept({ path: "/jump2", method: "GET" })
      .reply(302, "", { headers: { location: "https://169.254.169.254/latest" } });
    const blocked = await fetchForImport("https://novel.example/jump2", {}, "jump2@example.com");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "blocked_host");
  }));

test("redirect loop gives up after 3 hops", () =>
  withGlobalMock(async (mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/loop", method: "GET" })
      .reply(301, "", { headers: { location: "/loop" } }).persist();
    const out = await fetchForImport("https://novel.example/loop", {}, "loop@example.com");
    assert.equal(out.ok, false);
    assert.equal(out.code, "fetch_failed");
    assert.match(out.message, /redirect/i);
  }));

test("rate limited to 10 fetches per minute per identity", () =>
  withGlobalMock(async (mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/spam", method: "GET" })
      .reply(200, "<html><p>hi</p></html>", { headers: { "content-type": "text/html" } }).persist();
    const codes = [];
    for (let i = 0; i < 12; i++) {
      const out = await fetchForImport("https://novel.example/spam", {}, "spam@example.com");
      codes.push(out.ok ? "ok" : out.code);
    }
    assert.deepEqual(codes.slice(0, 10), Array(10).fill("ok"));
    assert.equal(codes[10], "rate_limited");
    assert.equal(codes[11], "rate_limited");

    const other = await fetchForImport("https://novel.example/spam", {}, "other@example.com");
    assert.equal(other.ok, true, "limit is keyed by identity");
  }));

test("a TOC crawl charges its own budget, and its pages skip the single-page allowance", () =>
  withGlobalMock(async (mock) => {
    mock.get("https://novel.example")
      .intercept({ path: "/page", method: "GET" })
      .reply(200, "<html><p>hi</p></html>", { headers: { "content-type": "text/html" } }).persist();

    // A crawl spends hundreds of pages a minute; ten of them must not trip the
    // single-page limiter, or the second batch of any real book would fail.
    const identity = "crawler@example.com";
    for (let index = 0; index < 20; index += 1) {
      const out = await fetchPage("https://novel.example/page", identity, { rateLimit: false });
      assert.equal(out.ok, true, `page ${index}`);
    }

    // The crawl budget is charged up front, per requested page.
    assert.equal(tocRateLimited("budget@example.com", TOC_RATE_MAX), false, "the whole budget fits");
    assert.equal(tocRateLimited("budget@example.com", 1), true, "one page past it is refused");
    assert.equal(tocRateLimited("fresh@example.com", 1), false, "budgets are per identity");
  }));
