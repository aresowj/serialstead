import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

import { parseLocalConfig } from "../../src/local/config.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PUBLIC_DIR = path.join(ROOT, "public");
const MIGRATIONS_DIR = path.join(ROOT, "migrations");

// Node's type stripping cannot resolve the Worker's extensionless imports, so
// bundle the server entry exactly the way `npm run build:local` does.
async function loadLocalServer() {
  const result = await build({
    entryPoints: [path.join(ROOT, "src/local/server.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    write: false,
    logLevel: "silent",
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const { startLocalServer } = await loadLocalServer();

function tempDataDir() {
  return mkdtempSync(path.join(tmpdir(), "serialstead-server-"));
}

function removeTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

function configFor(dataDir, env = {}) {
  return parseLocalConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DATA_DIR: dataDir,
    PUBLIC_DIR,
    MIGRATIONS_DIR,
    ...env,
  });
}

function urlFor(local, pathname, host = local.host) {
  const hostForUrl = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${hostForUrl}:${local.port}${pathname}`;
}

test("config defaults, validation and fail-closed bind guard", () => {
  const defaults = parseLocalConfig({});
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.port, 8787);
  assert.equal(defaults.dataDir, "./data");
  assert.equal(defaults.publicDir, "./public");
  assert.equal(defaults.migrationsDir, "./migrations");
  assert.equal(defaults.authMode, "none");
  assert.equal(defaults.allowUnauthenticatedBind, false);
  assert.equal(defaults.followIntervalHours, 0);

  for (const host of ["127.0.0.1", "127.8.9.10", "::1", "localhost"]) {
    assert.equal(parseLocalConfig({ HOST: host }).host, host, `${host} is loopback`);
  }

  assert.throws(
    () => parseLocalConfig({ HOST: "0.0.0.0" }),
    /Refusing to bind an unauthenticated server.*ALLOW_UNAUTHENTICATED_BIND=true/s,
  );
  assert.throws(() => parseLocalConfig({ HOST: "192.168.1.20" }), /ALLOW_UNAUTHENTICATED_BIND/);
  const allowed = parseLocalConfig({ HOST: "0.0.0.0", ALLOW_UNAUTHENTICATED_BIND: "true" });
  assert.equal(allowed.host, "0.0.0.0");
  assert.equal(allowed.allowUnauthenticatedBind, true);
  assert.equal(parseLocalConfig({ HOST: "0.0.0.0", ALLOW_UNAUTHENTICATED_BIND: "1" }).allowUnauthenticatedBind, true);

  assert.equal(parseLocalConfig({ PORT: "0" }).port, 0);
  assert.equal(parseLocalConfig({ PORT: "65535" }).port, 65535);
  for (const port of ["-1", "65536", "12.5", "abc", "80x"]) {
    assert.throws(() => parseLocalConfig({ PORT: port }), /Invalid PORT/);
  }

  assert.throws(() => parseLocalConfig({ AUTH_MODE: "basic" }), /Invalid AUTH_MODE/);
  assert.throws(() => parseLocalConfig({ AUTH_MODE: "access" }), /ACCESS_TEAM_DOMAIN/);
  assert.throws(() => parseLocalConfig({ AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com" }), /ACCESS_AUD/);
  assert.throws(
    () => parseLocalConfig({ AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "  " }),
    /ACCESS_AUD/,
  );

  assert.equal(parseLocalConfig({ FOLLOW_INTERVAL_HOURS: "0" }).followIntervalHours, 0);
  assert.equal(parseLocalConfig({ FOLLOW_INTERVAL_HOURS: "1.5" }).followIntervalHours, 1.5);
  assert.equal(parseLocalConfig({ FOLLOW_INTERVAL_HOURS: String(1 / 3600) }).followIntervalHours, 1 / 3600);
  for (const value of ["-1", "-0.1", "NaN", "abc", "Infinity", "0x10", "1e-3", "0.0001"]) {
    assert.throws(() => parseLocalConfig({ FOLLOW_INTERVAL_HOURS: value }), /Invalid FOLLOW_INTERVAL_HOURS/);
  }

  assert.equal(parseLocalConfig({ HOST: "[::1]" }).host, "::1");
  assert.equal(parseLocalConfig({ HOST: " [::1] " }).host, "::1");
  assert.throws(() => parseLocalConfig({ HOST: "[]" }), /Invalid HOST/);
});

test("bind guard refuses non-loopback start and warns when explicitly allowed", async (t) => {
  const dir = tempDataDir();
  let local = null;
  t.after(async () => {
    if (local) await local.close();
    removeTempDir(dir);
  });
  assert.throws(
    () => configFor(dir, { HOST: "0.0.0.0" }),
    /ALLOW_UNAUTHENTICATED_BIND/,
  );
  // Even a hand-built config is checked by startLocalServer (defense in depth).
  await assert.rejects(
    () =>
      startLocalServer({
        ...configFor(dir),
        host: "0.0.0.0",
        allowUnauthenticatedBind: false,
      }),
    /ALLOW_UNAUTHENTICATED_BIND/,
  );

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  try {
    local = await startLocalServer(
      configFor(dir, { HOST: "0.0.0.0", ALLOW_UNAUTHENTICATED_BIND: "true", APP_NAME: "Local Bind Test" }),
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(local);
  assert.ok(local.port > 0);
  assert.ok(
    warnings.some((line) => /non-loopback/.test(line) && /ALLOW_UNAUTHENTICATED_BIND=true/.test(line)),
    "warns that an unauthenticated non-loopback bind is active",
  );
  const health = await fetch(urlFor(local, "/api/health", "127.0.0.1")).then((res) => res.json());
  assert.equal(health.ok, true);
  assert.equal(health.r2, true);
});

test("bracketed IPv6 loopback HOST is normalized and binds when available", async (t) => {
  assert.equal(parseLocalConfig({ HOST: "[::1]" }).host, "::1");
  const dir = tempDataDir();
  let local = null;
  t.after(async () => {
    if (local) await local.close();
    removeTempDir(dir);
  });
  try {
    local = await startLocalServer(configFor(dir, { HOST: "[::1]" }));
  } catch (err) {
    const code = err?.code;
    if (["EADDRNOTAVAIL", "EAFNOSUPPORT", "ENETUNREACH", "EPROTONOSUPPORT", "EACCES"].includes(code)) {
      t.skip(`IPv6 loopback unavailable: ${code}`);
      return;
    }
    throw err;
  }
  assert.equal(local.host, "::1");
  assert.ok(local.port > 0);
  let healthRes;
  try {
    healthRes = await fetch(urlFor(local, "/api/health"));
  } catch (err) {
    const code = err?.cause?.code ?? err?.code;
    if (["ECONNREFUSED", "EADDRNOTAVAIL", "ENETUNREACH"].includes(code)) {
      t.skip(`IPv6 loopback not reachable: ${code}`);
      return;
    }
    throw err;
  }
  assert.equal(healthRes.status, 200);
  assert.equal((await healthRes.json()).ok, true);
});

test("AUTH_MODE=none bypasses Access and AUTH_MODE=access rejects unauthenticated requests while CLI_TOKEN works", async (t) => {
  const openDir = tempDataDir();
  let open = null;
  t.after(async () => {
    if (open) await open.close();
    removeTempDir(openDir);
  });
  open = await startLocalServer(configFor(openDir, { APP_NAME: "Open Library" }));
  assert.equal(open.env.DEV_BYPASS_ACCESS, "true");
  assert.equal(open.env.ACCESS_TEAM_DOMAIN, "");
  const openWorks = await fetch(urlFor(open, "/api/works"));
  assert.equal(openWorks.status, 200);
  assert.ok(Array.isArray((await openWorks.json()).items));

  const securedDir = tempDataDir();
  let secured = null;
  t.after(async () => {
    if (secured) await secured.close();
    removeTempDir(securedDir);
  });
  secured = await startLocalServer(
    configFor(securedDir, {
      AUTH_MODE: "access",
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      ACCESS_AUD: "local-aud",
      CLI_TOKEN: "cli-secret",
    }),
  );
  assert.equal(secured.env.DEV_BYPASS_ACCESS, undefined);
  assert.equal(secured.env.ACCESS_TEAM_DOMAIN, "team.cloudflareaccess.com");
  assert.equal(secured.env.ACCESS_AUD, "local-aud");

  const unauth = await fetch(urlFor(secured, "/api/works"), { headers: { accept: "application/json" } });
  assert.ok([401, 403].includes(unauth.status), `got ${unauth.status}`);
  assert.equal((await unauth.json()).error.code, "unauthorized");

  const badToken = await fetch(urlFor(secured, "/api/works"), {
    headers: { "X-Library-CLI-Token": "wrong-secret" },
  });
  assert.ok([401, 403].includes(badToken.status));

  const withToken = await fetch(urlFor(secured, "/api/works"), {
    headers: { "X-Library-CLI-Token": "cli-secret" },
  });
  assert.equal(withToken.status, 200);
  assert.ok(Array.isArray((await withToken.json()).items));

  // Writes authorized by the CLI token work as well.
  const created = await fetch(urlFor(secured, "/api/works"), {
    method: "POST",
    headers: { "content-type": "application/json", "X-Library-CLI-Token": "cli-secret" },
    body: JSON.stringify({ title: "Token Work", kind: "note" }),
  });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).work.slug, "token-work");
});

test("health, works CRUD/search and media upload/serving including SVG CSP sandbox", async (t) => {
  const dir = tempDataDir();
  let local = null;
  t.after(async () => {
    if (local) await local.close();
    removeTempDir(dir);
  });
  local = await startLocalServer(configFor(dir, { APP_NAME: "Local Test Library" }));

  const healthRes = await fetch(urlFor(local, "/api/health"));
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.r2, true);
  assert.equal(health.app, "Local Test Library");

  const createRes = await fetch(urlFor(local, "/api/works"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Local Test Novel",
      author: "A. Writer",
      tags: ["local"],
      chapter: {
        title: "Opening",
        body: "# Opening\n\nA distinctive local harbor phrase lives here.\n\nSecond paragraph.",
      },
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.work.slug, "local-test-novel");
  assert.ok(created.chapter.id > 0);

  const detailRes = await fetch(urlFor(local, "/api/works/local-test-novel"));
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.work.title, "Local Test Novel");
  assert.equal(detail.chapters.length, 1);

  const searchRes = await fetch(urlFor(local, "/api/search?q=harbor"));
  assert.equal(searchRes.status, 200);
  const search = await searchRes.json();
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].workSlug, "local-test-novel");
  assert.match(search.items[0].snippet, /<mark>harbor<\/mark>/);

  const coverRes = await fetch(urlFor(local, "/api/works/local-test-novel/cover"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seed: "local-seed" }),
  });
  assert.equal(coverRes.status, 200);
  const cover = await coverRes.json();
  assert.equal(cover.coverUrl, "/api/media/covers/local-test-novel.svg");

  const svgRes = await fetch(urlFor(local, cover.coverUrl));
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get("Content-Type"), "image/svg+xml");
  assert.match(svgRes.headers.get("Content-Disposition"), /inline/);
  assert.match(svgRes.headers.get("Content-Security-Policy"), /sandbox/);
  assert.match(svgRes.headers.get("Content-Security-Policy"), /img-src data:/);
  assert.match(svgRes.headers.get("X-Content-Type-Options"), /nosniff/);
  assert.match(await svgRes.text(), /<svg/);

  await local.env.MEDIA_BUCKET.put("covers/pixel.png", new Uint8Array([137, 80, 78, 71]), {
    httpMetadata: { contentType: "image/png" },
  });
  const pngRes = await fetch(urlFor(local, "/api/media/covers/pixel.png"));
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get("Content-Type"), "image/png");
  assert.deepEqual([...new Uint8Array(await pngRes.arrayBuffer())], [137, 80, 78, 71]);
});

function countPrepared(db) {
  const originalPrepare = db.prepare.bind(db);
  const state = { calls: 0 };
  db.prepare = (...args) => {
    state.calls += 1;
    return originalPrepare(...args);
  };
  return state;
}

test("follow-cron is disabled by default and runs cleanly without overlapping when enabled", async (t) => {
  const defaultDir = tempDataDir();
  let disabled = null;
  t.after(async () => {
    if (disabled) await disabled.close();
    removeTempDir(defaultDir);
  });
  const disabledConfig = configFor(defaultDir);
  assert.equal(disabledConfig.followIntervalHours, 0);
  disabled = await startLocalServer(disabledConfig);
  const disabledQueries = countPrepared(disabled.env.DB);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(disabledQueries.calls, 0, "disabled follow-cron does not tick automatically");
  await disabled.triggerFollowTick();
  assert.ok(disabledQueries.calls >= 1, "manual tick queries the database");
  assert.equal((await fetch(urlFor(disabled, "/api/health"))).status, 200);

  const enabledDir = tempDataDir();
  let enabled = null;
  t.after(async () => {
    if (enabled) await enabled.close();
    removeTempDir(enabledDir);
  });
  const enabledConfig = configFor(enabledDir, { FOLLOW_INTERVAL_HOURS: String(1 / 3600) });
  assert.ok(enabledConfig.followIntervalHours > 0);
  enabled = await startLocalServer(enabledConfig);
  const enabledQueries = countPrepared(enabled.env.DB);

  // Concurrent manual ticks share the in-flight promise instead of overlapping.
  const first = enabled.triggerFollowTick();
  const second = enabled.triggerFollowTick();
  assert.equal(first, second, "follow ticks must never overlap");
  await first;
  const afterManual = enabledQueries.calls;
  assert.ok(afterManual >= 1, "manual tick queries the database");

  // The unref'd interval fires one second later and issues another follow query.
  const deadline = Date.now() + 3000;
  while (enabledQueries.calls <= afterManual && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(enabledQueries.calls > afterManual, "follow-cron timer invoked a tick");

  const healthRes = await fetch(urlFor(enabled, "/api/health"));
  assert.equal(healthRes.status, 200);
  assert.equal((await healthRes.json()).ok, true);
});

test("bundled dist/local-server.mjs starts, serves health and exits 0 on SIGTERM", async (t) => {
  const bundlePath = path.join(ROOT, "dist/local-server.mjs");
  await build({
    entryPoints: [path.join(ROOT, "src/local/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: bundlePath,
    logLevel: "silent",
  });
  assert.ok(existsSync(bundlePath), "local server bundle exists");

  const dir = tempDataDir();
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    removeTempDir(dir);
  });
  child = spawn(process.execPath, [bundlePath], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: dir,
      PUBLIC_DIR,
      MIGRATIONS_DIR,
      AUTH_MODE: "none",
      FOLLOW_INTERVAL_HOURS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out waiting for server startup\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 10_000);
    const onData = () => {
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on("data", onData);
    exited.then(({ code, signal }) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (code ${code}, signal ${signal})\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
    onData();
  });

  const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.r2, true);

  child.kill("SIGTERM");
  let shutdownTimer = null;
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => {
      shutdownTimer = setTimeout(() => reject(new Error("SIGTERM shutdown timed out")), 10_000);
    }),
  ]);
  if (shutdownTimer) clearTimeout(shutdownTimer);
  assert.equal(result.code, 0, `expected exit code 0, stderr: ${stderr}`);
  assert.equal(result.signal, null);
});
