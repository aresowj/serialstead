import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { AiAssistError, COVER_PROMPT_CHARS, PARAGRAPH_PROMPT_CHARS, artOptionsFrom, suggestForWork } from "./ai";
import { authenticate, cliTokenMatches, type AccessIdentity } from "./auth";
import {
  addChapter,
  combineChapters,
  createBookmark,
  createChapterVersion,
  createTag,
  createTagAlias,
  createWork,
  deleteBookmark,
  deleteChapter,
  deleteChapters,
  deleteParagraphIllustration,
  deleteTag,
  deleteTagAlias,
  deleteWork,
  deleteWorksByTag,
  generateParagraphIllustration,
  generateWorkAiCover,
  listWorkAiCovers,
  prepareParagraphIllustration,
  prepareWorkAiCover,
  generateWorkCover,
  saveWorkAiCover,
  listWorksMissingAiCover,
  listWorksMissingSummaryOrTags,
  listWorksWithShortChapters,
  MIN_CHAPTER_CHARS,
  SHORT_CHAPTERS_PAGE,
  getChapterPayload,
  getTaxonomy,
  getVersionSnapshot,
  getWorkDetail,
  importWork,
  listChapterBookmarks,
  listChapterVersions,
  listGlobalBookmarks,
  listWorkBookmarks,
  listWorks,
  mergeTags,
  renameTag,
  reorderChapters,
  rollbackChapter,
  searchChapters,
  setWorkFavorite,
  setWorkTags,
  splitChapter,
  updateBookmark,
  updateChapter,
  updateWork,
  upsertProgress,
} from "./db";
import type { AddChapterInput, CreateWorkInput, UpdateChapterInput, UpdateWorkInput } from "./db";
import { fetchForImport, tocRateLimited } from "./fetchproxy";
import { followWork, runFollow, type CrawlFetcher } from "./follow";
import { discoverToc, fetchTocChapters } from "./tocimport";
import type { Env } from "./lib";
import { apiError, clampInt, clampRatio, decodeCursor, json, parseId } from "./lib";

type AppEnv = { Bindings: Env; Variables: { identity: AccessIdentity } };

const app = new Hono<AppEnv>();

const SAFE_MEDIA_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml",
  "audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg",
  "video/mp4", "video/webm", "application/pdf",
]);

