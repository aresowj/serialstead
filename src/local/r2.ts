import { createHash, randomUUID } from "node:crypto";
import { constants, mkdirSync, realpathSync } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

/**
 * Local R2Bucket subset backed by the filesystem.
 *
 * Payloads live under `<root>/<key>`; metadata mirrors the layout used by the
 * Python CLI at `<root>/.meta/<key>.json`:
 *   { "contentType": "...", "etag": "\"<first 16 hex chars of sha256>\"" }
 *
 * Reads verify `realpath` stays inside the bucket root so a planted symlink
 * cannot escape. Writes go to a temp file in the same directory and are renamed
 * into place, for both the payload and its metadata sidecar.
 */

export interface LocalR2HttpMetadata {
  contentType?: string;
}

export interface LocalR2PutOptions {
  httpMetadata?: LocalR2HttpMetadata;
}

export interface LocalR2Object {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  httpMetadata: LocalR2HttpMetadata;
  body: ReadableStream<Uint8Array>;
  writeHttpMetadata(headers: Headers): void;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface LocalR2HeadObject {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  httpMetadata: LocalR2HttpMetadata;
  writeHttpMetadata(headers: Headers): void;
}

export interface LocalR2Sidecar {
  contentType: string;
  etag: string;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export function mimeTypeForKey(key: string): string {
  const ext = path.extname(key).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

export function validateR2Key(key: string): void {
  if (typeof key !== "string" || key.length === 0) throw new Error("Invalid media key: empty key");
  if (key.includes("\0")) throw new Error("Invalid media key: null byte");
  if (key.includes("\\")) throw new Error("Invalid media key: backslash");
  if (key.startsWith("/")) throw new Error("Invalid media key: absolute path");
  const segments = key.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error("Invalid media key: bad path segment");
    }
  }
  if (segments[0].toLowerCase() === ".meta") throw new Error("Invalid media key: reserved .meta prefix");
}

function isNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
}

function errorCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? (err as { code?: string }).code : undefined;
}

function isUnreadable(err: unknown): boolean {
  return ["EISDIR", "EACCES", "EPERM", "ENOTDIR"].includes(errorCode(err) ?? "");
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function extensionEtag(info: { size: number; mtimeMs: number }): string {
  const size = Math.max(0, Math.trunc(info.size)).toString(16);
  const mtime = Math.max(0, Math.trunc(info.mtimeMs)).toString(16);
  return `"${size}-${mtime}"`;
}

async function toBytes(value: unknown): Promise<Buffer> {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return Buffer.from(await value.arrayBuffer());
  }
  if (value && typeof (value as { getReader?: unknown }).getReader === "function") {
    const reader = (value as ReadableStream<unknown>).getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
        chunks.push(buf);
        total += buf.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Already released by an errored stream.
      }
    }
    return Buffer.concat(chunks, total);
  }
  throw new TypeError(`Unsupported R2 value: ${Object.prototype.toString.call(value)}`);
}

async function writeTempFile(dir: string, data: Uint8Array | string): Promise<string> {
  const temp = path.join(dir, `.tmp-${randomUUID()}`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temp, "wx", 0o644);
    await handle.writeFile(data);
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    return temp;
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Best effort while unwinding the original error.
      }
    }
    try {
      await unlink(temp);
    } catch {
      // The temp file may not have been created.
    }
    throw err;
  }
}

const LINK_FALLBACK_CODES = new Set(["EPERM", "EACCES", "EOPNOTSUPP", "ENOTSUP", "EXDEV"]);

/** Hard-link or copy an existing file to a rollback temp path; null when absent. */
async function backupExisting(target: string): Promise<string | null> {
  const backup = path.join(path.dirname(target), `.tmp-bak-${randomUUID()}`);
  try {
    await link(target, backup);
    return backup;
  } catch (err) {
    if (isNotFound(err)) return null;
    const code = errorCode(err);
    if (!code || !LINK_FALLBACK_CODES.has(code)) throw err;
    try {
      await copyFile(target, backup, constants.COPYFILE_EXCL);
      return backup;
    } catch (copyErr) {
      if (isNotFound(copyErr)) return null;
      await unlink(backup).catch(() => {});
      throw copyErr;
    }
  }
}

export class FsR2Adapter {
  readonly root: string;
  private keyLocks = new Map<string, Promise<void>>();

  constructor(rootDir: string) {
    const resolved = path.resolve(rootDir);
    mkdirSync(resolved, { recursive: true });
    this.root = realpathSync(resolved);
    mkdirSync(path.join(this.root, ".meta"), { recursive: true });
  }

