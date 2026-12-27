import test from "node:test";
import assert from "node:assert/strict";
import { createWorker } from "./harness.mjs";
import { accessPayload, jwksResponse, makeKeypair, signJwt } from "./jwt.mjs";

const TEAM = "test-team.cloudflareaccess.com";
const AUD = "test-aud";

async function securedWorker(extra = {}) {
  const { keypair, publicJwk } = await makeKeypair();
  const worker = await createWorker({
    accessTeam: TEAM,
    accessAud: AUD,
    jwksHandler: () => jwksResponse([publicJwk]),
    ...extra,
  });
  return { ...worker, keypair };
}

test("missing Access JWT is rejected (API and HTML)", async () => {
  const w = await securedWorker();
  try {
    const api = await w.fetch("/api/works", { headers: { accept: "application/json" } });
    assert.equal(api.status, 401);
    assert.equal(api.headers.get("Cache-Control"), "private, no-store, max-age=0");
    const body = await api.json();
    assert.equal(body.error.code, "unauthorized");

    const html = await w.fetch("/", { headers: { accept: "text/html" } });
    assert.equal(html.status, 401);
    const text = await html.text();
    assert.match(text, /This library is private/);
    assert.match(text, /noindex/);
  } finally {
    await w.dispose();
  }
});

test("valid Access JWT is accepted", async () => {
  const w = await securedWorker();
  try {
    const token = await signJwt(accessPayload({ team: TEAM, aud: AUD }), {
      privateKey: w.keypair.privateKey,
      kid: "test-kid",
    });
    const res = await w.fetch("/api/works", {
      headers: { accept: "application/json", "Cf-Access-Jwt-Assertion": token },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.items));
  } finally {
    await w.dispose();
  }
});

