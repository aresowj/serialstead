import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Static asset Fetcher adapter for `public/`.
 *
 * Mirrors the part of Wrangler's assets binding that `src/worker/index.ts`
 * relies on: exact-path GETs under the configured directory, `/` mapped to
 * `index.html`, sensible MIME types, and a plain 404 for missing or unsafe
 * paths (traversal, null bytes, backslashes, symlinks escaping the root).
 */

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wasm": "application/wasm",
};

export function mimeTypeForAsset(filePath: string): string {
  return MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function isNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

export class FsAssetsAdapter {
  readonly root: string;
  private realRootPromise: Promise<string> | null = null;

  constructor(publicDir: string = path.resolve(process.cwd(), "public")) {
    this.root = path.resolve(publicDir);
  }

  private async realRoot(): Promise<string> {
    if (!this.realRootPromise) {
      this.realRootPromise = realpath(this.root).catch((err) => {
        this.realRootPromise = null;
        throw err;
      });
    }
    return this.realRootPromise;
  }

  async fetch(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return notFound();
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return notFound();
    }

    if (pathname.includes("\0") || pathname.includes("\\")) return notFound();

    const segments = pathname === "/" ? ["index.html"] : pathname.replace(/^\/+/, "").split("/");
    if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return notFound();
    }

    const resolved = path.resolve(this.root, ...segments);
    if (!resolved.startsWith(this.root + path.sep)) return notFound();

    let realTarget: string;
    let rootReal: string;
    try {
      rootReal = await this.realRoot();
      realTarget = await realpath(resolved);
    } catch (err) {
      if (isNotFound(err) || (err as { code?: string })?.code === "ENOTDIR") return notFound();
      return notFound();
    }
    if (!isWithin(rootReal, realTarget)) return notFound();

    let info;
    try {
      info = await stat(realTarget);
    } catch {
      return notFound();
    }
    if (!info.isFile()) return notFound();

    let body: Buffer;
    try {
      body = await readFile(realTarget);
    } catch {
      return notFound();
    }

    const headers = new Headers({
      "Content-Type": mimeTypeForAsset(realTarget),
      "Content-Length": String(body.byteLength),
    });
    return new Response(method === "HEAD" ? null : new Uint8Array(body), { status: 200, headers });
  }
}