const SECURITY_HEADERS: Record<string, string> = {
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet, noimageindex",
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "interest-cohort=(), browsing-topics=()",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; manifest-src 'self'; worker-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  // Routes that serve untrusted media may need a stricter, route-specific CSP.
  const override = headers.get("X-Library-CSP");
  if (override) {
    headers.set("Content-Security-Policy", override);
    headers.delete("X-Library-CSP");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

app.use("*", async (c, next) => {
  await next();
  const res = withSecurityHeaders(c.res);
  c.res = res;
});

app.get("/robots.txt", (c) =>
  new Response("User-agent: *\nDisallow: /\n", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  }),
);

// ---- HTML shell routes (SPA) -------------------------------------------------
export const SHELL_ROUTES = ["/", "/library", "/bookmarks", "/search", "/import", "/settings", "/w/:slug", "/w/:slug/:chapter"];

export async function renderShell(c: Context<AppEnv>, demo = false): Promise<Response> {
  const url = new URL(c.req.url);
  const asset = await c.env.ASSETS.fetch(new Request(new URL("/index.html", url), { headers: c.req.raw.headers }));
  if (asset.status !== 200) {
    return new Response("UI build missing. Run `npm run build:ui`.", { status: 500 });
  }
  let html = await asset.text();
  if (demo) html = html.replace("<html ", "<html data-demo ");
  const appName = escapeHtml(c.env.APP_NAME || "Serialstead");
  html = html.replaceAll("%APP_NAME%", appName).replaceAll("%APP_TITLE%", escapeHtml(c.env.APP_NAME || "Serialstead"));
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

for (const route of SHELL_ROUTES) {
  app.get(route, async (c) => {
    const auth = await authenticate(c.req.raw, c.env);
    if (!auth.ok) return denyHtml(c, auth.status, auth.reason);
    return renderShell(c);
  });
}

function denyHtml(c: Context<AppEnv>, status: number, reason: string): Response {
  const wantedHtml = (c.req.header("accept") ?? "").includes("text/html");
  if (!wantedHtml) return apiError(status, "unauthorized", reason);
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="robots" content="noindex, nofollow"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Not available</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#111;color:#eee;padding:24px}
main{max-width:34rem}h1{font-size:1.25rem;font-weight:600}code{background:#222;padding:.15rem .35rem;border-radius:.25rem}</style>
</head><body><main><h1>This library is private</h1>
<p>${escapeHtml(reason)}</p>
<p>Access is granted through Cloudflare Access. If you reached this page from a bookmark,
reload after signing in at the protected hostname.</p></main></body></html>`;
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// ---- API auth ---------------------------------------------------------------
/** CSRF hardening for cookie-authenticated writes. */
app.use("/api/*", async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const origin = c.req.header("Origin");
    if (origin) {
      try {
        if (new URL(origin).origin !== new URL(c.req.url).origin) {
          return apiError(403, "cross_origin", "Cross-origin writes are not allowed");
        }
      } catch {
        return apiError(403, "bad_origin", "Malformed Origin header");
      }
    }
  }
  await next();
});

const requireAccess: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Optional shared secret for local automation (scripts/library_cli.py export).
  // On a deployed Worker the hostname is additionally gated by Cloudflare Access,
  // so this token never replaces the edge gate; it only authorizes API calls
  // that already reached the Worker.
  if (cliTokenMatches(c.req.header("X-Library-CLI-Token") ?? null, c.env.CLI_TOKEN)) {
    c.set("identity", { email: "cli", bypass: true });
    await next();
    return;
  }
  const auth = await authenticate(c.req.raw, c.env);
  if (!auth.ok) return apiError(auth.status, "unauthorized", auth.reason);
  c.set("identity", auth.identity);
  await next();
};

/** Writes are Access-gated by the global middleware above. */
const requireWrite: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("identity")) return apiError(401, "unauthorized", "Authentication required");
  await next();
};

/**
 * Chapter routes are scoped to a work, so an id from another work must not
 * resolve. Returns the parsed id, or a ready error response.
 */
async function resolveChapterId(
  c: Context<AppEnv>,
  workSlug: string,
  rawId: string,
): Promise<number | Response> {
  const id = parseId(rawId);
  if (!id) return apiError(400, "bad_id", "Invalid chapter id");
  const row = await c.env.DB.prepare(
    `SELECT c.id FROM chapters c JOIN works w ON w.id = c.work_id WHERE c.id = ? AND w.slug = ?`,
  )
    .bind(id, workSlug)
    .first<{ id: number }>();
  if (!row) return apiError(404, "not_found", "Chapter not found");
  return Number(row.id);
}

app.use("/api/*", requireAccess);

app.get("/api/health", (c) =>
  json({
    ok: true,
    app: c.env.APP_NAME ?? "Serialstead",
    r2: Boolean(c.env.MEDIA_BUCKET),
    time: new Date().toISOString(),
  }),
);

app.get("/api/taxonomy", async (c) => json(await getTaxonomy(c.env)));

app.get("/api/works", async (c) => {
  const cursor = decodeCursor(c.req.query("cursor"), (v): v is { id: number; p?: string } => {
    const o = v as { id?: unknown; p?: unknown };
    return typeof o?.id === "number" && Number.isSafeInteger(o.id) && o.id >= 0 && (o.p === undefined || typeof o.p === "string");
  });
  if (c.req.query("cursor") && !cursor) return apiError(400, "bad_cursor", "Malformed cursor");
  const limit = clampInt(c.req.query("limit"), 1, 100, 24);
  const result = await listWorks(c.env, {
    kind: c.req.query("kind"),
    status: c.req.query("status"),
    tag: c.req.query("tag"),
    collection: c.req.query("collection"),
    favorite: ["1", "true", "yes"].includes((c.req.query("favorite") ?? "").toLowerCase()),
    q: c.req.query("q")?.trim() || undefined,
    sort:
      c.req.query("sort") === "random"
        ? "random"
        : c.req.query("sort") === "progress"
        ? "progress"
        : c.req.query("sort") === "updated"
          ? "updated"
          : "id",
    cursor,
    limit,
  });
  return json(result);
});

app.get("/api/works/:slug", async (c) => {
  const detail = await getWorkDetail(c.env, c.req.param("slug"));
  if (!detail) return apiError(404, "not_found", "Work not found");
  return json(detail);
});

app.get("/api/works/:slug/chapters/:chapterSlug", async (c) => {
  try {
    const payload = await getChapterPayload(c.env, c.req.param("slug"), c.req.param("chapterSlug"));
    if (!payload) return apiError(404, "not_found", "Chapter not found");
    return json(payload);
  } catch (err) {
    return apiError(500, "chapter_read_failed", (err as Error).message);
  }
});

app.get("/api/works/:slug/chapters/:id/versions", async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const versions = await listChapterVersions(c.env, id);
  if (!versions) return apiError(404, "not_found", "Chapter not found");
  return json(versions);
});

app.get("/api/works/:slug/chapters/:id/versions/:versionNum", async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const versionNum = parseId(c.req.param("versionNum"));
  if (!versionNum) return apiError(400, "bad_id", "Invalid version");
  const snapshot = await getVersionSnapshot(c.env, id, versionNum);
  if (!snapshot) return apiError(404, "not_found", "Version not found");
  return json(snapshot);
});

// ---- Web CRUD: works, chapters, tags ---------------------------------------
function workInput(body: Record<string, unknown>): CreateWorkInput {
  const chapter = body.chapter && typeof body.chapter === "object" ? (body.chapter as Record<string, unknown>) : null;
  return {
    title: typeof body.title === "string" ? body.title : "",
    author: typeof body.author === "string" ? body.author : body.author === null ? null : undefined,
    kind: typeof body.kind === "string" ? body.kind : undefined,
    status: typeof body.status === "string" ? body.status : undefined,
    summary: typeof body.summary === "string" ? body.summary : body.summary === null ? null : undefined,
    lang: body.lang === undefined ? undefined : (body.lang as string | null),
    tags: "tags" in body ? (Array.isArray(body.tags) ? body.tags.map((tag) => String(tag)) : (body.tags as string[])) : undefined,
    chapter:
      chapter && typeof chapter.body === "string"
        ? { title: typeof chapter.title === "string" ? chapter.title : undefined, body: chapter.body }
        : undefined,
  };
}

app.post("/api/works", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const result = await createWork(c.env, workInput(body));
  if (!result.ok) return apiError(result.status, "work_failed", result.message);
  return json(result, 201);
});

app.patch("/api/works/:slug", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const patch: UpdateWorkInput = {};
  if ("slug" in body) patch.slug = String(body.slug ?? "");
  if ("title" in body) patch.title = String(body.title ?? "");
  if ("author" in body) patch.author = body.author === null ? null : String(body.author ?? "");
  if ("kind" in body) patch.kind = String(body.kind ?? "");
  if ("status" in body) patch.status = String(body.status ?? "");
  if ("summary" in body) patch.summary = body.summary === null ? null : String(body.summary ?? "");
  if ("lang" in body) patch.lang = body.lang as string | null;
  if ("sourceUrl" in body) patch.sourceUrl = body.sourceUrl === null ? null : String(body.sourceUrl ?? "");
  if ("tags" in body) patch.tags = (Array.isArray(body.tags) ? body.tags.map((tag) => String(tag)) : body.tags) as string[];
  const result = await updateWork(c.env, c.req.param("slug"), patch);
  if (!result.ok) return apiError(result.status, "work_update_failed", result.message);
  return json(result);
});

app.delete("/api/works/:slug", requireWrite, async (c) => {
  const result = await deleteWork(c.env, c.req.param("slug"));
  if (!result.ok) return apiError(result.status, "work_delete_failed", result.message);
  return json(result);
});

/**
 * Roll a new procedural cover. No body needed; `{"seed": "..."}` pins the result,
 * which is how the cross-language parity fixtures are reproduced.
 */
/**
 * Star a work. Its own endpoint rather than a `favorite` key on the metadata PATCH:
 * an annotation must not bump `updated_at`, and the cards already know the
 * current state, so this is a plain set (idempotent, never a read-modify-write).
 */
app.put("/api/works/:slug/favorite", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  if (typeof body.favorite !== "boolean") return apiError(400, "bad_favorite", "favorite must be a boolean");
  const result = await setWorkFavorite(c.env, c.req.param("slug"), body.favorite);
  if (!result.ok) return apiError(result.status, "favorite_failed", result.message);
  return json(result);
});

app.post("/api/works/:slug/cover", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  let seed: string | undefined;
  if (body && "seed" in body) {
    const raw = typeof body.seed === "string" ? body.seed.trim() : "";
    if (!raw || raw.length > 128) return apiError(400, "bad_seed", "seed must be 1-128 characters");
    seed = raw;
  }
  const result = await generateWorkCover(c.env, c.req.param("slug"), { seed });
  if (!result.ok) return apiError(result.status, "cover_failed", result.message);
  return json(result);
});

app.post("/api/works/:slug/chapters", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  if (typeof body.body !== "string") return apiError(400, "bad_body", "body is required");
  const input: AddChapterInput = {
    title: typeof body.title === "string" ? body.title : undefined,
    body: body.body,
    volumeNum: "volumeNum" in body ? Number(body.volumeNum) : undefined,
    volumeLabel:
      "volumeLabel" in body && body.volumeLabel !== null ? String(body.volumeLabel ?? "") : body.volumeLabel === null ? null : undefined,
  };
  const result = await addChapter(c.env, c.req.param("slug"), input);
  if (!result.ok) return apiError(result.status, "chapter_failed", result.message);
  return json(result, 201);
});

app.patch("/api/works/:slug/chapters/:id", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const patch: UpdateChapterInput = {};
  if ("title" in body) patch.title = String(body.title ?? "");
  if ("volumeNum" in body) patch.volumeNum = Number(body.volumeNum);
  if ("chapterNumber" in body) patch.chapterNumber = Number(body.chapterNumber);
  if ("volumeLabel" in body) patch.volumeLabel = body.volumeLabel === null ? null : String(body.volumeLabel ?? "");
  const result = await updateChapter(c.env, id, patch);
  if (!result.ok) return apiError(result.status, "chapter_update_failed", result.message);
  return json(result);
});

app.delete("/api/works/:slug/chapters/:id", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const result = await deleteChapter(c.env, id);
  if (!result.ok) return apiError(result.status, "chapter_delete_failed", result.message);
  return json(result);
});

app.put("/api/works/:slug/tags", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  if (!Array.isArray(body.tags)) return apiError(400, "bad_body", "tags must be an array of strings");
  const result = await setWorkTags(c.env, c.req.param("slug"), body.tags.map((tag) => String(tag)));
  if (!result.ok) return apiError(result.status, "tags_failed", result.message);
  return json(result);
});

/**
 * Draft a summary and tag suggestions with Workers AI. Opt-in and deliberately
 * write-free: the reader applies what they accept through the ordinary PATCH
 * and PUT routes above, so a model's mistake never reaches the library by
 * itself. No body needed; nothing is logged about the sampled text.
 */
app.post("/api/works/:slug/ai/suggest", requireWrite, async (c) => {
  try {
    return json(await suggestForWork(c.env, c.req.param("slug")));
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    return apiError(502, "ai_failed", "The AI assist failed");
  }
});

/**
 * The review step before an AI cover: auto-drafts and saves a summary when the
 * work has none (reviewing the prompt is the consent — no question asked), and
 * returns the prompt with the reader's scene options folded in. `redraft: true`
 * re-summarizes a work that already has a summary. Paints nothing.
 */
app.post("/api/works/:slug/ai/cover/prepare", requireWrite, async (c) => {
  try {
    const body = (await readJson(c)) as Record<string, unknown> | null;
    const options = artOptionsFrom(body);
    const result = await prepareWorkAiCover(c.env, c.req.param("slug"), options, body?.redraft === true);
    if (!result.ok) return apiError(result.status, "cover_failed", result.message);
    return json(result);
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    return apiError(502, "ai_failed", "The AI cover failed");
  }
});

/**
 * Paint a *candidate* cover with Workers AI. Opt-in and write-gated like the
 * assist; the only caller is the work page's AI cover button. It never runs on
 * import, never touches `works.cover_r2_key` or `updated_at`: the candidate is
 * stored on its own key until `POST …/ai/covers/:id/save` promotes it. The body
 * may carry the reader-reviewed `{prompt}` from the prepare step; without one
 * the stored fields build it.
 */
app.get("/api/works/:slug/ai/covers", requireWrite, async (c) => {
  const result = await listWorkAiCovers(c.env, c.req.param("slug"));
  if (!result.ok) return apiError(result.status, "cover_failed", result.message);
  return json(result);
});

/**
 * Promote one painted candidate to the work's cover. The object is already in
 * R2, so this is a pointer update plus removing the candidate row; a previous
 * generated cover is deleted, a user-supplied one is not.
 */
app.post("/api/works/:slug/ai/covers/:id/save", requireWrite, async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return apiError(400, "bad_id", "Invalid cover id");
  const result = await saveWorkAiCover(c.env, c.req.param("slug"), id);
  if (!result.ok) return apiError(result.status, "cover_failed", result.message);
  return json(result);
});

/**
 * The works a bulk "paint missing covers" run still has to do. Read-only; the
 * settings page then drives prepare → paint → save per work, one request each,
 * so no single Worker invocation has to paint the whole library.
 */
app.get("/api/ai/covers/missing", requireWrite, async (c) => json(await listWorksMissingAiCover(c.env)));

/** Works a bulk "summarize and tag" run still has to fill in (read-only). */
/**
 * Short chapters for cleanup, one page at a time: `min` characters (default
 * 1000), `limit` per page (default 50, max 100), `offset`. Read-only.
 */
app.get("/api/chapters/short", requireWrite, async (c) =>
  json(
    await listWorksWithShortChapters(
      c.env,
      clampInt(c.req.query("min"), 1, 100000, MIN_CHAPTER_CHARS),
      clampInt(c.req.query("limit"), 1, 100, SHORT_CHAPTERS_PAGE),
      clampInt(c.req.query("offset"), 0, 10_000_000, 0),
    ),
  ),
);
app.get("/api/ai/suggest/missing", requireWrite, async (c) => json(await listWorksMissingSummaryOrTags(c.env)));

app.post("/api/works/:slug/ai/cover", requireWrite, async (c) => {
  try {
    const body = (await readJson(c)) as Record<string, unknown> | null;
    let prompt: string | undefined;
    if (body && body.prompt !== undefined) {
      if (typeof body.prompt !== "string") return apiError(400, "bad_body", "prompt must be a string");
      prompt = body.prompt.trim();
      if (!prompt) return apiError(400, "bad_body", "prompt cannot be empty");
      if (prompt.length > COVER_PROMPT_CHARS) {
        return apiError(400, "bad_body", `prompt must be ${COVER_PROMPT_CHARS} characters or fewer`);
      }
    }
    const result = await generateWorkAiCover(c.env, c.req.param("slug"), prompt);
    if (!result.ok) return apiError(result.status, "cover_failed", result.message);
    return json(result);
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    return apiError(502, "ai_failed", "The AI cover failed");
  }
});

/**
 * Paint one paragraph with Workers AI: the reader's *Illustrate* mode on a
 * chapter. Three routes, in the same opt-in shape as the AI cover:
 *
 *   POST .../illustrations/prepare  — the prompt to review; writes nothing.
 *   POST .../illustrations          — paint and store it; `{prompt}` is the
 *                                     reviewed text, absent means the prepared
 *                                     prompt is rebuilt from the paragraph.
 *   DELETE .../illustrations/:index — remove the photo and its object.
 *
 * The paragraph is resolved server-side from the active version by block index,
 * never taken from the request body, so a caller can only choose a paragraph the
 * work actually contains. Like artwork elsewhere, painting leaves
 * `works.updated_at` alone. GET is on the chapter payload (`illustrations`), so
 * the reader has the saved photos in the same round trip as the text.
 */
app.post("/api/works/:slug/chapters/:id/illustrations/prepare", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const paragraphIndex = Number(body.paragraphIndex);
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return apiError(400, "bad_body", "paragraphIndex must be a non-negative integer");
  }
  const prompt = body.prompt === undefined ? undefined : typeof body.prompt === "string" ? body.prompt : null;
  if (prompt === null) return apiError(400, "bad_body", "prompt must be a string");
  let options;
  try {
    options = artOptionsFrom(body);
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    throw err;
  }
  try {
    const result = await prepareParagraphIllustration(c.env, id, { paragraphIndex, prompt, options });
    if (!result.ok) return apiError(result.status, "illustration_failed", result.message);
    return json(result);
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    return apiError(502, "ai_failed", "The paragraph illustration failed");
  }
});

app.post("/api/works/:slug/chapters/:id/illustrations", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const paragraphIndex = Number(body.paragraphIndex);
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return apiError(400, "bad_body", "paragraphIndex must be a non-negative integer");
  }
  const prompt = body.prompt === undefined ? undefined : typeof body.prompt === "string" ? body.prompt : null;
  if (prompt === null) return apiError(400, "bad_body", "prompt must be a string");
  if (prompt !== undefined && prompt.trim().length > PARAGRAPH_PROMPT_CHARS) {
    return apiError(400, "bad_body", `prompt must be ${PARAGRAPH_PROMPT_CHARS} characters or fewer`);
  }
  let options;
  try {
    options = artOptionsFrom(body);
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    throw err;
  }
  try {
    const result = await generateParagraphIllustration(c.env, id, { paragraphIndex, prompt, options });
    if (!result.ok) return apiError(result.status, "illustration_failed", result.message);
    return json(result);
  } catch (err) {
    if (err instanceof AiAssistError) return apiError(err.status, err.code, err.message);
    return apiError(502, "ai_failed", "The paragraph illustration failed");
  }
});

app.delete("/api/works/:slug/chapters/:id/illustrations/:index", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const paragraphIndex = Number(c.req.param("index"));
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return apiError(400, "bad_body", "paragraphIndex must be a non-negative integer");
  }
  const result = await deleteParagraphIllustration(c.env, id, paragraphIndex);
  if (!result.ok) return apiError(result.status, "illustration_failed", result.message);
  return json(result);
});

/**
 * Manual "Check for updates": the same `followWork` the cron runs, once, now.
 *
 * The answer is a *report*, not a request failure: a source that refused to be
 * read is a 200 with `error` set, so the work page can show the reason in its
 * status line the way the cron leaves it in `follow_error`. A 409 means there is
 * nothing to check (no source URL), which the page then never offers.
 */
app.post("/api/works/:slug/follow", requireWrite, async (c) => {
  const work = await c.env.DB.prepare(
    `SELECT slug, source_url, source_adapter FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(c.req.param("slug"))
    .first<{ slug: string; source_url: string | null; source_adapter: string | null }>();
  if (!work) return apiError(404, "not_found", "Work not found");
  if (!work.source_url) {
    return apiError(
      409,
      "no_source_url",
      "This work has no source URL to follow. Add one under Edit work, or crawl it with `library_cli.py crawl`.",
    );
  }
  const result = await followWork(c.env, {
    slug: work.slug,
    sourceUrl: work.source_url,
    sourceAdapter: work.source_adapter,
  });
  return json({ ok: true, slug: work.slug, ...result });
});

// ---- Tag taxonomy -----------------------------------------------------------
app.post("/api/tags", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const result = await createTag(c.env, { name: body.name, category: body.category });
  if (!result.ok) return apiError(result.status, "tag_failed", result.message);
  return json(result, 201);
});

app.patch("/api/tags", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const result = await renameTag(c.env, body.from, body.to);
  if (!result.ok) return apiError(result.status, "tag_failed", result.message);
  return json(result);
});