test("expired Access JWT is rejected", async () => {
  const w = await securedWorker();
  try {
    const token = await signJwt(accessPayload({ team: TEAM, aud: AUD, expOffset: -3600 }), {
      privateKey: w.keypair.privateKey,
    });
    const res = await w.fetch("/api/works", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
    assert.equal(res.status, 401);
  } finally {
    await w.dispose();
  }
});

test("wrong audience is rejected", async () => {
  const w = await securedWorker();
  try {
    const token = await signJwt(accessPayload({ team: TEAM, aud: "someone-else" }), {
      privateKey: w.keypair.privateKey,
    });
    const res = await w.fetch("/api/works", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
    assert.equal(res.status, 403);
  } finally {
    await w.dispose();
  }
});

test("wrong issuer is rejected", async () => {
  const w = await securedWorker();
  try {
    const token = await signJwt(accessPayload({ team: "evil.cloudflareaccess.com", aud: AUD }), {
      privateKey: w.keypair.privateKey,
    });
    const res = await w.fetch("/api/works", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
    assert.equal(res.status, 403);
  } finally {
    await w.dispose();
  }
});

test("lookalike issuer host is rejected", async () => {
  const w = await securedWorker();
  try {
    const payload = accessPayload({ team: TEAM, aud: AUD });
    payload.iss = `https://${TEAM}.evil.example`;
    const token = await signJwt(payload, { privateKey: w.keypair.privateKey });
    const res = await w.fetch("/api/works", { headers: { "Cf-Access-Jwt-Assertion": token } });
    assert.equal(res.status, 403);
  } finally {
    await w.dispose();
  }
});

test("tampered signature is rejected", async () => {
  const w = await securedWorker();
  try {
    const token = await signJwt(accessPayload({ team: TEAM, aud: AUD }), {
      privateKey: w.keypair.privateKey,
    });
    const parts = token.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${Buffer.from("nope").toString("base64url")}`;
    const res = await w.fetch("/api/works", {
      headers: { "Cf-Access-Jwt-Assertion": tampered },
    });
    assert.equal(res.status, 401);
  } finally {
    await w.dispose();
  }
});

test("malformed token and unknown kid are rejected", async () => {
  const w = await securedWorker();
  try {
    for (const token of ["not-a-jwt", "a.b.c", ""]) {
      const res = await w.fetch("/api/works", {
        headers: token ? { "Cf-Access-Jwt-Assertion": token } : {},
      });
      assert.equal(res.status, 401);
    }
    // Valid signature but unknown kid -> 401 (JWKS lookup misses).
    const { keypair } = await makeKeypair("unknown-kid");
    const token = await signJwt(accessPayload({ team: TEAM, aud: AUD }), { privateKey: keypair.privateKey, kid: "unknown-kid" });
    const res = await w.fetch("/api/works", { headers: { "Cf-Access-Jwt-Assertion": token } });
    assert.equal(res.status, 401);
  } finally {
    await w.dispose();
  }
});

test("dev bypass works locally and can be disabled", async () => {
  const dev = await createWorker({ devBypass: true });
  try {
    const res = await dev.fetch("/api/works");
    assert.equal(res.status, 200);
  } finally {
    await dev.dispose();
  }

  const noBypass = await createWorker({
    devBypass: false,
    bindings: { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" },
  });
  try {
    const res = await noBypass.fetch("/api/works");
    assert.notEqual(res.status, 200);
  } finally {
    await noBypass.dispose();
  }
});

test("security headers and robots.txt", async () => {
  const w = await createWorker();
  try {
    for (const path of ["/", "/api/works", "/api/health", "/sw.js"]) {
      const res = await w.fetch(path);
      assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive, nosnippet, noimageindex", path);
      assert.equal(res.headers.get("Cache-Control"), "private, no-store, max-age=0", path);
      assert.equal(res.headers.get("Referrer-Policy"), "no-referrer", path);
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", path);
      assert.match(res.headers.get("Content-Security-Policy") || "", /default-src 'self'/);
      const csp = res.headers.get("Content-Security-Policy") || "";
      // Exactly the two Google Fonts origins, and no third-party stylesheet.
      assert.match(csp, /connect-src 'self' https:\/\/fonts\.googleapis\.com;/);
      assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com;/);
      assert.doesNotMatch(csp, /style-src[^;]*fonts\.googleapis/);
      assert.equal(res.headers.get("X-Frame-Options"), "DENY", path);
    }
    const robots = await w.fetch("/robots.txt");
    assert.equal(robots.status, 200);
    assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");

    const html = await w.fetch("/", { headers: { accept: "text/html" } });
    const text = await html.text();
    assert.match(text, /<meta name="robots" content="noindex, nofollow/);
    assert.match(text, /manifest\.webmanifest/);
    // Must request the manifest with credentials or Access 302s it to the login
    // page and CSP manifest-src blocks the cross-origin result.
    assert.match(text, /<link[^>]+rel="manifest"[^>]+crossorigin="use-credentials"/);
    assert.match(text, /apple-mobile-web-app-capable/);

    const manifest = await w.fetch("/manifest.webmanifest");
    assert.equal(manifest.status, 200);
    const manifestData = await manifest.json();
    assert.equal(manifestData.name, "Test Library");
    // The Web Share Target: the OS share sheet posts this GET to /import, whose
    // wizard reads the params (the hand-off itself is covered in ui.test.js).
    assert.deepEqual(manifestData.share_target, {
      action: "/import",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });

    // Same-origin credentialed fetch: echo the origin, never `*`.
    const origin = "https://library.test";
    const withOrigin = await w.fetch("/manifest.webmanifest", { headers: { Origin: origin } });
    assert.equal(withOrigin.headers.get("Access-Control-Allow-Origin"), origin);
    assert.equal(withOrigin.headers.get("Access-Control-Allow-Credentials"), "true");
    assert.equal(withOrigin.headers.get("Vary"), "Origin");

    const crossOrigin = await w.fetch("/manifest.webmanifest", {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(crossOrigin.headers.get("Access-Control-Allow-Origin"), null);
  } finally {
    await w.dispose();
  }
});

test("media route is private, rejects traversal, and serves R2 objects", async () => {
  const w = await createWorker();
  try {
    await w.r2.put("covers/one.png", new Uint8Array([137, 80, 78, 71]), {
      httpMetadata: { contentType: "image/png" },
    });
    const ok = await w.fetch("/api/media/covers/one.png");
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("Content-Type"), "image/png");
    assert.equal(ok.headers.get("Cache-Control"), "private, no-store, max-age=0");
    assert.equal(ok.headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive, nosnippet, noimageindex");

    const missing = await w.fetch("/api/media/covers/nope.png");
    assert.equal(missing.status, 404);

    const traversal = await w.fetch("/api/media/..%2Fsecrets.txt");
    assert.ok([400, 404].includes(traversal.status));

    // SVG is sandboxed; content types outside the allowlist are forced to a
    // non-executable download.
    await w.r2.put("covers/x.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
      httpMetadata: { contentType: "image/svg+xml" },
    });
    const svg = await w.fetch("/api/media/covers/x.svg");
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get("Content-Security-Policy"), /sandbox/);

    await w.r2.put("covers/evil.html", "<script>alert(1)</script>", {
      httpMetadata: { contentType: "text/html" },
    });
    const html = await w.fetch("/api/media/covers/evil.html");
    assert.equal(html.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(html.headers.get("Content-Disposition"), "attachment");
    assert.equal(html.headers.get("X-Content-Type-Options"), "nosniff");
  } finally {
    await w.dispose();
  }
});

test("cross-origin writes are rejected", async () => {
  const w = await createWorker();
  try {
    const res = await w.fetch("/api/bookmarks", {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ workId: 1, chapterId: 1, kind: "place" }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "cross_origin");
  } finally {
    await w.dispose();
  }
});