  private resolveKey(key: string): string {
    validateR2Key(key);
    const resolved = path.resolve(this.root, key);
    if (!resolved.startsWith(this.root + path.sep)) {
      throw new Error("Invalid media key: escapes bucket root");
    }
    return resolved;
  }

  private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.keyLocks.get(key) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.keyLocks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.keyLocks.get(key) === chained) this.keyLocks.delete(key);
    }
  }

  private metaPath(key: string): string {
    const resolved = path.resolve(this.root, ".meta", `${key}.json`);
    if (!resolved.startsWith(path.join(this.root, ".meta") + path.sep)) {
      throw new Error("Invalid media key: escapes metadata root");
    }
    return resolved;
  }

  private async existingAncestorsSafe(dir: string): Promise<void> {
    const rel = path.relative(this.root, dir);
    if (rel === "") return;
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("Invalid media key: escapes bucket root");
    }
    let current = this.root;
    for (const segment of rel.split(path.sep)) {
      if (!segment) continue;
      current = path.join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (err) {
        if (isNotFound(err)) return;
        throw err;
      }
      if (info.isSymbolicLink()) {
        const real = await realpath(current);
        if (!isWithin(this.root, real)) {
          throw new Error("Invalid media key: symlink escapes bucket root");
        }
      }
    }
  }

  private async ensureWriteDirectory(dir: string): Promise<void> {
    await this.existingAncestorsSafe(dir);
    await mkdir(dir, { recursive: true });
    let realDir: string;
    try {
      realDir = await realpath(dir);
    } catch (err) {
      if (isNotFound(err)) throw new Error("Invalid media key: missing directory");
      throw err;
    }
    if (!isWithin(this.root, realDir)) {
      throw new Error("Invalid media key: symlink escapes bucket root");
    }
  }

  private async rejectSymlinkTarget(target: string): Promise<void> {
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink()) throw new Error("Invalid media key: symlink target");
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  private async safeReadPath(target: string): Promise<string | null> {
    let realTarget: string;
    try {
      realTarget = await realpath(target);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    if (!isWithin(this.root, realTarget)) {
      throw new Error("Invalid media key: symlink escapes bucket root");
    }
    return realTarget;
  }

  private async readSidecar(key: string): Promise<Partial<LocalR2Sidecar> | null> {
    const meta = this.metaPath(key);
    let realMeta: string;
    try {
      realMeta = await realpath(meta);
    } catch (err) {
      if (isNotFound(err) || isUnreadable(err)) return null;
      throw err;
    }
    if (!isWithin(this.root, realMeta)) return null;
    try {
      const parsed = JSON.parse(await readFile(realMeta, "utf8")) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return null;
      const out: Partial<LocalR2Sidecar> = {};
      if (typeof parsed.contentType === "string") out.contentType = parsed.contentType;
      if (typeof parsed.etag === "string") out.etag = parsed.etag;
      return out;
    } catch (err) {
      if (isNotFound(err) || isUnreadable(err) || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  private async metadataFor(
    key: string,
    info: { size: number; mtimeMs: number },
  ): Promise<{ contentType: string; etag: string }> {
    const sidecar = await this.readSidecar(key);
    const contentType = sidecar?.contentType || mimeTypeForKey(key);
    const etag = sidecar?.etag || extensionEtag(info);
    return { contentType, etag };
  }

  async get(key: string): Promise<LocalR2Object | null> {
    validateR2Key(key);
    return this.withKeyLock(key, () => this.getLocked(key));
  }

  private async getLocked(key: string): Promise<LocalR2Object | null> {
    const target = this.resolveKey(key);
    const realTarget = await this.safeReadPath(target);
    if (!realTarget) return null;
    let info;
    try {
      info = await stat(realTarget);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    if (!info.isFile()) return null;
    let payload: Buffer;
    try {
      payload = await readFile(realTarget);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    const { contentType, etag } = await this.metadataFor(key, info);
    const bytes = new Uint8Array(payload.byteLength);
    bytes.set(payload);
    return {
      key,
      size: bytes.byteLength,
      etag,
      httpEtag: etag,
      uploaded: info.mtime,
      httpMetadata: { contentType },
      body: Readable.toWeb(Readable.from([Buffer.from(bytes)])) as unknown as ReadableStream<Uint8Array>,
      writeHttpMetadata(headers: Headers): void {
        headers.set("Content-Type", contentType);
      },
      async text(): Promise<string> {
        return Buffer.from(bytes).toString("utf8");
      },
      async arrayBuffer(): Promise<ArrayBuffer> {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    };
  }

  async head(key: string): Promise<LocalR2HeadObject | null> {
    validateR2Key(key);
    return this.withKeyLock(key, () => this.headLocked(key));
  }

  private async headLocked(key: string): Promise<LocalR2HeadObject | null> {
    const target = this.resolveKey(key);
    const realTarget = await this.safeReadPath(target);
    if (!realTarget) return null;
    let info;
    try {
      info = await stat(realTarget);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    if (!info.isFile()) return null;
    const { contentType, etag } = await this.metadataFor(key, info);
    return {
      key,
      size: info.size,
      etag,
      httpEtag: etag,
      uploaded: info.mtime,
      httpMetadata: { contentType },
      writeHttpMetadata(headers: Headers): void {
        headers.set("Content-Type", contentType);
      },
    };
  }

  async put(
    key: string,
    value: string | Uint8Array | ArrayBuffer | ArrayBufferView | ReadableStream | Blob,
    options: LocalR2PutOptions = {},
  ): Promise<LocalR2HeadObject> {
    validateR2Key(key);
    return this.withKeyLock(key, () => this.putLocked(key, value, options));
  }

  private async putLocked(
    key: string,
    value: string | Uint8Array | ArrayBuffer | ArrayBufferView | ReadableStream | Blob,
    options: LocalR2PutOptions = {},
  ): Promise<LocalR2HeadObject> {
    const target = this.resolveKey(key);
    const bytes = await toBytes(value);
    const payloadDir = path.dirname(target);
    await this.ensureWriteDirectory(payloadDir);

    const contentType = options.httpMetadata?.contentType || mimeTypeForKey(key);
    const etag = `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
    const sidecar: LocalR2Sidecar = { contentType, etag };

    const meta = this.metaPath(key);
    await this.ensureWriteDirectory(path.dirname(meta));
    await this.rejectSymlinkTarget(target);
    await this.rejectSymlinkTarget(meta);

    const payloadTemp = await writeTempFile(payloadDir, bytes);
    let metaTemp: string | null = null;
    let payloadBackup: string | null = null;
    let metaBackup: string | null = null;
    let payloadRenamed = false;
    let metaRenamed = false;
    try {
      metaTemp = await writeTempFile(path.dirname(meta), JSON.stringify(sidecar));
      payloadBackup = await backupExisting(target);
      metaBackup = await backupExisting(meta);
      await rename(payloadTemp, target);
      payloadRenamed = true;
      await rename(metaTemp, meta);
      metaRenamed = true;
      metaTemp = null;
    } catch (err) {
      if (payloadRenamed) {
        if (payloadBackup) await rename(payloadBackup, target).catch(() => {});
        else await unlink(target).catch(() => {});
        payloadBackup = null;
      }
      if (metaRenamed) {
        if (metaBackup) await rename(metaBackup, meta).catch(() => {});
        else await unlink(meta).catch(() => {});
        metaBackup = null;
      }
      await unlink(payloadTemp).catch(() => {});
      if (metaTemp) await unlink(metaTemp).catch(() => {});
      if (payloadBackup) await unlink(payloadBackup).catch(() => {});
      if (metaBackup) await unlink(metaBackup).catch(() => {});
      throw err;
    }
    if (payloadBackup) await unlink(payloadBackup).catch(() => {});
    if (metaBackup) await unlink(metaBackup).catch(() => {});

    const info = await stat(target);
    return {
      key,
      size: bytes.byteLength,
      etag,
      httpEtag: etag,
      uploaded: info.mtime,
      httpMetadata: { contentType },
      writeHttpMetadata(headers: Headers): void {
        headers.set("Content-Type", contentType);
      },
    };
  }

  async delete(key: string): Promise<void> {
    validateR2Key(key);
    return this.withKeyLock(key, () => this.deleteLocked(key));
  }

  private async deleteLocked(key: string): Promise<void> {
    const target = this.resolveKey(key);
    const meta = this.metaPath(key);
    for (const file of [target, meta]) {
      const dir = path.dirname(file);
      let dirExists = true;
      try {
        const realDir = await realpath(dir);
        if (!isWithin(this.root, realDir)) {
          throw new Error("Invalid media key: symlink escapes bucket root");
        }
      } catch (err) {
        if (isNotFound(err)) dirExists = false;
        else throw err;
      }
      if (!dirExists) continue;
      try {
        await unlink(file);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
  }
}