/**
 * Many-to-one tag merge: `{from: [names], to}`. The pairwise `PATCH` above can
 * only fold two tags at a time, and the namespace accumulates near-duplicates
 * faster than that clears them.
 */
app.post("/api/tags/merge", requireWrite, async (c) => {
  const body = (await readJson(c)) as { from?: unknown; to?: unknown } | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  if (!Array.isArray(body.from)) return apiError(400, "bad_body", "from must be an array of tag names");
  const result = await mergeTags(c.env, { from: body.from, to: body.to });
  if (!result.ok) return apiError(result.status, "tag_merge_failed", result.message);
  return json(result);
});

app.delete("/api/tags", requireWrite, async (c) => {
  const force = ["1", "true", "yes"].includes((c.req.query("force") ?? "").toLowerCase());
  const result = await deleteTag(c.env, c.req.query("name"), { force });
  if (!result.ok) {
    if (result.status === 409) {
      return json(
        { error: { code: "tag_in_use", message: result.message }, usage: "usage" in result ? result.usage : 0 },
        409,
      );
    }
    return apiError(result.status, "tag_failed", result.message);
  }
  return json(result);
});

/**
 * Permanently delete every work carrying a tag (rows, FTS and R2 bodies, like
 * `DELETE /api/works/:slug` per work). The tag itself survives on zero works;
 * `DELETE /api/tags` above removes it. Destructive, so it is its own route
 * rather than a flag on the tag delete.
 */
