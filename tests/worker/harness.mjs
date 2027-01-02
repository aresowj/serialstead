/** Shared Miniflare harness for Worker integration tests. */

import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Miniflare } from "miniflare";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "../..");
export const MIGRATIONS_DIR = path.join(ROOT, "migrations");
/** Every Wrangler migration in apply order (`wrangler d1 migrations apply`). */
export const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => path.join(MIGRATIONS_DIR, name));

let bundlePromise = null;
let aiStubPromise = null;

/** Bundle the Worker entry point once per test process. */
export function bundleWorker() {
  if (!bundlePromise) {
    bundlePromise = build({
      entryPoints: [path.join(ROOT, "src/worker/index.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      write: false,
      conditions: ["workerd", "worker", "browser"],
      logLevel: "silent",
    }).then((result) => result.outputFiles[0].text);
  }
  return bundlePromise;
}

export function migrationsSql() {
  return MIGRATIONS.map((file) => readFileSync(file, "utf8")).join("\n");
}

/**
 * Bundle one Worker module so a test can import TypeScript directly.
 * `node --test` cannot read .ts, and the shared logic (cover art) deserves unit
 * tests that do not go through HTTP.
 */
export async function bundleModule(relative) {
  const result = await build({
    entryPoints: [path.join(ROOT, relative)],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
    conditions: ["workerd", "worker", "browser"],
    logLevel: "silent",
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

/**
 * The Worker bundled through the AI-stub entry, cached like `bundleWorker()`.
 *
 * Miniflare var bindings must be JSON, so a stub `AI.run` *function* cannot be
 * handed to the Worker as a binding. This entry imports the real app and swaps
 * `env.AI` for a stub built from the JSON spec in the `AI_STUB` var, reporting
 * every call back to Node over the `AI_STUB_LOG` service binding so a test can
 * assert the model and the prompt. Only this test entry sees the stub: a
 * deployment bundles `src/worker/index.ts` directly.
 */
export function bundleWorkerWithAiStub() {
  if (!aiStubPromise) {
    aiStubPromise = build({
      stdin: {
        resolveDir: ROOT,
        sourcefile: "ai-stub-entry.mjs",
        loader: "js",
        contents: `
import app from "./src/worker/index.ts";

export default {
  async fetch(request, env, ctx) {
    let spec = null;
    try {
      spec = env.AI_STUB ? JSON.parse(env.AI_STUB) : null;
    } catch {
      spec = null;
    }
    const ai = {
      run: async (model, input) => {
        // Multipart inputs (the image models) carry a stream body that JSON
        // cannot log; parse it back into fields so tests assert the prompt
        // the same way they assert JSON inputs. The stub never forwards the
        // body, so consuming the stream here is safe.
        let logged = input;
        if (input && input.multipart && input.multipart.body) {
          const form = await new Response(input.multipart.body, {
            headers: { "content-type": input.multipart.contentType },
          }).formData();
          const fields = {};
          for (const [key, value] of form.entries()) fields[key] = value;
          logged = { multipart: { fields } };
        }
        if (env.AI_STUB_LOG) {
          await env.AI_STUB_LOG.fetch(
            new Request("https://ai.stub.test/call", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ model, input: logged }),
            }),
          );
        }
        if (spec && spec.error) throw new Error(spec.error);
        return spec ? spec.response : undefined;
      },
    };
    const patched = new Proxy(env, {
      get: (target, key) => (key === "AI" ? ai : target[key]),
      has: (target, key) => key === "AI" || key in target,
    });
    return app.fetch(request, patched, ctx);
  },
};
`,
      },
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      write: false,
      conditions: ["workerd", "worker", "browser"],
      logLevel: "silent",
    }).then((result) => result.outputFiles[0].text);
  }
  return aiStubPromise;
}

/**
 * Apply every migration in order, statement by statement.
 * D1's exec() is line-oriented; `wrangler d1 migrations apply` does the same.
 */
export async function applySchema(db) {
  for (const file of MIGRATIONS) {
    const sql = readFileSync(file, "utf8")
      .replace(/^\s*--.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const statements = sql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await db.prepare(statement).run();
    }
  }
}

export function publicAsset(request) {
  const url = new URL(request.url);
  let rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  if (rel.startsWith("assets/") || rel.startsWith("fonts/") || rel === "index.html" || rel === "sw.js" || rel === "manifest.webmanifest" || rel === "favicon.svg" || rel.startsWith("icons/")) {
    const file = path.join(ROOT, "public", rel);
    if (existsSync(file)) {
      const type = rel.endsWith(".js")
        ? "text/javascript"
        : rel.endsWith(".css")
          ? "text/css"
          : rel.endsWith(".html")
            ? "text/html"
            : rel.endsWith(".json") || rel.endsWith(".webmanifest")
              ? "application/manifest+json"
              : rel.endsWith(".png")
                ? "image/png"
                : rel.endsWith(".svg")
                  ? "image/svg+xml"
                  : rel.endsWith(".woff2")
                    ? "font/woff2"
                    : "text/plain";
      return new Response(readFileSync(file), { headers: { "Content-Type": type } });
    }
  }
  return new Response("not found", { status: 404 });
}

/**
 * Bundle the Worker for the local Node backend, exposing the Access JWKS cache
 * reset so each adapter-backed worker starts from the same clean state as a
 * fresh Miniflare isolate.
 */
let localWorkerScriptPromise = null;
let localWorkerImportSeq = 0;
function localWorkerScript() {
  if (!localWorkerScriptPromise) {
    localWorkerScriptPromise = build({
      stdin: {
        resolveDir: ROOT,
        sourcefile: "local-worker-entry.mjs",
        loader: "js",
        contents: `
import app from "./src/worker/index.ts";
export default app;
`,
      },
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      write: false,
      conditions: ["workerd", "worker", "browser"],
      logLevel: "silent",
    }).then((result) => Buffer.from(result.outputFiles[0].text).toString("base64"));
  }
  return localWorkerScriptPromise;
}

/**
 * Like Miniflare, give each local worker its own module instance so module
 * state (Access JWKS cache, fetch rate-limit counters) does not leak between
 * tests. The URL fragment makes Node treat each data URL as a distinct module.
 */
async function localWorkerModule() {
  const encoded = await localWorkerScript();
  localWorkerImportSeq += 1;
  return import(`data:text/javascript;base64,${encoded}#local-${localWorkerImportSeq}`);
}

/** Per-request outbound fetch routing for the local backend. */
const outboundContext = new AsyncLocalStorage();
let originalFetch = null;
let fetchPatched = false;

function patchGlobalFetch() {
  if (fetchPatched) return;
  fetchPatched = true;
  originalFetch = globalThis.fetch;
  globalThis.fetch = function patchedFetch(input, init) {
    const handler = outboundContext.getStore();
    if (typeof handler === "function") return handler(input, init);
    return originalFetch.call(globalThis, input, init);
  };
}

function buildLocalAi(spec, aiCalls) {
  return {
    async run(model, input) {
      let logged = input;
      if (input && input.multipart && input.multipart.body) {
        const form = await new Response(input.multipart.body, {
          headers: { "content-type": input.multipart.contentType },
        }).formData();
        const fields = {};
        for (const [key, value] of form.entries()) {
          // Node's multipart parser normalizes field newlines to CRLF;
          // workerd's binding preserves the submitted prompt as written.
          fields[key] = typeof value === "string" ? value.replace(/\r\n/g, "\n") : value;
        }
        logged = { multipart: { fields } };
      }
      aiCalls.push({ model, input: logged });
      if (spec && spec.error) throw new Error(spec.error);
      return spec ? spec.response : undefined;
    },
  };
}

/**
 * Local Node backend: bundled Worker + node:sqlite D1 adapter + filesystem R2
 * adapter + FsAssetsAdapter, with AI left unbound unless a stub is requested.
 */
async function createLocalWorker(opts) {
  const [{ D1Adapter }, { FsR2Adapter }, { FsAssetsAdapter }, workerModule] = await Promise.all([
    import("../../src/local/d1.ts"),
    import("../../src/local/r2.ts"),
    import("../../src/local/assets.ts"),
    localWorkerModule(),
  ]);
  patchGlobalFetch();

  const dir = mkdtempSync(path.join(tmpdir(), "serialstead-worker-"));
  const db = new D1Adapter(path.join(dir, "library.sqlite3"));
  await applySchema(db);
  const r2 = opts.noR2 ? null : new FsR2Adapter(path.join(dir, "media"));
  const assets = new FsAssetsAdapter(path.join(ROOT, "public"));

  const aiCalls = [];
  const bindings = {
    APP_NAME: "Test Library",
    APP_SHORT_NAME: "Test",
    DEV_BYPASS_ACCESS: opts.devBypass === false ? "false" : "true",
    CLI_TOKEN: opts.cliToken ?? "",
    ...(opts.bindings ?? {}),
  };
  if (opts.accessTeam) {
    bindings.ACCESS_TEAM_DOMAIN = opts.accessTeam;
    bindings.ACCESS_AUD = opts.accessAud ?? "test-aud";
    bindings.DEV_BYPASS_ACCESS = "false";
  }
  const env = {
    ...bindings,
    DB: db,
    ASSETS: assets,
    MEDIA_BUCKET: r2 ?? undefined,
    AI: opts.ai ? buildLocalAi(opts.ai, aiCalls) : undefined,
  };

  let outboundHandler = null;
  if (opts.fetchMock) {
    const { fetch: undiciFetch } = await import("undici");
    outboundHandler = (input, init) => {
      const target = input instanceof Request ? input : String(input);
      return undiciFetch(target, { ...init, dispatcher: opts.fetchMock });
    };
  } else if (opts.jwksHandler) {
    outboundHandler = (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      if (url.pathname === "/cdn-cgi/access/certs") return opts.jwksHandler(request);
      return new Response("not found", { status: 404 });
    };
  }

  const pending = new Set();
  const ctx = {
    waitUntil(promise) {
      const tracked = Promise.resolve(promise);
      pending.add(tracked);
      tracked.then(
        () => pending.delete(tracked),
        () => pending.delete(tracked),
      );
    },
    passThroughOnException() {},
  };
  const app = workerModule.default;

  return {
    mf: null,
    db,
    r2,
    aiCalls,
    fetch: (pathOrUrl, init) => {
      const url = String(pathOrUrl).startsWith("http")
        ? String(pathOrUrl)
        : `https://library.test${String(pathOrUrl)}`;
      const request = new Request(url, init);
      return outboundContext.run(outboundHandler, () => app.fetch(request, env, ctx));
    },
    dispose: async () => {
      await Promise.allSettled([...pending]);
      try {
        db.checkpointAndClose();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Create a Miniflare instance with D1 + R2 + a fake Assets binding.
 * Set `WORKER_BACKEND=local` to run the same suite against the local Node
 * adapters instead of Miniflare.
 * @param {object} opts
 * @param {string} [opts.accessTeam]  team domain (without scheme); omit for dev bypass
 * @param {string} [opts.accessAud]
 * @param {boolean} [opts.devBypass]
 * @param {boolean} [opts.noR2] omit the MEDIA_BUCKET binding (storeBody must fail on large chapters)
 * @param {Function} [opts.jwksHandler] (request) => Response for JWKS
 * @param {import("undici").MockAgent} [opts.fetchMock] undici MockAgent for outbound fetch (mutually exclusive with jwksHandler)
 * @param {object} [opts.ai] stub the Workers AI binding: `{response}` is what
 *   `AI.run()` answers (a string, or the object the model would return),
 *   `{error}` makes it throw. Calls land in the returned `aiCalls`.
 * @param {object} [opts.bindings]
 */
export async function createWorker(opts = {}) {
  const backend = opts.backend ?? process.env.WORKER_BACKEND ?? "miniflare";
  if (backend === "local") return createLocalWorker(opts);
  if (backend !== "miniflare") throw new Error(`Unknown WORKER_BACKEND: ${backend}`);

  const script = opts.ai ? await bundleWorkerWithAiStub() : await bundleWorker();
  const aiCalls = [];
  const bindings = {
    APP_NAME: "Test Library",
    APP_SHORT_NAME: "Test",
    DEV_BYPASS_ACCESS: opts.devBypass === false ? "false" : "true",
    CLI_TOKEN: opts.cliToken ?? "",
    ...(opts.ai ? { AI_STUB: JSON.stringify(opts.ai) } : {}),
    ...(opts.bindings ?? {}),
  };
  if (opts.accessTeam) {
    bindings.ACCESS_TEAM_DOMAIN = opts.accessTeam;
    bindings.ACCESS_AUD = opts.accessAud ?? "test-aud";
    bindings.DEV_BYPASS_ACCESS = "false";
  }

  const mf = new Miniflare({
    modules: true,
    script,
    modulesRoot: ROOT,
    compatibilityDate: "2026-06-01",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    ...(opts.noR2 ? {} : { r2Buckets: ["MEDIA_BUCKET"] }),
    bindings,
    serviceBindings: {
      ASSETS: (request) => publicAsset(request),
      ...(opts.ai
        ? {
            AI_STUB_LOG: async (request) => {
              aiCalls.push(await request.json());
              return new Response("ok");
            },
          }
        : {}),
    },
    ...(opts.fetchMock
      ? { fetchMock: opts.fetchMock }
      : opts.jwksHandler
        ? {
            outboundService: async (request) => {
              const url = new URL(request.url);
              if (url.pathname === "/cdn-cgi/access/certs") return opts.jwksHandler(request);
              return new Response("not found", { status: 404 });
            },
          }
        : {}),
  });

  const db = await mf.getD1Database("DB");
  await applySchema(db);

  return {
    mf,
    db,
    r2: opts.noR2 ? null : await mf.getR2Bucket("MEDIA_BUCKET"),
    /** Every stubbed `AI.run()` call: `{model, input}`, oldest first. */
    aiCalls,
    fetch: (pathOrUrl, init) => {
      const url = String(pathOrUrl).startsWith("http")
        ? String(pathOrUrl)
        : `https://library.test${String(pathOrUrl)}`;
      return mf.dispatchFetch(url, init);
    },
    dispose: () => mf.dispose(),
  };
}

// ---- Seed helpers -------------------------------------------------------------
export function ts(offsetSeconds = 0) {
  return new Date(Date.now() + offsetSeconds * 1000).toISOString();
}

export async function seedWork(db, opts = {}) {
  const {
    slug = "test-novel",
    title = "Test Novel",
    author = "Anon",
    kind = "novel",
    status = "completed",
    summary = null,
    tags = [],
    chapters = [
      {
        slug: "001-first",
        title: "First Chapter",
        number: 1,
        volume: 1,
        body: "# First\n\nHello world. This is the first paragraph with a distinctive phrase.\n\nSecond paragraph here.",
      },
    ],
    progress = null,
    collections = [],
    now = new Date().toISOString(),
  } = opts;

  const work = await db
    .prepare(
      `INSERT INTO works (slug, title, author, kind, status, summary, word_count_total, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?) RETURNING id`,
    )
    .bind(slug, title, author, kind, status, summary, now, now)
    .first();
  const workId = work.id;

  for (const tag of tags) {
    await db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).bind(tag).run();
    await db
      .prepare(`INSERT OR IGNORE INTO work_tags (work_id, tag_id) SELECT ?, id FROM tags WHERE name = ?`)
      .bind(workId, tag)
      .run();
  }
  for (const [idx, cSlug] of collections.entries()) {
    await db.prepare(`INSERT OR IGNORE INTO collections (slug, title, created_at, updated_at) VALUES (?, ?, ?, ?)`)
      .bind(cSlug, cSlug, now, now)
      .run();
    await db.prepare(`INSERT OR IGNORE INTO collection_works (collection_id, work_id, position) SELECT id, ?, ? FROM collections WHERE slug = ?`)
      .bind(workId, idx, cSlug)
      .run();
  }

  const inserted = [];
  for (const [i, ch] of chapters.entries()) {
    const number = ch.number ?? i + 1;
    const chapter = await db
      .prepare(
        `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(workId, ch.volume ?? 1, ch.volumeLabel ?? null, number, ch.slug, ch.title, now)
      .first();
    const chapterId = chapter.id;

    const versions = [];
    const bodies = ch.versions ?? [ch.body ?? ""];
    for (const [vIdx, body] of bodies.entries()) {
      const versionNum = vIdx + 1;
      const hash = ch.hashes?.[vIdx] ?? `hash-${slug}-${ch.slug}-${versionNum}`;
      const version = await db
        .prepare(
          `INSERT INTO chapter_versions
             (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .bind(
          chapterId,
          versionNum,
          hash,
          "inline",
          body,
          null,
          (body.match(/\S+/g) ?? []).length,
          `${ch.slug}.md`,
          now,
        )
        .first();
      versions.push({ id: version.id, num: versionNum, hash, body });
    }

    const active = ch.activeVersion ?? versions[versions.length - 1].num;
    const activeRow = versions.find((v) => v.num === active);
    await db.prepare(`UPDATE chapters SET active_version_id = ? WHERE id = ?`).bind(activeRow.id, chapterId).run();
    await db
      .prepare(
        `INSERT INTO chapters_fts (work_slug, chapter_slug, title, body_text) VALUES (?, ?, ?, ?)`,
      )
      .bind(slug, ch.slug, ch.title, activeRow.body)
      .run();

    inserted.push({ id: chapterId, slug: ch.slug, versions });
  }

  await db
    .prepare(
      `UPDATE works SET word_count_total = (
         SELECT COALESCE(SUM(cv.word_count),0) FROM chapters c
         JOIN chapter_versions cv ON cv.id = c.active_version_id
         WHERE c.work_id = works.id AND c.archived_at IS NULL) WHERE id = ?`,
    )
    .bind(workId)
    .run();

  if (progress) {
    await db
      .prepare(`INSERT INTO reading_progress (work_id, chapter_id, paragraph_index, scroll_ratio, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(workId, inserted[progress.chapterIndex ?? 0].id, progress.paragraphIndex ?? 0, progress.scrollRatio ?? 0.25, now)
      .run();
  }

  return { workId, chapters: inserted };
}

export async function seedBookmark(db, opts) {
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `INSERT INTO bookmarks
        (work_id, chapter_id, version_id, kind, paragraph_index, char_offset, scroll_ratio,
         quote_exact, quote_prefix, quote_suffix, label, note, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      opts.workId,
      opts.chapterId,
      opts.versionId,
      opts.kind ?? "place",
      opts.paragraphIndex ?? 0,
      opts.charOffset ?? 0,
      opts.scrollRatio ?? 0.1,
      opts.quoteExact ?? null,
      opts.quotePrefix ?? null,
      opts.quoteSuffix ?? null,
      opts.label ?? null,
      opts.note ?? null,
      opts.color ?? "amber",
      opts.createdAt ?? now,
      now,
    )
    .first();
  return { id: row.id };
}

export function jsonBody(res) {
  return res.json();
}

export async function jsonRequest(fetchFn, path, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers: { accept: "application/json", ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return fetchFn(path, init);
}
