import { Hono } from "hono";
import { renderShell, SHELL_ROUTES, withSecurityHeaders } from "../src/worker/index.ts";
import { buildSnippet } from "../src/worker/db.ts";
import { apiError } from "../src/worker/lib.ts";
import pages from "./library.json";

// No production router, credentials, scheduled handler or writable bindings.
const app = new Hono();
app.use("*", async (c, next) => {
  if (!["GET", "HEAD"].includes(c.req.method)) {
    return withSecurityHeaders(apiError(403, "read_only", "This demo is read-only."));
  }
  await next();
  c.res = withSecurityHeaders(c.res);
});

for (const route of [...SHELL_ROUTES, "/index.html"]) app.get(route, c => renderShell(c, true));

app.get("/api/works", c => {
  const { kind, status, tag, collection, favorite, q, sort } = c.req.query();
  const items = pages["/api/works"].items.filter(w =>
    (!kind || kind === w.kind) && (!status || status === w.status) &&
    (!tag || w.tags.includes(tag)) && !collection && !["true", "1"].includes(favorite) &&
    (!q || [w.title, w.author, w.summary, ...w.tags].join(" ").toLowerCase().includes(q.toLowerCase())));
  if (sort === "random") {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }
  return c.json({ items, nextCursor: null });
});

app.get("/api/search", c => {
  const query = (c.req.query("q") || "").trim().slice(0, 200);
  const items = [];
  if (query) {
    const term = query.toLowerCase();
    for (const { body, work, chapter, version } of Object.values(pages)) {
      if (!body || !body.toLowerCase().includes(term)) continue;
      items.push({ workSlug: work.slug, workTitle: work.title, chapterSlug: chapter.slug,
        chapterTitle: chapter.title, chapterId: chapter.id, versionId: version.id,
        snippet: buildSnippet(body, query), rank: items.length });
    }
  }
  return c.json({ query, items, total: items.length, nextCursor: null });
});

app.get("/api/works/:slug/chapters/:id/versions/1", c => {
  const history = pages[c.req.path.slice(0, -2)];
  if (!history) return apiError(404, "not_found", "Unknown chapter");
  const { chapter, versions } = history;
  const { body } = pages[`/api/works/${chapter.workSlug}/chapters/${chapter.slug}`];
  return c.json({ chapter, version: versions[0], body });
});

app.get("/api/works/:slug/bookmarks", c => c.json({ items: [] }));
app.get("/api/works/:slug/chapters/:id/bookmarks", c => c.json({ items: [] }));
app.get("/api/media/:kind/:file", c => {
  if (c.req.path.endsWith(".jpg") && typeof pages[c.req.path] === "string") {
    return new Response(Uint8Array.from(atob(pages[c.req.path]), ch => ch.charCodeAt(0)),
      { headers: { "Content-Type": "image/jpeg" } });
  }
  const svg = pages[c.req.path];
  if (typeof svg !== "string") return apiError(404, "not_found", "Unknown cover");
  return new Response(svg, { headers: {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "X-Library-CSP": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  } });
});
app.get("/api/*", c => Object.hasOwn(pages, c.req.path)
  ? c.json(pages[c.req.path]) : apiError(404, "not_found", "Unknown demo resource"));
app.get("*", c => c.env.ASSETS.fetch(c.req.raw));

export default { fetch: app.fetch };