app.delete("/api/tags/works", requireWrite, async (c) => {
  const result = await deleteWorksByTag(c.env, c.req.query("name"));
  if (!result.ok) return apiError(result.status, "tag_works_delete_failed", result.message);
  return json(result);
});

/**
 * An alias is another name for a tag: `{alias, tag}`. Typing the alias
 * anywhere a tag is accepted assigns/finds the canonical tag instead.
 */
app.post("/api/tags/aliases", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const result = await createTagAlias(c.env, { alias: body.alias, tag: body.tag });
  if (!result.ok) return apiError(result.status, "tag_alias_failed", result.message);
  return json(result, 201);
});

app.delete("/api/tags/aliases", requireWrite, async (c) => {
  const result = await deleteTagAlias(c.env, c.req.query("alias"));
  if (!result.ok) return apiError(result.status, "tag_alias_failed", result.message);
  return json(result);
});

// ---- Paste import -----------------------------------------------------------
app.post("/api/import", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const work = body.work && typeof body.work === "object" ? (body.work as Record<string, unknown>) : {};
  const chapters = Array.isArray(body.chapters)
    ? body.chapters
        .filter((chapter): chapter is Record<string, unknown> => Boolean(chapter) && typeof chapter === "object")
        .map((chapter) => ({
          title: typeof chapter.title === "string" ? chapter.title : undefined,
          body: typeof chapter.body === "string" ? chapter.body : "",
          sourceUrl: typeof chapter.sourceUrl === "string" ? chapter.sourceUrl : undefined,
        }))
    : [];
  const result = await importWork(c.env, {
    mode: body.mode === "append" ? "append" : "new",
    targetSlug: typeof body.targetSlug === "string" ? body.targetSlug : undefined,
    work: {
      title: typeof work.title === "string" ? work.title : undefined,
      author: typeof work.author === "string" ? work.author : work.author === null ? null : undefined,
      kind: typeof work.kind === "string" ? work.kind : undefined,
      status: typeof work.status === "string" ? work.status : undefined,
      summary: typeof work.summary === "string" ? work.summary : work.summary === null ? null : undefined,
      lang: work.lang === undefined ? undefined : (work.lang as string | null),
      tags: Array.isArray(work.tags) ? work.tags.map((tag) => String(tag)) : undefined,
      sourceUrl: typeof work.sourceUrl === "string" ? work.sourceUrl : undefined,
    },
    chapters,
  });
  if (!result.ok) return apiError(result.status, "import_failed", result.message);
  return json(result, 201);
});

// ---- URL fetch (paste-import helper; client-side wizard still owns parsing) --
app.post("/api/import/url", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!url) return apiError(400, "bad_url", "url is required");
  const identity = c.get("identity");
  const result = await fetchForImport(url, c.env, identity?.email ?? null);
  if (!result.ok) return apiError(result.status, result.code, result.message);
  return json(result);
});

/**
 * Direct table-of-contents import, step 1: read the TOC page and answer the
 * chapter links plus the metadata it states. Nothing is fetched beyond that
 * page and nothing is written. A list the source says is partial is a 409 —
 * the wizard must not offer a prefix of a book as the whole thing.
 */
app.post("/api/import/toc", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!url) return apiError(400, "bad_url", "url is required");
  const linkPattern = typeof body.linkPattern === "string" ? body.linkPattern.trim() : null;
  // One TOC page; over the crawl budget the answer is a clean 429 rather than
  // an unthrottled loop against the source.
  if (tocRateLimited(c.get("identity")?.email ?? null, 1)) {
    return apiError(429, "rate_limited", "Too many crawl requests — try again in a minute");
  }
  const result = await discoverToc(url, { linkPattern });
  if (!result.ok) return apiError(result.status, result.code, result.message);
  return json(result);
});

/**
 * Direct table-of-contents import, step 2: fetch one batch of chapter pages.
 * The browser loops this (ten at a time, up to the wizard's 200-chapter cap)
 * so a long book never has to fit inside one request. A batch with a missing
 * or truncated page is refused whole.
 */
app.post("/api/import/toc/chapters", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body || !Array.isArray(body.chapters)) {
    return apiError(400, "bad_body", "chapters must be an array of {url, wordCount?}");
  }
  const requests = body.chapters
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((entry) => ({
      url: typeof entry.url === "string" ? entry.url : "",
      wordCount: typeof entry.wordCount === "number" ? entry.wordCount : null,
    }));
  // One request is a whole batch of pages: charge it before crawling so a
  // client loop cannot exceed the per-minute budget unnoticed.
  if (tocRateLimited(c.get("identity")?.email ?? null, requests.length)) {
    return apiError(429, "rate_limited", "Too many crawl requests — try again in a minute");
  }
  const result = await fetchTocChapters(requests);
  if (!result.ok) return apiError(result.status, result.code, result.message);
  return json(result);
});

// ---- Web edits: append versions / split chapters ----------------------------
app.post("/api/works/:slug/chapters/:id/versions", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const body = (await readJson(c)) as { body?: unknown; baseVersionId?: unknown } | null;
  if (typeof body?.body !== "string") return apiError(400, "bad_body", "body is required");
  const baseVersionId = parseId(String(body?.baseVersionId ?? ""));
  if (!baseVersionId) return apiError(400, "bad_body", "baseVersionId is required");
  const result = await createChapterVersion(c.env, id, { body: body.body, baseVersionId });
  if (!result.ok) return apiError(result.status, "version_failed", result.message);
  return json(result);
});

app.post("/api/works/:slug/chapters/:id/split", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const body = (await readJson(c)) as { atOffset?: unknown; atParagraph?: unknown; title?: unknown; baseVersionId?: unknown } | null;
  const baseVersionId = parseId(String(body?.baseVersionId ?? ""));
  if (!baseVersionId) return apiError(400, "bad_body", "baseVersionId is required");
  const atOffset = Number(body?.atOffset);
  const atParagraph = Number(body?.atParagraph);
  if (!Number.isFinite(atOffset) || !Number.isFinite(atParagraph)) {
    return apiError(400, "bad_body", "atOffset and atParagraph are required");
  }
  const title = typeof body?.title === "string" ? body.title : undefined;
  const result = await splitChapter(c.env, id, { atOffset, atParagraph, title, baseVersionId });
  if (!result.ok) return apiError(result.status, "split_failed", result.message);
  return json(result);
});

/**
 * The inverse of the split: fold 2..50 chapters of one volume into the earliest
 * of them. Work-scoped rather than chapter-scoped — the survivor is whichever
 * chapter reads first, not one the caller names — so it lives under
 * `/chapters/combine` rather than `/chapters/:id/…`.
 */
app.post("/api/works/:slug/chapters/combine", requireWrite, async (c) => {
  const body = (await readJson(c)) as { ids?: unknown; title?: unknown } | null;
  if (!body || !Array.isArray(body.ids)) return apiError(400, "bad_body", "ids must be an array of chapter ids");
  const ids = body.ids.map((id) => Number(id));
  const title = typeof body.title === "string" ? body.title : undefined;
  const result = await combineChapters(c.env, c.req.param("slug"), { ids, title });
  if (!result.ok) return apiError(result.status, "chapter_combine_failed", result.message);
  return json(result);
});

app.post("/api/works/:slug/chapters/reorder", requireWrite, async (c) => {
  const body = (await readJson(c)) as { chapters?: unknown } | null;
  if (!body || !Array.isArray(body.chapters)) {
    return apiError(400, "bad_body", "chapters must be an array of chapter ids with volumes");
  }
  const items = body.chapters.map((raw) => {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const item: { id: number; volumeNum: number; volumeLabel?: string | null } = {
      id: Number(obj.id),
      volumeNum: Number(obj.volumeNum),
    };
    if ("volumeLabel" in obj) item.volumeLabel = obj.volumeLabel === null ? null : String(obj.volumeLabel ?? "");
    return item;
  });
  const result = await reorderChapters(c.env, c.req.param("slug"), items);
  if (!result.ok) return apiError(result.status, "chapter_reorder_failed", result.message);
  return json(result);
});

/** Delete several chapters of one work at once: `{ ids }`, at most 200. */
app.post("/api/works/:slug/chapters/delete", requireWrite, async (c) => {
  const body = (await readJson(c)) as { ids?: unknown } | null;
  if (!body || !Array.isArray(body.ids)) return apiError(400, "bad_body", "ids must be an array of chapter ids");
  const result = await deleteChapters(c.env, c.req.param("slug"), body.ids.map((id) => Number(id)));
  if (!result.ok) return apiError(result.status, "chapter_delete_failed", result.message);
  return json(result);
});

app.post("/api/works/:slug/chapters/:id/rollback", requireWrite, async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  const body = (await readJson(c)) as { versionNum?: unknown; version?: unknown } | null;
  const versionNum = parseId(String(body?.versionNum ?? body?.version ?? ""));
  if (!versionNum) return apiError(400, "bad_body", "versionNum is required");
  const result = await rollbackChapter(c.env, id, versionNum);
  if (!result.ok) return apiError(result.status, "rollback_failed", result.message);
  return json(result);
});

app.put("/api/progress/:workId", requireWrite, async (c) => {
  const workId = parseId(c.req.param("workId"));
  if (!workId) return apiError(400, "bad_id", "Invalid work id");
  const body = (await readJson(c)) as { chapterId?: unknown; paragraphIndex?: unknown; scrollRatio?: unknown } | null;
  const chapterId = parseId(String(body?.chapterId ?? ""));
  if (!chapterId) return apiError(400, "bad_body", "chapterId is required");
  const result = await upsertProgress(c.env, workId, {
    chapterId,
    paragraphIndex: clampInt(body?.paragraphIndex, 0, 1_000_000, 0),
    scrollRatio: clampRatio(body?.scrollRatio, 0),
  });
  if (!result.ok) return apiError(result.status, "progress_failed", result.message);
  return json(result);
});

app.get("/api/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return json({ items: [], nextCursor: null, total: 0 });
  if (q.length > 200) return apiError(400, "query_too_long", "Query must be 200 characters or fewer");
  const cursor = decodeCursor(c.req.query("cursor"), (v): v is { rank: number; chapterSlug: string } => {
    const o = v as { rank?: unknown; chapterSlug?: unknown };
    return typeof o?.rank === "number" && typeof o?.chapterSlug === "string";
  });
  if (c.req.query("cursor") && !cursor) return apiError(400, "bad_cursor", "Malformed cursor");
  const limit = clampInt(c.req.query("limit"), 1, 50, 20);
  const result = await searchChapters(c.env, q, cursor, limit);
  return json({ ...result, query: q });
});

// ---- Bookmarks --------------------------------------------------------------
app.get("/api/works/:slug/bookmarks", async (c) => {
  const items = await listWorkBookmarks(c.env, c.req.param("slug"));
  if (!items) return apiError(404, "not_found", "Work not found");
  return json({ items });
});

app.get("/api/works/:slug/chapters/:id/bookmarks", async (c) => {
  const id = await resolveChapterId(c, c.req.param("slug"), c.req.param("id"));
  if (typeof id !== "number") return id;
  return json({ items: await listChapterBookmarks(c.env, id) });
});

app.get("/api/bookmarks", async (c) => {
  const cursor = decodeCursor(c.req.query("cursor"), (v): v is { createdAt: string; id: number } => {
    const o = v as { createdAt?: unknown; id?: unknown };
    return typeof o?.createdAt === "string" && typeof o?.id === "number";
  });
  if (c.req.query("cursor") && !cursor) return apiError(400, "bad_cursor", "Malformed cursor");
  // Trim first so `?q=%20` is "no query", then cap like search's 200-char limit.
  const q = (c.req.query("q") ?? "").trim().slice(0, 200);
  const result = await listGlobalBookmarks(c.env, {
    kind: c.req.query("kind") || undefined,
    label: c.req.query("label") || undefined,
    q: q || undefined,
    cursor,
    limit: clampInt(c.req.query("limit"), 1, 100, 50),
  });
  return json(result);
});

app.post("/api/bookmarks", requireWrite, async (c) => {
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const workId = parseId(String(body.workId ?? ""));
  const chapterId = parseId(String(body.chapterId ?? ""));
  if (!workId || !chapterId) return apiError(400, "bad_body", "workId and chapterId are required");
  const kind = body.kind === "highlight" ? "highlight" : "place";
  const quoteExact = typeof body.quoteExact === "string" ? body.quoteExact.slice(0, 2000) : null;
  if (kind === "highlight" && !quoteExact) return apiError(400, "bad_body", "Highlights require quoteExact");
  const result = await createBookmark(c.env, {
    workId,
    chapterId,
    versionId: parseId(String(body.versionId ?? "")) ?? undefined,
    kind,
    paragraphIndex: clampInt(body.paragraphIndex, 0, 1_000_000, 0),
    charOffset: clampInt(body.charOffset, 0, 1_000_000, 0),
    scrollRatio: clampRatio(body.scrollRatio, 0),
    quoteExact,
    quotePrefix: typeof body.quotePrefix === "string" ? body.quotePrefix.slice(0, 200) : null,
    quoteSuffix: typeof body.quoteSuffix === "string" ? body.quoteSuffix.slice(0, 200) : null,
    label: typeof body.label === "string" ? body.label.slice(0, 240) : null,
    note: typeof body.note === "string" ? body.note.slice(0, 4000) : null,
    color: typeof body.color === "string" ? body.color.slice(0, 24) : null,
  });
  if ("error" in result) return apiError(result.status, "bookmark_failed", result.error);
  return json(result, 201);
});

app.patch("/api/bookmarks/:id", requireWrite, async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return apiError(400, "bad_id", "Invalid bookmark id");
  const body = (await readJson(c)) as Record<string, unknown> | null;
  if (!body) return apiError(400, "bad_json", "Body must be valid JSON");
  const result = await updateBookmark(c.env, id, {
    label: "label" in body ? (typeof body.label === "string" ? body.label.slice(0, 240) : null) : undefined,
    note: "note" in body ? (typeof body.note === "string" ? body.note.slice(0, 4000) : null) : undefined,
    color: "color" in body ? (typeof body.color === "string" ? body.color.slice(0, 24) : null) : undefined,
    paragraphIndex: "paragraphIndex" in body ? clampInt(body.paragraphIndex, 0, 1_000_000, 0) : undefined,
    charOffset: "charOffset" in body ? clampInt(body.charOffset, 0, 1_000_000, 0) : undefined,
    scrollRatio: "scrollRatio" in body ? clampRatio(body.scrollRatio, 0) : undefined,
    versionId: "versionId" in body ? parseId(String(body.versionId ?? "")) ?? undefined : undefined,
  });
  if ("error" in result) return apiError(result.status, "bookmark_failed", result.error);
  return json(result);
});

app.delete("/api/bookmarks/:id", requireWrite, async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return apiError(400, "bad_id", "Invalid bookmark id");
  const deleted = await deleteBookmark(c.env, id);
  if (!deleted) return apiError(404, "not_found", "Bookmark not found");
  return json({ ok: true, id });
});

// ---- Media proxy (private R2) ----------------------------------------------
app.get("/api/media/*", async (c) => {
  if (!c.env.MEDIA_BUCKET) return apiError(404, "no_media", "Media bucket is not configured");
  const url = new URL(c.req.url);
  const rawKey = url.pathname.replace(/^\/api\/media\//, "");
  if (!rawKey) return apiError(400, "bad_key", "Missing media key");
  let key: string;
  try {
    key = rawKey.split("/").map(decodeURIComponent).join("/");
  } catch {
    return apiError(400, "bad_key", "Malformed media key");
  }
  if (key.includes("..") || key.startsWith("/")) return apiError(400, "bad_key", "Invalid media key");
  const obj = await c.env.MEDIA_BUCKET.get(key);
  if (!obj) return apiError(404, "not_found", "Media not found");
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  const requested = (headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const safeType = SAFE_MEDIA_TYPES.has(requested) ? requested : "application/octet-stream";
  headers.set("Content-Type", safeType);
  headers.set("Content-Disposition", safeType === "application/octet-stream" ? "attachment" : "inline");
  headers.set("X-Robots-Tag", SECURITY_HEADERS["X-Robots-Tag"]);
  headers.set("Cache-Control", SECURITY_HEADERS["Cache-Control"]);
  headers.set("X-Content-Type-Options", "nosniff");
  if (safeType === "image/svg+xml") {
    // A directly-opened SVG is an active document; sandbox it hard. `img-src
    // data:` lets an AI cover's embedded JPEG render inside the sandbox —
    // still no scripts and no external loads of any kind.
    headers.set("X-Library-CSP", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
  }
  return new Response(obj.body, { headers });
});

// ---- Static assets ---------------------------------------------------------
app.get("/assets/*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  return withSecurityHeaders(res);
});

app.get("/manifest.webmanifest", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  if (res.status !== 200) return apiError(404, "not_found", "Manifest missing");
  const data = (await res.json()) as Record<string, unknown>;
  data.name = c.env.APP_NAME || (data.name as string) || "Serialstead";
  data.short_name = c.env.APP_SHORT_NAME || c.env.APP_NAME || (data.short_name as string) || "Serialstead";
  const headers: Record<string, string> = {
    "Content-Type": "application/manifest+json; charset=utf-8",
    Vary: "Origin",
  };
  // The <link rel="manifest"> declares crossorigin="use-credentials" so the
  // fetch carries the Access session cookie. A credentialed CORS fetch needs an
  // explicit origin (never `*`) when a browser does apply the CORS check.
  const origin = c.req.header("Origin");
  if (origin && origin === new URL(c.req.url).origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return json(data, 200, headers);
});

app.get("/sw.js", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  if (res.status !== 200) return apiError(404, "not_found", "Service worker missing");
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "text/javascript; charset=utf-8");
  headers.set("Service-Worker-Allowed", "/");
  return withSecurityHeaders(new Response(res.body, { headers }));
});

app.get("/icons/*", async (c) => withSecurityHeaders(await c.env.ASSETS.fetch(c.req.raw)));
app.get("/favicon.svg", async (c) => withSecurityHeaders(await c.env.ASSETS.fetch(c.req.raw)));

// Self-hosted webfonts (see public/fonts/ATTRIBUTION.md). Assumed immutable:
// regenerating the subset changes the service worker's font cache name, so a
// client does not keep a stale face indefinitely. Licences live in the same
// directory and are served as-is.
app.get("/fonts/*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  if (res.status !== 200) return apiError(404, "not_found", "Font missing");
  const headers = new Headers(res.headers);
  if (c.req.path.endsWith(".woff2")) {
    headers.set("Content-Type", "font/woff2");
    headers.set("Cache-Control", "public, max-age=86400");
  }
  return withSecurityHeaders(new Response(res.body, { headers }));
});

app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) return apiError(404, "not_found", "Unknown API route");
  return c.text("Not found", 404);
});

app.onError((err, c) => {
  // D1 failures sometimes arrive with an empty message, which the dashboard
  // renders as a bare stack. Log the cause and the D1 details explicitly so
  // the next occurrence names the actual problem.
  const detail = err instanceof Error ? err : new Error(String(err));
  const cause = (detail as { cause?: unknown }).cause;
  console.error(
    "worker error",
    detail.message || "(no message)",
    detail.stack ?? "",
    cause === undefined ? "" : `cause: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
  if (c.req.path.startsWith("/api/")) return apiError(500, "internal_error", "Unexpected server error");
  return c.text("Internal error", 500);
});

async function readJson(c: Context<AppEnv>): Promise<unknown | null> {
  const ct = c.req.header("content-type") ?? "";
  if (!ct.includes("application/json")) return null;
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

/**
 * The cron entry (`triggers.crons` in the Wrangler config, every six hours):
 * a few ongoing works per tick, in `runFollow`'s least-recently-checked order.
 * Everything it does is recorded on the work (`last_follow_at`, `follow_error`),
 * so an owner can see what the timer found without reading Worker logs.
 *
 * `fetcher` is a test seam only — the platform calls `scheduled(event, env, ctx)`,
 * and an omitted fetcher is the production one. Tests pass a fake so the suite
 * never touches the network.
 */
export default {
  fetch: app.fetch,
  scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
    fetcher?: CrawlFetcher,
  ): void {
    ctx.waitUntil(runFollow(env, fetcher));
  },
};
