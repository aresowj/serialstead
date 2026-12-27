/**
 * In-app local SQLite DataSource.
 *
 * Mirrors the Worker API (src/worker/index.ts + db.ts) on top of the native
 * LibrarySQLite bridge. The bridge contract is promise-based:
 *
 *   open({ name? })              -> { path }
 *   close()                      -> { ok: true }
 *   execute({ sql, values })     -> { changes, lastInsertId }
 *   query({ sql, values })       -> { rows }
 *   batch({ statements })        -> { results }   // one transaction
 *
 * `statements` is an array of `{ sql, values }`. Values are null, string,
 * finite number, or an array of byte numbers (blob). Rows are plain objects
 * keyed by column name. This module is intentionally free of browser-only
 * globals so Node tests can drive the same code against node:sqlite.
 */

import { ApiError } from "./worker-api.js";
import { LOCAL_SCHEMA } from "./local-schema.js";
import { slugify, uniqueSlug, sha256Hex } from "../slug.js";

const encoder = new TextEncoder();

const MAX_TITLE_CHARS = 1024;
const MAX_AUTHOR_CHARS = 200;
const MAX_SUMMARY_CHARS = 4000;
const MAX_VOLUME_LABEL_CHARS = 80;
const MAX_TAGS = 24;
const MAX_TAG_CHARS = 64;
const MAX_SOURCE_URL_CHARS = 2000;
const MAX_WEB_BODY_BYTES = 2_000_000;
const MAX_IMPORT_CHAPTERS = 200;
const MAX_IMPORT_BYTES = 1_500_000;
const MAX_BULK_DELETE = 200;
const MAX_COMBINE_CHAPTERS = 50;
const MAX_REORDER_CHAPTERS = 5000;
const MAX_TAG_MERGE_SOURCES = 24;
const IMPORT_TOO_LARGE =
  "This is larger than the browser importer handles — use `library_cli.py bootstrap`.";
const TAG_SHAPE = `a tag is 1-${MAX_TAG_CHARS} letters, digits, - or _ (spaces and , 、 ; split one entry into several tags)`;

const WORK_KINDS = new Set(["novel", "article", "note"]);
const WORK_STATUSES = new Set(["ongoing", "completed", "oneshot"]);
const WORK_LANGS = new Set(["zh-Hans", "zh-Hant", "ja"]);

const TAG_SEPARATORS = /[\s,，、;；]+/;
const TAG_DISALLOWED = /[^\p{L}\p{N}\-_]/gu;
const TAG_EDGES = /^[-_]+|[-_]+$/g;
const TAG_LEADING_HASH = /^#+/;

class DomainError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "DomainError";
    this.status = status;
  }
}

function fail(status, message) {
  throw new DomainError(status, message);
}

async function withCode(code, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DomainError) throw new ApiError(err.status, code, err.message);
    throw err;
  }
}

function nowIso() {
  return new Date().toISOString();
}

let fallbackUidCounter = 0;
function randomUid() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  fallbackUidCounter += 1;
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return `local-${Date.now().toString(16)}-${fallbackUidCounter.toString(16)}-${rand}`;
}

function parseId(raw) {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function idFromBody(value) {
  return parseId(String(value ?? ""));
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampRatio(value, fallback = 0) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

function countWords(text) {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) ?? []).length;
  const latin = (
    text
      .replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g, " ")
      .match(/[A-Za-z0-9_'-]+/g) ?? []
  ).length;
  return cjk + latin;
}

function encodeKey(key) {
  return String(key)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function encodeCursor(payload) {
  const bytes = encoder.encode(JSON.stringify(payload));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor, guard) {
  if (!cursor) return null;
  try {
    const b64 = String(cursor).replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return guard(value) ? value : null;
  } catch {
    return null;
  }
}

function requireBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "bad_json", "Body must be valid JSON");
  }
  return body;
}

function canonicalTagPiece(piece) {
  return String(piece)
    .normalize("NFC")
    .toLowerCase()
    .replace(TAG_DISALLOWED, "")
    .replace(TAG_EDGES, "")
    .normalize("NFC");
}

function tagTokens(value) {
  const text = String(value ?? "")
    .normalize("NFC")
    .trim()
    .replace(TAG_LEADING_HASH, "");
  const tags = [];
  for (const piece of text.split(TAG_SEPARATORS)) {
    const tag = canonicalTagPiece(piece.replace(TAG_LEADING_HASH, ""));
    if (tag && tag.length <= MAX_TAG_CHARS && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function normalizeTag(value) {
  const tags = tagTokens(value);
  return tags.length === 1 ? tags[0] : null;
}

function tagLookupName(value) {
  return normalizeTag(value) ?? String(value ?? "").normalize("NFC").trim();
}

function tagList(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(400, "tags must be an array of strings");
  const tags = [];
  for (const raw of value) {
    if (typeof raw !== "string") fail(400, "tags must be an array of strings");
    const names = tagTokens(raw);
    if (raw.trim() && !names.length) fail(400, TAG_SHAPE);
    for (const name of names) if (!tags.includes(name)) tags.push(name);
  }
  if (tags.length > MAX_TAGS) fail(400, `A work can have at most ${MAX_TAGS} tags`);
  return tags;
}

function parseLang(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value);
  if (!WORK_LANGS.has(text)) fail(400, "lang must be zh-Hans, zh-Hant, ja or null");
  return text;
}

function optionalText(value, max, field) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) fail(400, `${field} must be ${max} characters or fewer`);
  return text;
}

function parseSourceUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (text.length > MAX_SOURCE_URL_CHARS) {
    fail(400, `sourceUrl must be ${MAX_SOURCE_URL_CHARS} characters or fewer`);
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    fail(400, "sourceUrl must be a full http(s) URL, for example https://site.test/books/1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fail(400, "sourceUrl must be an http:// or https:// URL");
  }
  return url.toString();
}

function cleanValues(values) {
  if (!Array.isArray(values)) return [];
  return values.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string") return v;
    if (v instanceof Uint8Array) return Array.from(v);
    if (typeof v === "bigint") return Number(v);
    return v;
  });
}

function mapBookmark(r) {
  return {
    id: Number(r.id),
    work_id: Number(r.work_id),
    chapter_id: Number(r.chapter_id),
    version_id: Number(r.version_id),
    kind: r.kind,
    paragraph_index: Number(r.paragraph_index ?? 0),
    char_offset: Number(r.char_offset ?? 0),
    scroll_ratio: Number(r.scroll_ratio ?? 0),
    quote_exact: r.quote_exact ?? null,
    quote_prefix: r.quote_prefix ?? null,
    quote_suffix: r.quote_suffix ?? null,
    label: r.label ?? null,
    note: r.note ?? null,
    color: r.color ?? null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    ...(r.version_num != null ? { version_num: Number(r.version_num) } : {}),
  };
}

function escapeSnippet(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildSnippet(body, query) {
  const terms = query
    .split(/["'\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);
  const flat = String(body ?? "").replace(/\s+/g, " ");
  const lower = flat.toLowerCase();
  let hitAt = -1;
  let hitLen = 0;
  for (const term of terms) {
    const at = lower.indexOf(term.toLowerCase());
    if (at >= 0 && (hitAt < 0 || at < hitAt)) {
      hitAt = at;
      hitLen = term.length;
    }
  }
  if (hitAt < 0) return escapeSnippet(flat.slice(0, 180)) + (flat.length > 180 ? " …" : "");
  const start = Math.max(0, hitAt - 60);
  const end = Math.min(flat.length, hitAt + hitLen + 120);
  return `${start > 0 ? "… " : ""}${escapeSnippet(flat.slice(start, hitAt))}<mark>${escapeSnippet(
    flat.slice(hitAt, hitAt + hitLen),
  )}</mark>${escapeSnippet(flat.slice(hitAt + hitLen, end))}${end < flat.length ? " …" : ""}`;
}

function tombstoneStmt(table, whereSql, binds, now) {
  return {
    sql: `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
          SELECT sync_uid, ?, ? FROM ${table} WHERE ${whereSql} AND sync_uid IS NOT NULL`,
    values: [table, now, ...binds],
  };
}

function deleteWorkCascadeStatements(workId, slug, now) {
  return [
    tombstoneStmt("bookmarks", "work_id = ?", [workId], now),
    { sql: "DELETE FROM bookmarks WHERE work_id = ?", values: [workId] },
    tombstoneStmt("reading_progress", "work_id = ?", [workId], now),
    { sql: "DELETE FROM reading_progress WHERE work_id = ?", values: [workId] },
    {
      sql: "DELETE FROM paragraph_illustrations WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)",
      values: [workId],
    },
    tombstoneStmt(
      "chapter_versions",
      "chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)",
      [workId],
      now,
    ),
    {
      sql: "DELETE FROM chapter_versions WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)",
      values: [workId],
    },
    tombstoneStmt("chapters", "work_id = ?", [workId], now),
    { sql: "DELETE FROM chapters WHERE work_id = ?", values: [workId] },
    { sql: "DELETE FROM collection_works WHERE work_id = ?", values: [workId] },
    { sql: "DELETE FROM work_tags WHERE work_id = ?", values: [workId] },
    { sql: "DELETE FROM work_covers WHERE work_id = ?", values: [workId] },
    tombstoneStmt("works", "id = ?", [workId], now),
    { sql: "DELETE FROM works WHERE id = ?", values: [workId] },
  ];
}

/** The bridge proxy may live on LIBRARY_SQLITE_BRIDGE or Capacitor.Plugins. */
export function resolveBridge() {
  const g = globalThis;
  return g.LIBRARY_SQLITE_BRIDGE ?? g.Capacitor?.Plugins?.LibrarySQLite ?? null;
}

/**
 * Build a DataSource backed by the native SQLite bridge.
 * @param bridge optional bridge object; defaults to resolving globally per use.
 */
export function createLocalBackend(bridgeArg) {
  let bridge = bridgeArg ?? null;
  let readyPromise = null;

  function getBridge() {
    if (!bridge) bridge = resolveBridge();
    if (!bridge) {
      throw new ApiError(503, "bridge_unavailable", "The local SQLite bridge is not available");
    }
    return bridge;
  }

  function ensureReady() {
    if (!readyPromise) {
      readyPromise = (async () => {
        const b = getBridge();
        if (typeof b.open === "function") await b.open({ name: "library" });
        if (typeof b.execute === "function") {
          await b.execute({ sql: "PRAGMA foreign_keys = ON", values: [] });
        }
        if (typeof b.batch === "function") {
          await b.batch({ statements: LOCAL_SCHEMA.map((sql) => ({ sql, values: [] })) });
        } else {
          for (const sql of LOCAL_SCHEMA) await b.execute({ sql, values: [] });
        }
      })().catch((err) => {
        readyPromise = null;
        if (err instanceof ApiError) throw err;
        throw new ApiError(500, "local_db_error", err?.message || String(err));
      });
    }
    return readyPromise;
  }

  async function all(sql, values = []) {
    const res = await getBridge().query({ sql, values: cleanValues(values) });
    return Array.isArray(res?.rows) ? res.rows : [];
  }

  async function first(sql, values = []) {
    const rows = await all(sql, values);
    return rows[0] ?? null;
  }

  async function exec(sql, values = []) {
    const res = await getBridge().execute({ sql, values: cleanValues(values) });
    return {
      changes: Number(res?.changes ?? 0),
      lastInsertId: Number(res?.lastInsertId ?? res?.last_insert_id ?? 0),
    };
  }

  async function batch(statements) {
    const res = await getBridge().batch({
      statements: statements.map((st) => ({ sql: st.sql, values: cleanValues(st.values ?? []) })),
    });
    return Array.isArray(res?.results) ? res.results : [];
  }

  // ---- shared lookups ------------------------------------------------------

  async function freeWorkSlug(base) {
    let slug = base;
    for (let n = 2; await first("SELECT 1 AS hit FROM works WHERE slug = ? LIMIT 1", [slug]); n += 1) {
      slug = `${base}-${n}`;
    }
    return slug;
  }

  async function freeChapterSlug(workId, base, keep) {
    let slug = base;
    for (let n = 2; ; n += 1) {
      if (slug === keep) return slug;
      const hit = await first("SELECT 1 AS hit FROM chapters WHERE work_id = ? AND slug = ? LIMIT 1", [
        workId,
        slug,
      ]);
      if (!hit) return slug;
      slug = `${base}-${n}`;
    }
  }

  async function resolveTagNames(names) {
    const aliases = new Map();
    const wanted = new Set(names);
    while (wanted.size) {
      const batchNames = [...wanted];
      wanted.clear();
      const placeholders = batchNames.map(() => "?").join(", ");
      const rows = await all(
        `SELECT ta.alias AS alias, t.name AS name
           FROM tag_aliases ta JOIN tags t ON t.id = ta.tag_id
          WHERE ta.alias IN (${placeholders})`,
        batchNames,
      );
      for (const row of rows) {
        const alias = String(row.alias);
        const target = String(row.name);
        aliases.set(alias, target);
        if (!aliases.has(target) && !batchNames.includes(target)) wanted.add(target);
      }
    }
    const out = [];
    for (const name of names) {
      let current = name;
      const seen = new Set();
      while (aliases.has(current) && !seen.has(current)) {
        seen.add(current);
        current = aliases.get(current);
      }
      if (!out.includes(current)) out.push(current);
    }
    return out;
  }

  async function resolveTagName(raw) {
    const lookup = tagLookupName(raw);
    if (!lookup) return null;
    const [resolved] = await resolveTagNames([lookup]);
    return resolved ?? lookup;
  }

  async function tagsForWorks(workIds) {
    const map = new Map();
    if (!workIds.length) return map;
    const placeholders = workIds.map(() => "?").join(",");
    const rows = await all(
      `SELECT wt.work_id, t.name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id
        WHERE wt.work_id IN (${placeholders}) ORDER BY t.name ASC`,
      workIds,
    );
    for (const row of rows) {
      const id = Number(row.work_id);
      const list = map.get(id) ?? [];
      list.push(String(row.name));
      map.set(id, list);
    }
    return map;
  }

  async function recomputeWorkWordCount(workId) {
    await exec(
      `UPDATE works SET word_count_total = COALESCE((
          SELECT SUM(cv.word_count) FROM chapters c
          JOIN chapter_versions cv ON cv.id = c.active_version_id
          WHERE c.work_id = works.id AND c.archived_at IS NULL), 0)
        WHERE id = ?`,
      [workId],
    );
  }

  async function resolveChapterId(workSlug, rawId) {
    const id = parseId(rawId);
    if (!id) throw new ApiError(400, "bad_id", "Invalid chapter id");
    const row = await first(
      `SELECT c.id FROM chapters c JOIN works w ON w.id = c.work_id WHERE c.id = ? AND w.slug = ?`,
      [id, workSlug],
    );
    if (!row) throw new ApiError(404, "not_found", "Chapter not found");
    return Number(row.id);
  }

  // ---- works ---------------------------------------------------------------

  async function listWorksImpl(query) {
    const where = ["w.archived_at IS NULL"];
    const binds = [];

    if (query.kind) {
      where.push("w.kind = ?");
      binds.push(query.kind);
    }
    if (query.status) {
      where.push("w.status = ?");
      binds.push(query.status);
    }
    if (query.tag) {
      const tag = (await resolveTagName(query.tag)) ?? query.tag;
      where.push(
        "w.id IN (SELECT wt.work_id FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE t.name = ?)",
      );
      binds.push(tag);
    }
    if (query.collection) {
      where.push(
        "w.id IN (SELECT cw.work_id FROM collection_works cw JOIN collections c ON c.id = cw.collection_id WHERE c.slug = ?)",
      );
      binds.push(query.collection);
    }
    if (query.favorite) where.push("w.favorite = 1");
    if (query.q) {
      where.push(
        "(instr(lower(w.title), lower(?)) > 0 OR instr(lower(COALESCE(w.author,'')), lower(?)) > 0 OR instr(lower(COALESCE(w.summary,'')), lower(?)) > 0)",
      );
      binds.push(query.q, query.q, query.q);
    }
    const random = query.sort === "random";
    const sort =
      query.sort === "progress" ? "progress" : query.sort === "updated" ? "updated" : "id";
    if (query.cursor && !random) {
      if (sort === "progress") {
        where.push("(COALESCE(rp.updated_at, '') < ? OR (COALESCE(rp.updated_at, '') = ? AND w.id < ?))");
        binds.push(query.cursor.p ?? "", query.cursor.p ?? "", query.cursor.id);
      } else if (sort === "updated") {
        where.push("(w.updated_at < ? OR (w.updated_at = ? AND w.id < ?))");
        binds.push(query.cursor.p ?? "", query.cursor.p ?? "", query.cursor.id);
      } else {
        where.push("w.id > ?");
        binds.push(query.cursor.id);
      }
    }

    const limit = clampInt(query.limit, 1, 100, 24);
    const orderBy = random
      ? "RANDOM()"
      : sort === "progress"
        ? "COALESCE(rp.updated_at, '') DESC, w.id DESC"
        : sort === "updated"
          ? "w.updated_at DESC, w.id DESC"
          : "w.id ASC";
    const offset = query.cursor ? 0 : clampInt(query.offset, 0, 10_000_000, 0);
    const limitSql = offset > 0 ? "LIMIT ? OFFSET ?" : "LIMIT ?";
    const sql = `
      SELECT w.id, w.slug, w.title, w.author, w.kind, w.status, w.summary,
             w.cover_r2_key, w.word_count_total, w.archived_at, w.created_at, w.updated_at,
             w.favorite,
             (SELECT COUNT(*) FROM chapters c
               WHERE c.work_id = w.id AND c.archived_at IS NULL) AS chapter_count,
             CASE WHEN rp.updated_at IS NULL THEN 0 ELSE (
               SELECT COUNT(*) FROM chapters nc
                WHERE nc.work_id = w.id AND nc.archived_at IS NULL
                  AND (SELECT MIN(cv.created_at) FROM chapter_versions cv
                        WHERE cv.chapter_id = nc.id) > rp.updated_at
             ) END AS new_chapters,
             rp.chapter_id AS rp_chapter_id,
             rp.paragraph_index AS rp_paragraph_index,
             rp.scroll_ratio AS rp_scroll_ratio,
             rp.updated_at AS rp_updated_at,
             rc.slug AS rp_chapter_slug,
             rc.title AS rp_chapter_title
        FROM works w
        LEFT JOIN reading_progress rp ON rp.work_id = w.id
        LEFT JOIN chapters rc ON rc.id = rp.chapter_id
       WHERE ${where.join(" AND ")} ORDER BY ${orderBy} ${limitSql}`;
    const rows = await all(sql, [...binds, limit + 1, ...(offset > 0 ? [offset] : [])]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const tagMap = await tagsForWorks(page.map((r) => Number(r.id)));

    const items = page.map((r) => {
      const workId = Number(r.id);
      const rpChapterId = r.rp_chapter_id == null ? null : Number(r.rp_chapter_id);
      return {
        slug: String(r.slug),
        title: String(r.title),
        author: r.author ?? null,
        kind: r.kind,
        status: String(r.status),
        summary: r.summary ?? null,
        coverUrl: r.cover_r2_key ? `/api/media/${encodeKey(String(r.cover_r2_key))}` : null,
        wordCountTotal: Number(r.word_count_total ?? 0),
        chapterCount: Number(r.chapter_count ?? 0),
        updatedAt: String(r.updated_at),
        favorite: Number(r.favorite ?? 0) === 1,
        tags: tagMap.get(workId) ?? [],
        newChapters: Number(r.new_chapters ?? 0),
        progress:
          rpChapterId == null
            ? null
            : {
                workId,
                chapterId: rpChapterId,
                chapterSlug: String(r.rp_chapter_slug ?? ""),
                chapterTitle: String(r.rp_chapter_title ?? ""),
                paragraphIndex: Number(r.rp_paragraph_index ?? 0),
                scrollRatio: Number(r.rp_scroll_ratio ?? 0),
                updatedAt: String(r.rp_updated_at ?? ""),
              },
      };
    });

    const last = page[page.length - 1];
    let nextCursor = null;
    if (hasMore && last) {
      nextCursor =
        sort === "progress"
          ? encodeCursor({ id: Number(last.id), p: String(last.rp_updated_at ?? "") })
          : sort === "updated"
            ? encodeCursor({ id: Number(last.id), p: String(last.updated_at ?? "") })
            : encodeCursor({ id: Number(last.id) });
    }
    return { items, nextCursor };
  }

  async function getWorkDetailImpl(slug) {
    const work = await first(
      `SELECT id, slug, title, author, kind, status, summary, cover_r2_key,
              word_count_total, lang, origin, favorite, created_at, updated_at,
              source_url, source_adapter, last_follow_at, follow_error
         FROM works WHERE slug = ? AND archived_at IS NULL`,
      [slug],
    );
    if (!work) return null;
    const workId = Number(work.id);

    const tagRows = await all(
      `SELECT t.name, wt.from_cli, wt.from_web FROM work_tags wt JOIN tags t ON t.id = wt.tag_id
        WHERE wt.work_id = ? ORDER BY t.name`,
      [workId],
    );
    const collectionRows = await all(
      `SELECT c.slug, c.title, cw.position FROM collection_works cw JOIN collections c ON c.id = cw.collection_id
        WHERE cw.work_id = ? ORDER BY cw.position ASC, c.id ASC`,
      [workId],
    );
    const chapterRows = await all(
      `SELECT c.id, c.slug, c.title, c.volume_num, c.volume_label, c.chapter_number, c.updated_at,
              COALESCE(cv.word_count, 0) AS word_count
         FROM chapters c LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE c.work_id = ? AND c.archived_at IS NULL
        ORDER BY c.volume_num ASC, c.chapter_number ASC, c.id ASC`,
      [workId],
    );
    const progressRow = await first(
      `SELECT rp.chapter_id, rp.paragraph_index, rp.scroll_ratio, rp.updated_at, c.slug AS chapter_slug
         FROM reading_progress rp JOIN chapters c ON c.id = rp.chapter_id WHERE rp.work_id = ?`,
      [workId],
    );
    const bookmarkCount = await first(
      `SELECT COUNT(*) AS n FROM bookmarks b
         JOIN chapters c ON c.id = b.chapter_id
         JOIN works w ON w.id = b.work_id
        WHERE b.work_id = ? AND c.archived_at IS NULL AND w.archived_at IS NULL`,
      [workId],
    );
    const newChapterRow = await first(
      `SELECT COUNT(*) AS n FROM chapters nc
        WHERE nc.work_id = ? AND nc.archived_at IS NULL
          AND (SELECT MIN(cv.created_at) FROM chapter_versions cv WHERE cv.chapter_id = nc.id)
              > (SELECT updated_at FROM reading_progress WHERE work_id = ?)`,
      [workId, workId],
    );

    return {
      work: {
        id: workId,
        slug: String(work.slug),
        title: String(work.title),
        author: work.author ?? null,
        kind: work.kind,
        status: String(work.status),
        summary: work.summary ?? null,
        coverUrl: work.cover_r2_key ? `/api/media/${encodeKey(String(work.cover_r2_key))}` : null,
        wordCountTotal: Number(work.word_count_total ?? 0),
        lang: work.lang ?? null,
        origin: String(work.origin ?? "cli"),
        favorite: Number(work.favorite ?? 0) === 1,
        createdAt: String(work.created_at),
        updatedAt: String(work.updated_at),
        sourceUrl: work.source_url ?? null,
        sourceAdapter: work.source_adapter ?? null,
        lastFollowAt: work.last_follow_at ?? null,
        followError: work.follow_error ?? null,
      },
      tags: tagRows.map((r) => String(r.name)),
      tagDetails: tagRows.map((r) => ({
        name: String(r.name),
        fromCli: Number(r.from_cli ?? 0) === 1,
        fromWeb: Number(r.from_web ?? 0) === 1,
      })),
      collections: collectionRows.map((r) => ({
        slug: String(r.slug),
        title: String(r.title),
        position: Number(r.position ?? 0),
      })),
      chapters: chapterRows.map((r) => ({
        id: Number(r.id),
        slug: String(r.slug),
        title: String(r.title),
        volumeNum: Number(r.volume_num),
        volumeLabel: r.volume_label ?? null,
        chapterNumber: Number(r.chapter_number),
        wordCount: Number(r.word_count ?? 0),
        updatedAt: String(r.updated_at),
      })),
      progress: progressRow
        ? {
            chapterId: Number(progressRow.chapter_id),
            chapterSlug: String(progressRow.chapter_slug),
            paragraphIndex: Number(progressRow.paragraph_index ?? 0),
            scrollRatio: Number(progressRow.scroll_ratio ?? 0),
            updatedAt: String(progressRow.updated_at),
          }
        : null,
      bookmarkCount: Number(bookmarkCount?.n ?? 0),
      newChapters: Number(newChapterRow?.n ?? 0),
    };
  }

  async function setWorkTagsImpl(workSlug, tags) {
    const work = await first("SELECT id FROM works WHERE slug = ? AND archived_at IS NULL", [workSlug]);
    if (!work) fail(404, "Work not found");
    const workId = Number(work.id);
    let names = [];
    for (const raw of tags) {
      const parsed = tagTokens(raw);
      if (String(raw ?? "").trim() && !parsed.length) fail(400, TAG_SHAPE);
      for (const name of parsed) if (!names.includes(name)) names.push(name);
    }
    names = await resolveTagNames(names);
    if (names.length > MAX_TAGS) fail(400, `A work can have at most ${MAX_TAGS} tags`);
    const inNames = `(SELECT id FROM tags WHERE name IN (${names.map(() => "?").join(",") || "NULL"}))`;
    const statements = [
      ...names.map((name) => ({
        sql: "INSERT OR IGNORE INTO tags (name, category) VALUES (?, 'general')",
        values: [name],
      })),
      {
        sql: `UPDATE work_tags SET from_web = 0 WHERE work_id = ? AND tag_id NOT IN ${inNames}`,
        values: [workId, ...names],
      },
    ];
    if (names.length) {
      statements.push(
        {
          sql: `INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_web)
                SELECT w.id, t.id, 1 FROM works w, tags t WHERE w.id = ? AND t.name IN (${names.map(() => "?").join(",")})`,
          values: [workId, ...names],
        },
        {
          sql: `UPDATE work_tags SET from_web = 1 WHERE work_id = ? AND tag_id IN ${inNames}`,
          values: [workId, ...names],
        },
      );
    }
    statements.push({
      sql: "DELETE FROM work_tags WHERE work_id = ? AND from_cli = 0 AND from_web = 0",
      values: [workId],
    });
    await batch(statements);
    const rows = await all(
      `SELECT t.name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE wt.work_id = ? ORDER BY t.name`,
      [workId],
    );
    return { ok: true, tags: rows.map((row) => String(row.name)) };
  }

  async function createWorkImpl(input) {
    const title = String(input.title ?? "").trim();
    if (!title) fail(400, "title is required");
    if (title.length > MAX_TITLE_CHARS) fail(400, `title must be ${MAX_TITLE_CHARS} characters or fewer`);
    const kind = String(input.kind ?? "novel");
    if (!WORK_KINDS.has(kind)) fail(400, "kind must be novel, article or note");
    const status = input.status == null ? "completed" : String(input.status);
    if (!WORK_STATUSES.has(status)) fail(400, "status must be ongoing, completed or oneshot");
    const author = optionalText(input.author, MAX_AUTHOR_CHARS, "author");
    const summary = optionalText(input.summary, MAX_SUMMARY_CHARS, "summary");
    const lang = parseLang(input.lang);
    const tags = tagList(input.tags);
    const source = parseSourceUrl(input.sourceUrl ?? null);

    const base = slugify(title, { fallback: "work" });
    const slug = await freeWorkSlug(base);
    const now = nowIso();
    const inserted = await exec(
      `INSERT INTO works (slug, title, author, kind, status, summary, lang, origin, word_count_total, source_url, source_adapter, created_at, updated_at, sync_uid)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'web', 0, ?, ?, ?, ?, ?)`,
      [
        slug,
        title,
        author,
        kind,
        status,
        summary,
        lang,
        source.url || null,
        null,
        now,
        now,
        randomUid(),
      ],
    );
    const workId = inserted.lastInsertId;

    try {
      if (tags.length) await setWorkTagsImpl(slug, tags);
    } catch (err) {
      await batch(deleteWorkCascadeStatements(workId, slug, nowIso()));
      throw err;
    }

    let chapter = null;
    if (input.chapter && typeof input.chapter.body === "string" && input.chapter.body.trim()) {
      try {
        const added = await addChapterImpl(slug, {
          title: input.chapter.title || "Chapter 1",
          body: input.chapter.body,
        });
        chapter = { id: added.chapter.id, slug: added.chapter.slug, title: added.chapter.title };
      } catch (err) {
        await batch(deleteWorkCascadeStatements(workId, slug, nowIso()));
        throw err;
      }
    }
    return { ok: true, work: { id: workId, slug, title }, chapter };
  }

  async function updateWorkImpl(slug, patch) {
    const work = await first("SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL", [slug]);
    if (!work) fail(404, "Work not found");
    const sets = [];
    const binds = [];
    const oldSlug = String(work.slug);
    let newSlug = oldSlug;
    if (patch.slug !== undefined) {
      const rawSlug = String(patch.slug).trim();
      if (!rawSlug) fail(400, "slug cannot be empty");
      newSlug = slugify(rawSlug, { fallback: "work" });
      if (newSlug !== oldSlug) {
        const clash = await first("SELECT 1 AS hit FROM works WHERE slug = ? AND id <> ? LIMIT 1", [
          newSlug,
          Number(work.id),
        ]);
        if (clash) fail(409, "slug is already in use");
        sets.push("slug = ?");
        binds.push(newSlug);
      }
    }
    if (patch.title !== undefined) {
      const title = String(patch.title).trim();
      if (!title) fail(400, "title cannot be empty");
      if (title.length > MAX_TITLE_CHARS) fail(400, `title must be ${MAX_TITLE_CHARS} characters or fewer`);
      sets.push("title = ?");
      binds.push(title);
    }
    if (patch.author !== undefined) {
      const author = optionalText(patch.author, MAX_AUTHOR_CHARS, "author");
      sets.push("author = ?");
      binds.push(author);
    }
    if (patch.summary !== undefined) {
      const summary = optionalText(patch.summary, MAX_SUMMARY_CHARS, "summary");
      sets.push("summary = ?");
      binds.push(summary);
    }
    if (patch.kind !== undefined) {
      if (!WORK_KINDS.has(String(patch.kind))) fail(400, "kind must be novel, article or note");
      sets.push("kind = ?");
      binds.push(String(patch.kind));
    }
    if (patch.status !== undefined) {
      if (!WORK_STATUSES.has(String(patch.status))) fail(400, "status must be ongoing, completed or oneshot");
      sets.push("status = ?");
      binds.push(String(patch.status));
    }
    if (patch.lang !== undefined) {
      const lang = parseLang(patch.lang);
      sets.push("lang = ?");
      binds.push(lang);
    }
    if (patch.sourceUrl !== undefined) {
      const source = parseSourceUrl(patch.sourceUrl);
      if (!source) {
        sets.push("source_url = NULL", "source_adapter = NULL");
      } else {
        sets.push("source_url = ?", "source_adapter = ?");
        binds.push(source, null);
      }
    }
    const updatedAt = nowIso();
    if (sets.length) {
      await exec(`UPDATE works SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`, [
        ...binds,
        updatedAt,
        Number(work.id),
      ]);
    }
    if (patch.tags !== undefined) {
      const tags = tagList(patch.tags);
      await setWorkTagsImpl(newSlug, tags);
    }
    return { ok: true, slug: newSlug, updatedAt };
  }

  async function deleteWorkImpl(slug) {
    const work = await first("SELECT id, slug FROM works WHERE slug = ?", [slug]);
    if (!work) fail(404, "Work not found");
    const now = nowIso();
    await batch(deleteWorkCascadeStatements(Number(work.id), String(work.slug), now));
    return { ok: true, slug: String(work.slug) };
  }

  // ---- chapters & versions -------------------------------------------------

  async function getChapterPayloadImpl(workSlug, chapterSlug) {
    const row = await first(
      `SELECT c.id, c.slug, c.title, c.volume_num, c.volume_label, c.chapter_number, c.active_version_id,
              w.id AS work_id, w.slug AS work_slug, w.title AS work_title, w.kind AS work_kind,
              w.lang AS work_lang, w.origin AS work_origin, w.favorite AS work_favorite,
              cv.id AS v_id, cv.version_num, cv.content_hash, cv.storage_mode, cv.body_text, cv.r2_key,
              cv.word_count, cv.source_filename, cv.created_at AS v_created_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE w.slug = ? AND c.slug = ? AND w.archived_at IS NULL AND c.archived_at IS NULL`,
      [workSlug, chapterSlug],
    );
    if (!row) return null;
    if (row.v_id == null) throw new Error("Chapter has no active version");
    const chapterId = Number(row.id);
    const workId = Number(row.work_id);
    if (row.storage_mode === "r2" && row.body_text == null) {
      throw new Error("Version is stored in R2 and is not available offline");
    }
    const body = row.body_text ?? "";

    const prev = await first(
      `SELECT slug, title FROM chapters
        WHERE work_id = ? AND archived_at IS NULL
          AND (volume_num, chapter_number, id) < (?, ?, ?)
        ORDER BY volume_num DESC, chapter_number DESC, id DESC LIMIT 1`,
      [workId, Number(row.volume_num), Number(row.chapter_number), chapterId],
    );
    const next = await first(
      `SELECT slug, title FROM chapters
        WHERE work_id = ? AND archived_at IS NULL
          AND (volume_num, chapter_number, id) > (?, ?, ?)
        ORDER BY volume_num ASC, chapter_number ASC, id ASC LIMIT 1`,
      [workId, Number(row.volume_num), Number(row.chapter_number), chapterId],
    );
    const bookmarkRows = await all(
      `SELECT b.*, cv.version_num FROM bookmarks b
         LEFT JOIN chapter_versions cv ON cv.id = b.version_id
        WHERE b.chapter_id = ? ORDER BY b.paragraph_index ASC, b.char_offset ASC, b.id ASC`,
      [chapterId],
    );
    const artRows = await all(
      `SELECT paragraph_index, r2_key, prompt, created_at, updated_at
         FROM paragraph_illustrations WHERE chapter_id = ? ORDER BY paragraph_index ASC`,
      [chapterId],
    );

    return {
      work: {
        id: workId,
        slug: String(row.work_slug),
        title: String(row.work_title),
        kind: row.work_kind,
        lang: row.work_lang ?? null,
        origin: String(row.work_origin ?? "cli"),
        favorite: Number(row.work_favorite ?? 0) === 1,
      },
      chapter: {
        id: chapterId,
        slug: String(row.slug),
        title: String(row.title),
        volumeNum: Number(row.volume_num),
        volumeLabel: row.volume_label ?? null,
        chapterNumber: Number(row.chapter_number),
        activeVersionId: Number(row.v_id),
      },
      version: {
        id: Number(row.v_id),
        versionNum: Number(row.version_num),
        contentHash: String(row.content_hash),
        storageMode: String(row.storage_mode),
        wordCount: Number(row.word_count ?? 0),
        createdAt: String(row.v_created_at),
        sourceFilename: String(row.source_filename),
      },
      body,
      prev: prev ? { slug: String(prev.slug), title: String(prev.title) } : null,
      next: next ? { slug: String(next.slug), title: String(next.title) } : null,
      bookmarks: bookmarkRows.map(mapBookmark),
      illustrations: artRows.map((r) => ({
        paragraphIndex: Number(r.paragraph_index),
        url: `/api/media/${encodeKey(String(r.r2_key))}`,
        prompt: String(r.prompt ?? ""),
        createdAt: String(r.created_at ?? ""),
        updatedAt: String(r.updated_at ?? ""),
      })),
    };
  }

  async function addChapterImpl(workSlug, input, sourceFilename = "web:chapter") {
    const work = await first("SELECT id FROM works WHERE slug = ? AND archived_at IS NULL", [workSlug]);
    if (!work) fail(404, "Work not found");
    const workId = Number(work.id);
    const body = String(input.body ?? "");
    if (!body.trim()) fail(400, "Chapter body cannot be empty");
    if (encoder.encode(body).length > MAX_WEB_BODY_BYTES) fail(413, "Chapter body is too large (2 MB limit)");

    let volumeNum;
    if (input.volumeNum == null) {
      const lastVolume = await first(
        `SELECT volume_num FROM chapters WHERE work_id = ? AND archived_at IS NULL
          ORDER BY volume_num DESC, chapter_number DESC, id DESC LIMIT 1`,
        [workId],
      );
      volumeNum = Number(lastVolume?.volume_num ?? 1);
    } else {
      volumeNum = Math.trunc(Number(input.volumeNum));
    }
    if (!Number.isFinite(volumeNum) || volumeNum < 1 || volumeNum > 1000) {
      fail(400, "volumeNum must be between 1 and 1000");
    }
    const volumeLabel = optionalText(input.volumeLabel, MAX_VOLUME_LABEL_CHARS, "volumeLabel");
    const lastNumber = await first(
      "SELECT COALESCE(MAX(chapter_number), 0) AS n FROM chapters WHERE work_id = ? AND volume_num = ?",
      [workId, volumeNum],
    );
    const chapterNumber = Number(lastNumber?.n ?? 0) + 1;
    const title = (String(input.title ?? "").trim() || `Chapter ${chapterNumber}`).slice(0, MAX_TITLE_CHARS);
    const base = slugify(`${String(chapterNumber).padStart(3, "0")}-${title}`, {
      fallback: `chapter-${chapterNumber}`,
    });
    const chapterSlug = await freeChapterSlug(workId, base);
    const contentHash = sha256Hex(body);
    const wordCount = countWords(body);
    const now = nowIso();
    const inserted = await exec(
      `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at, source_url, sync_uid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        workId,
        volumeNum,
        volumeLabel,
        chapterNumber,
        chapterSlug,
        title,
        now,
        input.sourceUrl?.trim() || null,
        randomUid(),
      ],
    );
    const chapterId = inserted.lastInsertId;
    await batch([
      {
        sql: `INSERT INTO chapter_versions
                (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
              VALUES (?, 1, ?, 'inline', ?, NULL, ?, ?, ?, ?)`,
        values: [chapterId, contentHash, body, wordCount, sourceFilename, now, randomUid()],
      },
      {
        sql: `UPDATE chapters SET active_version_id = (
                SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
              ) WHERE id = ?`,
        values: [chapterId],
      },
      { sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [now, workId] },
    ]);
    await recomputeWorkWordCount(workId);
    const versionRow = await first(
      "SELECT id FROM chapter_versions WHERE chapter_id = ? ORDER BY version_num DESC LIMIT 1",
      [chapterId],
    );
    return {
      ok: true,
      chapter: { id: chapterId, slug: chapterSlug, title, chapterNumber, volumeNum },
      version: {
        id: Number(versionRow?.id ?? 0),
        versionNum: 1,
        wordCount,
        storageMode: "inline",
      },
      ftsIndexed: true,
    };
  }

  async function createChapterVersionImpl(chapterId, input) {
    const row = await first(
      `SELECT c.id, c.slug AS chapter_slug, c.work_id, c.active_version_id, w.slug AS work_slug
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.id = ? AND c.archived_at IS NULL`,
      [chapterId],
    );
    if (!row) fail(404, "Chapter not found");
    if (row.active_version_id == null) fail(409, "Chapter has no active version");
    if (Number(row.active_version_id) !== input.baseVersionId) {
      fail(
        409,
        "Chapter changed since you opened it (another edit or an import). Reload and edit again.",
      );
    }
    const body = input.body;
    if (!body.trim()) fail(400, "Chapter body cannot be empty");
    if (encoder.encode(body).length > MAX_WEB_BODY_BYTES) fail(413, "Chapter body is too large (2 MB limit)");
    const contentHash = sha256Hex(body);
    const wordCount = countWords(body);
    const createdAt = nowIso();
    const workId = Number(row.work_id);
    await batch([
      {
        sql: `INSERT INTO chapter_versions
                (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
              VALUES (?, COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = ?), 0) + 1,
                      ?, 'inline', ?, NULL, ?, 'web:edit', ?, ?)`,
        values: [chapterId, chapterId, contentHash, body, wordCount, createdAt, randomUid()],
      },
      {
        sql: `UPDATE chapters SET active_version_id = (
                SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
              ), updated_at = ? WHERE id = ?`,
        values: [createdAt, chapterId],
      },
      { sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [createdAt, workId] },
    ]);
    await recomputeWorkWordCount(workId);
    const inserted = await first(
      "SELECT id, version_num FROM chapter_versions WHERE chapter_id = ? ORDER BY version_num DESC LIMIT 1",
      [chapterId],
    );
    return {
      ok: true,
      chapterId,
      versionNum: Number(inserted?.version_num ?? 0),
      versionId: Number(inserted?.id ?? 0),
      contentHash,
      wordCount,
      storageMode: "inline",
      ftsIndexed: true,
      createdAt,
    };
  }

  async function rollbackChapterImpl(chapterId, versionNum) {
    const target = await first(
      "SELECT id, version_num FROM chapter_versions WHERE chapter_id = ? AND version_num = ?",
      [chapterId, versionNum],
    );
    if (!target) fail(404, "Version not found");
    const chapter = await first("SELECT id, work_id FROM chapters WHERE id = ?", [chapterId]);
    if (!chapter) fail(404, "Chapter not found");
    const now = nowIso();
    await batch([
      {
        sql: "UPDATE chapters SET active_version_id = ?, updated_at = ? WHERE id = ?",
        values: [Number(target.id), now, chapterId],
      },
      {
        sql: `UPDATE works SET word_count_total = COALESCE((
                SELECT SUM(cv.word_count) FROM chapters c
                JOIN chapter_versions cv ON cv.id = c.active_version_id
                WHERE c.work_id = works.id AND c.archived_at IS NULL), 0),
                updated_at = ?
              WHERE id = ?`,
        values: [now, Number(chapter.work_id)],
      },
    ]);
    return {
      ok: true,
      chapterId,
      versionNum: Number(target.version_num),
      versionId: Number(target.id),
      ftsIndexed: true,
    };
  }

  async function updateChapterImpl(chapterId, patch) {
    const chapter = await first(
      `SELECT c.id, c.slug, c.title, c.work_id, c.volume_num, c.volume_label, c.chapter_number, w.slug AS work_slug
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.id = ? AND c.archived_at IS NULL`,
      [chapterId],
    );
    if (!chapter) fail(404, "Chapter not found");
    const workId = Number(chapter.work_id);
    const oldSlug = String(chapter.slug);
    const oldVolume = Number(chapter.volume_num);
    const oldNumber = Number(chapter.chapter_number);
    let title = String(chapter.title);
    if (patch.title !== undefined) {
      title = String(patch.title).trim();
      if (!title) fail(400, "title cannot be empty");
      if (title.length > MAX_TITLE_CHARS) fail(400, `title must be ${MAX_TITLE_CHARS} characters or fewer`);
    }
    let volumeNum = oldVolume;
    if (patch.volumeNum !== undefined) {
      volumeNum = Math.trunc(Number(patch.volumeNum));
      if (!Number.isFinite(volumeNum) || volumeNum < 1 || volumeNum > 1000) {
        fail(400, "volumeNum must be between 1 and 1000");
      }
    }
    let volumeLabel = chapter.volume_label ?? null;
    if (patch.volumeLabel !== undefined) {
      volumeLabel = optionalText(patch.volumeLabel, MAX_VOLUME_LABEL_CHARS, "volumeLabel");
    }
    let chapterNumber = oldNumber;
    if (patch.chapterNumber !== undefined) {
      chapterNumber = Math.trunc(Number(patch.chapterNumber));
      if (!Number.isFinite(chapterNumber) || chapterNumber < 1 || chapterNumber > 100000) {
        fail(400, "chapterNumber must be between 1 and 100000");
      }
    }
    if (volumeNum !== oldVolume) {
      if (patch.chapterNumber === undefined) {
        const last = await first(
          "SELECT COALESCE(MAX(chapter_number), 0) AS n FROM chapters WHERE work_id = ? AND volume_num = ? AND id <> ?",
          [workId, volumeNum, chapterId],
        );
        chapterNumber = Number(last?.n ?? 0) + 1;
      }
      if (patch.volumeLabel === undefined) {
        const targetLabel = await first(
          `SELECT volume_label FROM chapters
            WHERE work_id = ? AND volume_num = ? AND id <> ?
              AND volume_label IS NOT NULL AND TRIM(volume_label) <> ''
            ORDER BY chapter_number ASC, id ASC LIMIT 1`,
          [workId, volumeNum, chapterId],
        );
        volumeLabel = targetLabel?.volume_label ?? null;
      }
    }
    let newSlug = oldSlug;
    if (title !== String(chapter.title)) {
      const base = slugify(`${String(chapterNumber).padStart(3, "0")}-${title}`, {
        fallback: `chapter-${chapterNumber}`,
      });
      newSlug = await freeChapterSlug(workId, base, oldSlug);
    }
    const now = nowIso();
    const statements = [];
    if (chapterNumber !== oldNumber || volumeNum !== oldVolume) {
      statements.push(
        {
          sql: `UPDATE chapters SET chapter_number = chapter_number - 1, updated_at = ?
                 WHERE work_id = ? AND volume_num = ? AND chapter_number > ?`,
          values: [now, workId, oldVolume, oldNumber],
        },
        {
          sql: `UPDATE chapters SET chapter_number = chapter_number + 1, updated_at = ?
                 WHERE work_id = ? AND volume_num = ? AND chapter_number >= ?`,
          values: [now, workId, volumeNum, chapterNumber],
        },
      );
    }
    statements.push(
      {
        sql: `UPDATE chapters SET title = ?, slug = ?, chapter_number = ?, volume_num = ?, volume_label = ?, updated_at = ?
               WHERE id = ?`,
        values: [title, newSlug, chapterNumber, volumeNum, volumeLabel, now, chapterId],
      },
      { sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [now, workId] },
    );
    await batch(statements);
    return {
      ok: true,
      chapter: { id: chapterId, slug: newSlug, title, chapterNumber, volumeNum },
      ftsIndexed: true,
    };
  }

  async function deleteChapterImpl(chapterId) {
    const chapter = await first(
      `SELECT c.id, c.slug, c.work_id, c.volume_num, c.chapter_number, w.slug AS work_slug
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.id = ?`,
      [chapterId],
    );
    if (!chapter) fail(404, "Chapter not found");
    const workId = Number(chapter.work_id);
    const volumeNum = Number(chapter.volume_num);
    const siblings = await all(
      `SELECT id, chapter_number FROM chapters
        WHERE work_id = ? AND volume_num = ? AND id <> ?
        ORDER BY chapter_number, id`,
      [workId, volumeNum, chapterId],
    );
    const now = nowIso();
    const statements = [
      tombstoneStmt("bookmarks", "chapter_id = ?", [chapterId], now),
      { sql: "DELETE FROM bookmarks WHERE chapter_id = ?", values: [chapterId] },
      tombstoneStmt("reading_progress", "chapter_id = ?", [chapterId], now),
      { sql: "DELETE FROM reading_progress WHERE chapter_id = ?", values: [chapterId] },
      { sql: "DELETE FROM paragraph_illustrations WHERE chapter_id = ?", values: [chapterId] },
      tombstoneStmt("chapter_versions", "chapter_id = ?", [chapterId], now),
      { sql: "DELETE FROM chapter_versions WHERE chapter_id = ?", values: [chapterId] },
      tombstoneStmt("chapters", "id = ?", [chapterId], now),
      { sql: "DELETE FROM chapters WHERE id = ?", values: [chapterId] },
      ...siblings
        .map((row, index) => ({ id: Number(row.id), number: index + 1, was: Number(row.chapter_number) }))
        .filter((row) => row.was !== row.number)
        .map((row) => ({
          sql: "UPDATE chapters SET chapter_number = ?, updated_at = ? WHERE id = ?",
          values: [row.number, now, row.id],
        })),
      { sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [now, workId] },
    ];
    await batch(statements);
    await recomputeWorkWordCount(workId);
    return {
      ok: true,
      id: chapterId,
      slug: String(chapter.slug),
      workSlug: String(chapter.work_slug),
    };
  }

  async function splitChapterImpl(chapterId, input) {
    const chapter = await first(
      `SELECT c.id, c.slug, c.title, c.work_id, c.volume_num, c.volume_label, c.chapter_number,
              c.active_version_id, w.slug AS work_slug
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.id = ? AND c.archived_at IS NULL`,
      [chapterId],
    );
    if (!chapter) fail(404, "Chapter not found");
    if (chapter.active_version_id == null) fail(409, "Chapter has no active version");
    if (Number(chapter.active_version_id) !== input.baseVersionId) {
      fail(
        409,
        "Chapter changed since you opened it (another edit or an import). Reload and split again.",
      );
    }
    const version = await first(
      `SELECT id, body_text, r2_key, storage_mode FROM chapter_versions WHERE id = ?`,
      [Number(chapter.active_version_id)],
    );
    if (!version) fail(409, "Active version is missing");
    if (version.storage_mode === "r2" && version.body_text == null) {
      fail(409, "Active version is stored in R2 and is not available offline");
    }
    const body = version.body_text ?? "";
    const offset = Math.trunc(Number(input.atOffset));
    if (!Number.isFinite(offset) || offset <= 0 || offset >= body.length) {
      fail(400, "Split point is outside the chapter body");
    }
    const atParagraph = Math.trunc(Number(input.atParagraph));
    if (!Number.isFinite(atParagraph) || atParagraph < 1) {
      fail(400, "Split point must be a paragraph after the first");
    }
    const firstBody = body.slice(0, offset).replace(/\s+$/, "");
    const secondBody = body.slice(offset);
    if (!firstBody.trim() || !secondBody.trim()) fail(400, "Both halves must contain text");

    const workId = Number(chapter.work_id);
    const parentSlug = String(chapter.slug);
    const parentTitle = String(chapter.title);
    const title =
      (input.title ?? "").trim().slice(0, MAX_TITLE_CHARS) || `${parentTitle} (part 2)`;
    const chapterNumber = Number(chapter.chapter_number);
    const createdAt = nowIso();
    const base = slugify(title, { fallback: `${parentSlug}-part-2` });
    const slug = await freeChapterSlug(workId, base);
    const firstHash = sha256Hex(firstBody);
    const secondHash = sha256Hex(secondBody);
    const newIdExpr = "(SELECT id FROM chapters WHERE work_id = ? AND slug = ?)";
    const newVersionExpr = "(SELECT active_version_id FROM chapters WHERE work_id = ? AND slug = ?)";

    await batch([
      {
        sql: `UPDATE chapters SET chapter_number = chapter_number + 1, updated_at = ?
               WHERE work_id = ? AND volume_num = ? AND chapter_number > ?`,
        values: [createdAt, workId, Number(chapter.volume_num), chapterNumber],
      },
      {
        sql: `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at, sync_uid)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        values: [
          workId,
          Number(chapter.volume_num),
          chapter.volume_label ?? null,
          chapterNumber + 1,
          slug,
          title,
          createdAt,
          randomUid(),
        ],
      },
      {
        sql: `INSERT INTO chapter_versions
                (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
              SELECT c.id, COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = c.id), 0) + 1,
                     ?, 'inline', ?, NULL, ?, 'web:split', ?, ?
                FROM chapters c WHERE c.id = ?`,
        values: [firstHash, firstBody, countWords(firstBody), createdAt, randomUid(), chapterId],
      },
      {
        sql: `UPDATE chapters SET active_version_id = (
                SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
              ), updated_at = ? WHERE id = ?`,
        values: [createdAt, chapterId],
      },
      {
        sql: `INSERT INTO chapter_versions
                (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
              SELECT c.id, 1, ?, 'inline', ?, NULL, ?, 'web:split', ?, ?
                FROM chapters c WHERE c.work_id = ? AND c.slug = ?`,
        values: [secondHash, secondBody, countWords(secondBody), createdAt, randomUid(), workId, slug],
      },
      {
        sql: `UPDATE chapters SET active_version_id = (
                SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
              ), updated_at = ? WHERE work_id = ? AND slug = ?`,
        values: [createdAt, workId, slug],
      },
      {
        sql: `UPDATE bookmarks
                SET chapter_id = ${newIdExpr},
                    version_id = ${newVersionExpr},
                    paragraph_index = paragraph_index - ?,
                    updated_at = ?
              WHERE chapter_id = ? AND paragraph_index >= ?`,
        values: [workId, slug, workId, slug, atParagraph, createdAt, chapterId, atParagraph],
      },
      {
        sql: `UPDATE reading_progress
                SET chapter_id = ${newIdExpr},
                    paragraph_index = paragraph_index - ?,
                    updated_at = ?
              WHERE work_id = ? AND chapter_id = ? AND paragraph_index >= ?`,
        values: [workId, slug, atParagraph, createdAt, workId, chapterId, atParagraph],
      },
      {
        sql: `UPDATE paragraph_illustrations
                SET chapter_id = ${newIdExpr},
                    paragraph_index = paragraph_index - ?
              WHERE chapter_id = ? AND paragraph_index >= ?`,
        values: [workId, slug, atParagraph, chapterId, atParagraph],
      },
      { sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [createdAt, workId] },
    ]);
    await recomputeWorkWordCount(workId);
    const created = await first(
      "SELECT id, slug, title, chapter_number FROM chapters WHERE work_id = ? AND slug = ?",
      [workId, slug],
    );
    const newId = Number(created?.id ?? 0);
    const movedRow = await first("SELECT COUNT(*) AS n FROM bookmarks WHERE chapter_id = ?", [newId]);
    return {
      ok: true,
      chapter: { id: chapterId, slug: parentSlug, title: parentTitle, chapterNumber },
      created: { id: newId, slug, title, chapterNumber: chapterNumber + 1 },
      movedBookmarks: Number(movedRow?.n ?? 0),
      ftsIndexed: true,
    };
  }

  async function combineChaptersImpl(workSlug, input) {
    const ids = input.ids;
    if (!Array.isArray(ids)) fail(400, "ids must be an array of chapter ids");
    if (ids.length < 2) fail(400, "Select at least 2 chapters to combine");
    if (ids.length > MAX_COMBINE_CHAPTERS) fail(400, `Combine at most ${MAX_COMBINE_CHAPTERS} chapters at a time`);
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
      fail(400, "ids must be positive integer chapter ids");
    }
    if (new Set(ids).size !== ids.length) fail(400, "ids must not list the same chapter twice");

    const work = await first("SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL", [workSlug]);
    if (!work) fail(404, "Work not found");
    const workId = Number(work.id);
    const marks = ids.map(() => "?").join(", ");
    const found = await all(
      `SELECT id, slug, title, volume_num, chapter_number, active_version_id
         FROM chapters
        WHERE work_id = ? AND archived_at IS NULL AND id IN (${marks})`,
      [workId, ...ids],
    );
    if (found.length !== ids.length) fail(404, "Chapter not found");
    const volumeNum = Number(found[0].volume_num);
    if (found.some((row) => Number(row.volume_num) !== volumeNum)) {
      fail(400, "Only chapters in the same volume can be combined");
    }
    const ordered = [...found].sort(
      (a, b) => Number(a.chapter_number) - Number(b.chapter_number) || Number(a.id) - Number(b.id),
    );
    const survivor = ordered[0];
    const survivorId = Number(survivor.id);
    const absorbed = ordered.slice(1);
    const absorbedIds = absorbed.map((row) => Number(row.id));
    const activeIds = ordered.map((row) => Number(row.active_version_id ?? 0));
    if (activeIds.some((id) => !id)) fail(409, "Chapter has no active version");
    const versionMarks = activeIds.map(() => "?").join(", ");
    const versionRows = await all(
      `SELECT id, body_text, storage_mode, r2_key FROM chapter_versions WHERE id IN (${versionMarks})`,
      activeIds,
    );
    const byId = new Map(versionRows.map((row) => [Number(row.id), row]));
    if (byId.size !== activeIds.length) fail(409, "Active version is missing");
    const parts = [];
    for (const row of ordered) {
      const version = byId.get(Number(row.active_version_id));
      if (!version) fail(409, "Active version is missing");
      if (version.storage_mode === "r2" && version.body_text == null) {
        fail(409, "Active version is stored in R2 and is not available offline");
      }
      parts.push(version.body_text ?? "");
    }
    const body = parts.join("\n\n");
    if (encoder.encode(body).length > MAX_WEB_BODY_BYTES) fail(413, "Chapter body is too large (2 MB limit)");
    const title =
      (input.title ?? "").trim().slice(0, MAX_TITLE_CHARS) || String(survivor.title);
    const createdAt = nowIso();
    const contentHash = sha256Hex(body);
    const wordCount = countWords(body);
    const absorbedMarks = absorbedIds.map(() => "?").join(", ");
    const siblings = await all(
      `SELECT id, chapter_number FROM chapters
        WHERE work_id = ? AND volume_num = ? AND id NOT IN (${absorbedMarks})
        ORDER BY chapter_number, id`,
      [workId, volumeNum, ...absorbedIds],
    );
    const renumbered = siblings.map((row, index) => ({
      id: Number(row.id),
      number: index + 1,
      was: Number(row.chapter_number),
    }));
    const survivorNumber =
      renumbered.find((row) => row.id === survivorId)?.number ?? Number(survivor.chapter_number);

    const statements = [
      {
        sql: `INSERT INTO chapter_versions
                (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
              SELECT c.id, COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = c.id), 0) + 1,
                     ?, 'inline', ?, NULL, ?, 'web:combine', ?, ?
                FROM chapters c WHERE c.id = ?`,
        values: [contentHash, body, wordCount, createdAt, randomUid(), survivorId],
      },
      {
        sql: `UPDATE chapters SET title = ?, active_version_id = (
                SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
              ), updated_at = ? WHERE id = ?`,
        values: [title, createdAt, survivorId],
      },
    ];
    for (const row of absorbed) {
      const absorbedId = Number(row.id);
      statements.push(
        tombstoneStmt("bookmarks", "chapter_id = ?", [absorbedId], createdAt),
        { sql: "DELETE FROM bookmarks WHERE chapter_id = ?", values: [absorbedId] },
        tombstoneStmt("reading_progress", "chapter_id = ?", [absorbedId], createdAt),
        { sql: "DELETE FROM reading_progress WHERE chapter_id = ?", values: [absorbedId] },
        { sql: "DELETE FROM paragraph_illustrations WHERE chapter_id = ?", values: [absorbedId] },
        tombstoneStmt("chapter_versions", "chapter_id = ?", [absorbedId], createdAt),
        { sql: "DELETE FROM chapter_versions WHERE chapter_id = ?", values: [absorbedId] },
        tombstoneStmt("chapters", "id = ?", [absorbedId], createdAt),
        { sql: "DELETE FROM chapters WHERE id = ?", values: [absorbedId] },
      );
    }
    for (const row of renumbered.filter((r) => r.was !== r.number)) {
      statements.push({
        sql: "UPDATE chapters SET chapter_number = ?, updated_at = ? WHERE id = ?",
        values: [row.number, createdAt, row.id],
      });
    }
    statements.push({ sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [createdAt, workId] });
    await batch(statements);
    await recomputeWorkWordCount(workId);
    return {
      ok: true,
      chapter: { id: survivorId, slug: String(survivor.slug), title, chapterNumber: survivorNumber },
      combined: ordered.length,
      removed: absorbedIds,
      ftsIndexed: true,
    };
  }

  async function reorderChaptersImpl(workSlug, items) {
    const work = await first("SELECT id FROM works WHERE slug = ? AND archived_at IS NULL", [workSlug]);
    if (!work) fail(404, "Work not found");
    const workId = Number(work.id);
    if (!Array.isArray(items)) fail(400, "chapters must be an array");
    if (items.length > MAX_REORDER_CHAPTERS) {
      fail(400, `Reorder at most ${MAX_REORDER_CHAPTERS} chapters at once`);
    }
    const existing = await all(
      `SELECT id, volume_num, volume_label, chapter_number FROM chapters
        WHERE work_id = ? AND archived_at IS NULL
        ORDER BY volume_num ASC, chapter_number ASC, id ASC`,
      [workId],
    );
    if (!existing.length && !items.length) return { ok: true, chapters: [] };
    if (items.length !== existing.length) {
      fail(400, "chapters must list every active chapter of the work exactly once");
    }
    const existingById = new Map(existing.map((row) => [Number(row.id), row]));
    const seen = new Set();
    const parsed = [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") fail(400, "Invalid chapter entry");
      const id = Math.trunc(Number(raw.id));
      if (!Number.isFinite(id) || id <= 0) fail(400, "Invalid chapter id");
      if (seen.has(id)) fail(400, "Each chapter may appear only once");
      if (!existingById.has(id)) {
        fail(400, "chapters must list every active chapter of the work exactly once");
      }
      seen.add(id);
      const volumeNum = Math.trunc(Number(raw.volumeNum));
      if (!Number.isFinite(volumeNum) || volumeNum < 1 || volumeNum > 1000) {
        fail(400, "volumeNum must be between 1 and 1000");
      }
      let hasLabel = false;
      let volumeLabel = null;
      if (raw.volumeLabel !== undefined) {
        const label = optionalText(raw.volumeLabel, MAX_VOLUME_LABEL_CHARS, "volumeLabel");
        hasLabel = true;
        volumeLabel = label;
      }
      parsed.push({ id, volumeNum, hasLabel, volumeLabel });
    }
    const existingLabels = new Map();
    for (const row of existing) {
      const v = Number(row.volume_num);
      if (!existingLabels.has(v)) existingLabels.set(v, row.volume_label ?? null);
      else if (!existingLabels.get(v) && row.volume_label) existingLabels.set(v, row.volume_label);
    }
    const explicitLabels = new Map();
    for (const item of parsed) {
      if (item.hasLabel && !explicitLabels.has(item.volumeNum)) {
        explicitLabels.set(item.volumeNum, item.volumeLabel);
      }
    }
    const labelFor = (volumeNum) =>
      explicitLabels.has(volumeNum) ? explicitLabels.get(volumeNum) : (existingLabels.get(volumeNum) ?? null);
    const counters = new Map();
    const next = parsed.map((item) => {
      const chapterNumber = (counters.get(item.volumeNum) ?? 0) + 1;
      counters.set(item.volumeNum, chapterNumber);
      return {
        id: item.id,
        volumeNum: item.volumeNum,
        volumeLabel: labelFor(item.volumeNum),
        chapterNumber,
      };
    });
    const now = nowIso();
    const statements = next.map((row) => ({
      sql: `UPDATE chapters SET volume_num = ?, volume_label = ?, chapter_number = ?, updated_at = ?
             WHERE id = ? AND work_id = ?`,
      values: [row.volumeNum, row.volumeLabel, row.chapterNumber, now, row.id, workId],
    }));
    statements.push({ sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [now, workId] });
    await batch(statements);
    return { ok: true, chapters: next };
  }

  // ---- bookmarks & progress ------------------------------------------------

  async function listChapterBookmarks(chapterId) {
    const rows = await all(
      `SELECT b.*, cv.version_num FROM bookmarks b
         LEFT JOIN chapter_versions cv ON cv.id = b.version_id
        WHERE b.chapter_id = ? ORDER BY b.paragraph_index ASC, b.char_offset ASC, b.id ASC`,
      [chapterId],
    );
    return rows.map(mapBookmark);
  }

  async function createBookmarkImpl(input) {
    const chapter = await first(
      "SELECT c.id, c.work_id, c.active_version_id, c.archived_at FROM chapters c WHERE c.id = ?",
      [input.chapterId],
    );
    if (!chapter) fail(404, "Chapter not found");
    if (Number(chapter.work_id) !== input.workId) fail(400, "Chapter does not belong to work");
    let versionId = input.versionId ?? (chapter.active_version_id != null ? Number(chapter.active_version_id) : 0);
    const version = await first(
      "SELECT id FROM chapter_versions WHERE id = ? AND chapter_id = ?",
      [versionId, input.chapterId],
    );
    if (!version) {
      if (input.versionId != null) fail(400, "versionId does not belong to this chapter");
      if (chapter.active_version_id == null) fail(400, "Chapter has no version");
      versionId = Number(chapter.active_version_id);
    }
    const ts = nowIso();
    const inserted = await exec(
      `INSERT INTO bookmarks
         (work_id, chapter_id, version_id, kind, paragraph_index, char_offset, scroll_ratio,
          quote_exact, quote_prefix, quote_suffix, label, note, color, created_at, updated_at, sync_uid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.workId,
        input.chapterId,
        versionId,
        input.kind,
        input.paragraphIndex,
        input.charOffset,
        input.scrollRatio,
        input.quoteExact ?? null,
        input.quotePrefix ?? null,
        input.quoteSuffix ?? null,
        input.label ?? null,
        input.note ?? null,
        input.color ?? "amber",
        ts,
        ts,
        randomUid(),
      ],
    );
    const row = await first("SELECT * FROM bookmarks WHERE id = ?", [inserted.lastInsertId]);
    if (!row) fail(500, "Bookmark creation failed");
    return mapBookmark(row);
  }

  async function updateBookmarkImpl(id, patch) {
    const existing = await first("SELECT * FROM bookmarks WHERE id = ?", [id]);
    if (!existing) fail(404, "Bookmark not found");
    const sets = [];
    const binds = [];
    const push = (col, value) => {
      sets.push(`${col} = ?`);
      binds.push(value);
    };
    if (patch.label !== undefined) push("label", patch.label);
    if (patch.note !== undefined) push("note", patch.note);
    if (patch.color !== undefined) push("color", patch.color);
    if (patch.paragraphIndex !== undefined) push("paragraph_index", patch.paragraphIndex);
    if (patch.charOffset !== undefined) push("char_offset", patch.charOffset);
    if (patch.scrollRatio !== undefined) push("scroll_ratio", patch.scrollRatio);
    if (patch.versionId !== undefined) {
      const v = await first("SELECT id FROM chapter_versions WHERE id = ? AND chapter_id = ?", [
        patch.versionId,
        Number(existing.chapter_id),
      ]);
      if (!v) fail(400, "versionId does not belong to this chapter");
      push("version_id", patch.versionId);
    }
    if (!sets.length) return mapBookmark(existing);
    push("updated_at", nowIso());
    await exec(`UPDATE bookmarks SET ${sets.join(", ")} WHERE id = ?`, [...binds, id]);
    const row = await first("SELECT * FROM bookmarks WHERE id = ?", [id]);
    if (!row) fail(404, "Bookmark not found");
    return mapBookmark(row);
  }

  async function deleteBookmarkImpl(id) {
    const now = nowIso();
    const results = await batch([
      tombstoneStmt("bookmarks", "id = ?", [id], now),
      { sql: "DELETE FROM bookmarks WHERE id = ?", values: [id] },
    ]);
    return Number(results?.[1]?.changes ?? 0) > 0;
  }

  async function upsertProgressImpl(workId, body) {
    const chapter = await first("SELECT id FROM chapters WHERE id = ? AND work_id = ?", [
      body.chapterId,
      workId,
    ]);
    if (!chapter) fail(404, "Chapter does not belong to this work");
    const ts = nowIso();
    await exec(
      `INSERT INTO reading_progress (work_id, chapter_id, paragraph_index, scroll_ratio, updated_at, sync_uid)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id) DO UPDATE SET
         chapter_id = excluded.chapter_id,
         paragraph_index = excluded.paragraph_index,
         scroll_ratio = excluded.scroll_ratio,
         updated_at = excluded.updated_at`,
      [workId, body.chapterId, body.paragraphIndex, body.scrollRatio, ts, randomUid()],
    );
    return { ok: true, updatedAt: ts };
  }

  // ---- taxonomy / tags -----------------------------------------------------

  async function getTaxonomyImpl() {
    const aliasRows = await all("SELECT ta.tag_id, ta.alias FROM tag_aliases ta ORDER BY ta.alias ASC");
    const tagRows = await all(
      `SELECT t.id, t.name, COALESCE(t.category, 'general') AS category, COUNT(w.id) AS count
         FROM tags t
         LEFT JOIN work_tags wt ON wt.tag_id = t.id
         LEFT JOIN works w ON w.id = wt.work_id AND w.archived_at IS NULL
        GROUP BY t.id ORDER BY count DESC, t.name ASC`,
    );
    const collectionRows = await all(
      `SELECT c.slug, c.title, COUNT(w.id) AS count
         FROM collections c
         LEFT JOIN collection_works cw ON cw.collection_id = c.id
         LEFT JOIN works w ON w.id = cw.work_id AND w.archived_at IS NULL
        GROUP BY c.id ORDER BY count DESC, c.title ASC`,
    );
    const aliasesByTag = new Map();
    for (const row of aliasRows) {
      const id = Number(row.tag_id);
      const list = aliasesByTag.get(id) ?? [];
      list.push(String(row.alias));
      aliasesByTag.set(id, list);
    }
    return {
      tags: tagRows.map((r) => ({
        name: String(r.name),
        category: String(r.category ?? "general"),
        count: Number(r.count ?? 0),
        aliases: aliasesByTag.get(Number(r.id)) ?? [],
      })),
      collections: collectionRows.map((r) => ({
        slug: String(r.slug),
        title: String(r.title),
        count: Number(r.count ?? 0),
      })),
    };
  }

  async function createTagImpl(input) {
    const typed = normalizeTag(input.name);
    if (!typed) fail(400, TAG_SHAPE);
    const name = (await resolveTagName(typed)) ?? typed;
    const rawCategory = typeof input.category === "string" ? input.category.trim() : "";
    const category = (rawCategory || "general").slice(0, 64);
    await exec("INSERT OR IGNORE INTO tags (name, category) VALUES (?, ?)", [name, category]);
    const row = await first("SELECT name, COALESCE(category, 'general') AS category FROM tags WHERE name = ?", [
      name,
    ]);
    return { ok: true, name: String(row?.name ?? name), category: String(row?.category ?? "general") };
  }

  async function renameTagImpl(fromRaw, toRaw) {
    const fromLookup = tagLookupName(fromRaw);
    const toLookup = normalizeTag(toRaw);
    if (!fromLookup || !toLookup) fail(400, TAG_SHAPE);
    const from = (await resolveTagName(fromLookup)) ?? fromLookup;
    const to = (await resolveTagName(toLookup)) ?? toLookup;
    if (from === to) return { ok: true, name: to, merged: false, moves: 0 };
    const source = await first("SELECT id FROM tags WHERE name = ?", [from]);
    if (!source) fail(404, "Tag not found");
    const sourceId = Number(source.id);
    const target = await first("SELECT id FROM tags WHERE name = ?", [to]);
    if (!target) {
      await exec("UPDATE tags SET name = ? WHERE id = ?", [to, sourceId]);
      return { ok: true, name: to, merged: false, moves: 0 };
    }
    const targetId = Number(target.id);
    const countRow = await first("SELECT COUNT(*) AS n FROM work_tags WHERE tag_id = ?", [sourceId]);
    const statements = [
      {
        sql: `INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_cli, from_web)
              SELECT work_id, ?, from_cli, from_web FROM work_tags WHERE tag_id = ?`,
        values: [targetId, sourceId],
      },
      {
        sql: `UPDATE work_tags SET
                from_cli = MAX(from_cli, COALESCE((SELECT f.from_cli FROM work_tags f
                              WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0)),
                from_web = MAX(from_web, COALESCE((SELECT f.from_web FROM work_tags f
                              WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0))
              WHERE tag_id = ?`,
        values: [sourceId, sourceId, targetId],
      },
      { sql: "DELETE FROM work_tags WHERE tag_id = ?", values: [sourceId] },
      { sql: "UPDATE tag_aliases SET tag_id = ? WHERE tag_id = ?", values: [targetId, sourceId] },
      ...(normalizeTag(from) === from
        ? [{ sql: "INSERT OR IGNORE INTO tag_aliases (alias, tag_id) VALUES (?, ?)", values: [from, targetId] }]
        : []),
      { sql: "DELETE FROM tags WHERE id = ?", values: [sourceId] },
    ];
    await batch(statements);
    return { ok: true, name: to, merged: true, moves: Number(countRow?.n ?? 0) };
  }

  async function mergeTagsImpl(input) {
    const toTyped = normalizeTag(input.to);
    if (!toTyped) fail(400, `tag name must be 1-${MAX_TAG_CHARS} characters`);
    const to = (await resolveTagName(toTyped)) ?? toTyped;
    if (!Array.isArray(input.from)) fail(400, "tags must be an array of strings");
    if (input.from.length < 2 || input.from.length > MAX_TAG_MERGE_SOURCES) {
      fail(400, `merging needs 2-${MAX_TAG_MERGE_SOURCES} tags`);
    }
    const sources = [];
    for (const raw of input.from) {
      if (typeof raw !== "string") fail(400, "tags must be an array of strings");
      const name = tagLookupName(raw);
      if (!name) fail(400, `tag must be 1-${MAX_TAG_CHARS} characters: ${String(raw).slice(0, 40)}`);
      if (name === to || sources.includes(name)) continue;
      sources.push(name);
    }
    const resolvedSources = (await resolveTagNames(sources)).filter((name) => name !== to);
    sources.length = 0;
    sources.push(...resolvedSources);
    if (!sources.length) fail(400, "Select at least one other tag to merge");
    const placeholders = sources.map(() => "?").join(", ");
    const found = await all(`SELECT id, name FROM tags WHERE name IN (${placeholders})`, sources);
    const ids = new Map(found.map((row) => [String(row.name), Number(row.id)]));
    for (const name of sources) if (!ids.has(name)) fail(404, `Tag not found: ${name}`);
    const sourceIds = sources.map((name) => Number(ids.get(name)));
    const countRow = await first(
      `SELECT COUNT(*) AS n FROM work_tags WHERE tag_id IN (${sources.map(() => "?").join(", ")})`,
      sourceIds,
    );
    const statements = [
      { sql: "INSERT OR IGNORE INTO tags (name, category) VALUES (?, 'general')", values: [to] },
    ];
    for (const name of sources) {
      const sourceId = sourceIds[sources.indexOf(name)];
      statements.push(
        {
          sql: `INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_cli, from_web)
                SELECT work_id, (SELECT id FROM tags WHERE name = ?), from_cli, from_web
                  FROM work_tags WHERE tag_id = ?`,
          values: [to, sourceId],
        },
        {
          sql: `UPDATE work_tags SET
                  from_cli = MAX(from_cli, COALESCE((SELECT f.from_cli FROM work_tags f
                                WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0)),
                  from_web = MAX(from_web, COALESCE((SELECT f.from_web FROM work_tags f
                                WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0))
                WHERE tag_id = (SELECT id FROM tags WHERE name = ?)`,
          values: [sourceId, sourceId, to],
        },
        { sql: "DELETE FROM work_tags WHERE tag_id = ?", values: [sourceId] },
        {
          sql: "UPDATE tag_aliases SET tag_id = (SELECT id FROM tags WHERE name = ?) WHERE tag_id = ?",
          values: [to, sourceId],
        },
        ...(normalizeTag(name) === name
          ? [
              {
                sql: `INSERT OR IGNORE INTO tag_aliases (alias, tag_id)
                      SELECT ?, id FROM tags WHERE name = ?`,
                values: [name, to],
              },
            ]
          : []),
        { sql: "DELETE FROM tags WHERE id = ?", values: [sourceId] },
      );
    }
    await batch(statements);
    return { ok: true, name: to, sources: sources.length, moves: Number(countRow?.n ?? 0) };
  }

  async function deleteTagImpl(nameRaw, { force = false } = {}) {
    const lookup = tagLookupName(nameRaw);
    if (!lookup) fail(400, TAG_SHAPE);
    const name = (await resolveTagName(lookup)) ?? lookup;
    const tag = await first("SELECT id FROM tags WHERE name = ?", [name]);
    if (!tag) fail(404, "Tag not found");
    const tagId = Number(tag.id);
    const usageRow = await first("SELECT COUNT(*) AS n FROM work_tags WHERE tag_id = ?", [tagId]);
    const usage = Number(usageRow?.n ?? 0);
    if (usage > 0 && !force) {
      throw new ApiError(409, "tag_in_use", `Tag is used by ${usage} work(s); pass force=1 to remove it everywhere`);
    }
    await batch([
      { sql: "DELETE FROM work_tags WHERE tag_id = ?", values: [tagId] },
      { sql: "DELETE FROM tags WHERE id = ?", values: [tagId] },
    ]);
    return { ok: true, name, usage };
  }

  async function createTagAliasImpl(input) {
    const alias = normalizeTag(input.alias);
    if (!alias) fail(400, TAG_SHAPE);
    const targetLookup = tagLookupName(input.tag);
    if (!targetLookup) fail(400, TAG_SHAPE);
    const targetName = (await resolveTagName(targetLookup)) ?? targetLookup;
    const target = await first("SELECT id FROM tags WHERE name = ?", [targetName]);
    if (!target) fail(404, `Tag not found: ${targetName}`);
    if (alias === targetName) fail(400, `"${alias}" is already that tag's name`);
    const asTag = await first("SELECT id FROM tags WHERE name = ?", [alias]);
    if (asTag) fail(409, `"${alias}" is already a tag; merge or delete it first`);
    await exec(
      `INSERT INTO tag_aliases (alias, tag_id) VALUES (?, ?)
       ON CONFLICT(alias) DO UPDATE SET tag_id = excluded.tag_id`,
      [alias, Number(target.id)],
    );
    return { ok: true, alias, tag: targetName };
  }

  async function deleteTagAliasImpl(aliasRaw) {
    const alias = tagLookupName(aliasRaw);
    if (!alias) fail(400, TAG_SHAPE);
    const res = await exec("DELETE FROM tag_aliases WHERE alias = ?", [alias]);
    if (res.changes === 0) fail(404, "Alias not found");
    return { ok: true, alias };
  }

  async function deleteWorksByTagImpl(nameRaw) {
    const lookup = tagLookupName(nameRaw);
    if (!lookup) fail(400, TAG_SHAPE);
    const name = (await resolveTagName(lookup)) ?? lookup;
    const tag = await first("SELECT id FROM tags WHERE name = ?", [name]);
    if (!tag) fail(404, "Tag not found");
    const works = await all(
      `SELECT w.id, w.slug FROM works w JOIN work_tags wt ON wt.work_id = w.id
        WHERE wt.tag_id = ? ORDER BY w.id`,
      [Number(tag.id)],
    );
    if (!works.length) return { ok: true, name, deleted: 0, slugs: [] };
    const now = nowIso();
    const statements = [];
    for (const row of works) {
      statements.push(...deleteWorkCascadeStatements(Number(row.id), String(row.slug), now));
    }
    await batch(statements);
    return {
      ok: true,
      name,
      deleted: works.length,
      slugs: works.map((row) => String(row.slug)),
    };
  }

  // ---- import / search / short chapters -----------------------------------

  async function importWorkImpl(input) {
    const chapters = Array.isArray(input.chapters) ? input.chapters : [];
    if (!chapters.length) fail(400, "chapters must be a non-empty array");
    if (chapters.length > MAX_IMPORT_CHAPTERS) fail(413, IMPORT_TOO_LARGE);
    let totalBytes = 0;
    const prepared = [];
    for (const chapter of chapters) {
      const body = typeof chapter?.body === "string" ? chapter.body : "";
      if (!body.trim()) continue;
      totalBytes += encoder.encode(body).length;
      if (totalBytes > MAX_IMPORT_BYTES) fail(413, IMPORT_TOO_LARGE);
      if (chapter.title !== undefined && String(chapter.title).length > MAX_TITLE_CHARS) {
        fail(400, `chapter title must be ${MAX_TITLE_CHARS} characters or fewer`);
      }
      const chapterUrl = typeof chapter.sourceUrl === "string" ? chapter.sourceUrl.trim() : "";
      if (chapterUrl.length > MAX_SOURCE_URL_CHARS) {
        fail(400, `chapter sourceUrl must be ${MAX_SOURCE_URL_CHARS} characters or fewer`);
      }
      prepared.push({ title: chapter.title, body, sourceUrl: chapterUrl || null });
    }
    if (!prepared.length) fail(400, "No chapter text to import");

    const mode = input.mode === "append" ? "append" : "new";
    const workData = input.work ?? {};
    let workId = 0;
    let workSlug = "";
    if (mode === "append") {
      const target = String(input.targetSlug ?? "");
      if (!target) fail(400, "targetSlug is required when mode is append");
      const existing = await first("SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL", [
        target,
      ]);
      if (!existing) fail(404, "Work not found");
      workId = Number(existing.id);
      workSlug = String(existing.slug);
      const patch = {};
      for (const key of ["title", "author", "kind", "status", "summary", "lang", "tags", "sourceUrl"]) {
        if (workData[key] !== undefined) patch[key] = workData[key];
      }
      if (Object.keys(patch).length) await updateWorkImpl(workSlug, patch);
    } else {
      const created = await createWorkImpl({
        title: workData.title ?? "",
        author: workData.author,
        kind: workData.kind,
        status: workData.status,
        summary: workData.summary,
        lang: workData.lang,
        tags: workData.tags,
        sourceUrl: workData.sourceUrl,
      });
      workId = created.work.id;
      workSlug = created.work.slug;
    }

    const existingWork = await first("SELECT slug FROM works WHERE id = ?", [workId]);
    const realSlug = String(existingWork?.slug ?? workSlug);
    const lastVolume = await first(
      `SELECT volume_num FROM chapters WHERE work_id = ? AND archived_at IS NULL
        ORDER BY volume_num DESC, chapter_number DESC, id DESC LIMIT 1`,
      [workId],
    );
    const volumeNum = Number(lastVolume?.volume_num ?? 1);
    const lastNumber = await first(
      "SELECT COALESCE(MAX(chapter_number), 0) AS n FROM chapters WHERE work_id = ? AND volume_num = ?",
      [workId, volumeNum],
    );
    let chapterNumber = Number(lastNumber?.n ?? 0);
    const slugRows = await all("SELECT slug FROM chapters WHERE work_id = ?", [workId]);
    const takenSlugs = new Set(slugRows.map((row) => String(row.slug)));
    const now = nowIso();
    const statements = [];
    const slugs = [];
    for (const chapter of prepared) {
      chapterNumber += 1;
      const title = (String(chapter.title ?? "").trim() || `Chapter ${chapterNumber}`).slice(
        0,
        MAX_TITLE_CHARS,
      );
      const base = slugify(`${String(chapterNumber).padStart(3, "0")}-${title}`, {
        fallback: `chapter-${chapterNumber}`,
      });
      const chapterSlug = uniqueSlug(base, takenSlugs);
      takenSlugs.add(chapterSlug);
      slugs.push(chapterSlug);
      const contentHash = sha256Hex(chapter.body);
      statements.push(
        {
          sql: `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at, source_url, sync_uid)
                VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
          values: [
            workId,
            volumeNum,
            chapterNumber,
            chapterSlug,
            title,
            now,
            chapter.sourceUrl,
            randomUid(),
          ],
        },
        {
          sql: `INSERT INTO chapter_versions
                  (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
                SELECT id, 1, ?, 'inline', ?, NULL, ?, 'web:import', ?, ?
                  FROM chapters WHERE work_id = ? AND slug = ?`,
          values: [
            contentHash,
            chapter.body,
            countWords(chapter.body),
            now,
            randomUid(),
            workId,
            chapterSlug,
          ],
        },
        {
          sql: `UPDATE chapters SET active_version_id = (
                  SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
                ) WHERE work_id = ? AND slug = ?`,
          values: [workId, chapterSlug],
        },
      );
    }
    statements.push({ sql: "UPDATE works SET updated_at = ? WHERE id = ?", values: [now, workId] });

    try {
      await batch(statements);
    } catch (err) {
      if (mode === "new") {
        await batch(deleteWorkCascadeStatements(workId, realSlug, nowIso())).catch(() => {});
      }
      fail(500, "Import failed");
    }
    await recomputeWorkWordCount(workId);
    const work = await first("SELECT id, slug, title FROM works WHERE id = ?", [workId]);
    return {
      ok: true,
      work: { id: workId, slug: String(work?.slug ?? realSlug), title: String(work?.title ?? "") },
      chapters: prepared.length,
      ftsIndexed: true,
      cover: false,
    };
  }

  async function searchChaptersImpl(q, cursor, limit) {
    const needle = q.trim();
    if (!needle) return { items: [], nextCursor: null, total: 0 };
    const terms = needle
      .replace(/["']/g, " ")
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 8);
    // Quote-only queries strip to no terms; match the literal text instead of
    // dropping the predicate and returning every chapter.
    const matchTerms = terms.length ? terms : [needle];
    const where = [
      "w.archived_at IS NULL",
      "c.archived_at IS NULL",
      "c.active_version_id IS NOT NULL",
    ];
    const binds = [];
    for (const term of matchTerms) {
      where.push(
        "(instr(lower(COALESCE(cv.body_text, '')), lower(?)) > 0 OR instr(lower(c.title), lower(?)) > 0 OR instr(lower(w.title), lower(?)) > 0)",
      );
      binds.push(term, term, term);
    }
    if (cursor) {
      where.push("(0 > ? OR (0 = ? AND c.slug > ?))");
      binds.push(cursor.rank, cursor.rank, cursor.chapterSlug);
    }
    const sql = `
      SELECT w.slug AS work_slug, w.title AS work_title,
             c.slug AS chapter_slug, c.title AS chapter_title,
             c.id AS chapter_id, c.active_version_id AS version_id,
             cv.body_text
        FROM chapters c
        JOIN works w ON w.id = c.work_id
        JOIN chapter_versions cv ON cv.id = c.active_version_id
       WHERE ${where.join(" AND ")}
       ORDER BY c.slug ASC, c.id ASC LIMIT ?`;
    const rows = await all(sql, [...binds, limit + 1]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = page.map((r) => ({
      workSlug: String(r.work_slug),
      workTitle: String(r.work_title),
      chapterSlug: String(r.chapter_slug),
      chapterTitle: String(r.chapter_title),
      chapterId: Number(r.chapter_id),
      versionId: Number(r.version_id),
      snippet: buildSnippet(String(r.body_text ?? ""), q),
      rank: 0,
    }));
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        hasMore && last
          ? encodeCursor({ rank: 0, chapterSlug: String(last.chapter_slug) })
          : null,
      total: null,
    };
  }

  async function listShortChaptersImpl(minChars, limit, offset) {
    const from = `FROM chapters c
         JOIN works w ON w.id = c.work_id
         JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE w.archived_at IS NULL AND c.archived_at IS NULL
          AND cv.storage_mode = 'inline'
          AND LENGTH(TRIM(COALESCE(cv.body_text, ''))) < ?`;
    const totals = await first(`SELECT COUNT(*) AS chapters, COUNT(DISTINCT w.id) AS works ${from}`, [minChars]);
    const rows = await all(
      `SELECT w.slug AS work_slug, w.title AS work_title,
              c.id, c.slug, c.title, c.chapter_number, c.volume_num,
              LENGTH(TRIM(cv.body_text)) AS chars,
              SUBSTR(TRIM(cv.body_text), 1, 160) AS preview
         ${from}
        ORDER BY w.id ASC, c.volume_num ASC, c.chapter_number ASC, c.id ASC
        LIMIT ? OFFSET ?`,
      [minChars, limit, offset],
    );
    const byWork = new Map();
    for (const row of rows) {
      const slug = String(row.work_slug);
      let work = byWork.get(slug);
      if (!work) {
        work = { slug, title: String(row.work_title), chapters: [] };
        byWork.set(slug, work);
      }
      work.chapters.push({
        id: Number(row.id),
        slug: String(row.slug),
        title: String(row.title),
        chapterNumber: Number(row.chapter_number),
        volumeNum: Number(row.volume_num),
        chars: Number(row.chars ?? 0),
        preview: String(row.preview ?? ""),
      });
    }
    return {
      ok: true,
      minChars,
      limit,
      offset,
      totalWorks: Number(totals?.works ?? 0),
      totalChapters: Number(totals?.chapters ?? 0),
      works: [...byWork.values()],
    };
  }

  // ---- dispatch ------------------------------------------------------------

  function workspaceUnsupported(method, segs) {
    if (segs[1] === "ai") return true;
    if (segs[1] === "import" && (segs[2] === "url" || segs[2] === "toc")) return true;
    if (segs[1] === "works" && segs[2]) {
      if (segs[3] === "cover" && method === "POST") return true;
      if (segs[3] === "follow" && method === "POST") return true;
      if (segs[3] === "ai") return true;
      if (segs[3] === "chapters" && segs[5] === "illustrations") return true;
    }
    return false;
  }

  async function dispatch(method, path, body) {
    const url = new URL(path, "https://local.invalid");
    let segs;
    try {
      segs = url.pathname
        .split("/")
        .filter(Boolean)
        .map((seg) => decodeURIComponent(seg));
    } catch {
      throw new ApiError(400, "bad_path", "Malformed path");
    }
    if (segs[0] !== "api") throw new ApiError(404, "not_found", "Unknown API route");
    const q = (name) => {
      const value = url.searchParams.get(name);
      return value === null ? undefined : value;
    };
    const hasQuery = (name) => url.searchParams.has(name);
    const unsupported = () =>
      new ApiError(501, "unsupported_in_app", "This feature needs a connected server");
    if (workspaceUnsupported(method, segs)) throw unsupported();

    // /api/health
    if (method === "GET" && segs.length === 2 && segs[1] === "health") {
      return { status: 200, body: { ok: true, app: "Serialstead", r2: false, time: nowIso() } };
    }

    // /api/taxonomy
    if (method === "GET" && segs.length === 2 && segs[1] === "taxonomy") {
      return { status: 200, body: await getTaxonomyImpl() };
    }

    // /api/chapters/short
    if (method === "GET" && segs.length === 3 && segs[1] === "chapters" && segs[2] === "short") {
      return {
        status: 200,
        body: await listShortChaptersImpl(
          clampInt(q("min"), 1, 100000, 1000),
          clampInt(q("limit"), 1, 100, 50),
          clampInt(q("offset"), 0, 10_000_000, 0),
        ),
      };
    }

    // /api/search
    if (method === "GET" && segs.length === 2 && segs[1] === "search") {
      const query = (q("q") ?? "").trim();
      if (!query) return { status: 200, body: { items: [], nextCursor: null, total: 0 } };
      if (query.length > 200) {
        throw new ApiError(400, "query_too_long", "Query must be 200 characters or fewer");
      }
      const cursor = decodeCursor(
        q("cursor"),
        (v) => typeof v?.rank === "number" && typeof v?.chapterSlug === "string",
      );
      if (q("cursor") && !cursor) throw new ApiError(400, "bad_cursor", "Malformed cursor");
      const limit = clampInt(q("limit"), 1, 50, 20);
      const result = await searchChaptersImpl(query, cursor, limit);
      return { status: 200, body: { ...result, query } };
    }

    // /api/works
    if (segs[1] === "works") {
      if (segs.length === 2) {
        if (method === "GET") {
          const rawCursor = q("cursor");
          const cursor = decodeCursor(
            rawCursor,
            (v) =>
              typeof v?.id === "number" &&
              Number.isSafeInteger(v.id) &&
              v.id >= 0 &&
              (v.p === undefined || typeof v.p === "string"),
          );
          if (rawCursor && !cursor) throw new ApiError(400, "bad_cursor", "Malformed cursor");
          const sortRaw = q("sort");
          const sort =
            sortRaw === "random"
              ? "random"
              : sortRaw === "progress"
                ? "progress"
                : sortRaw === "updated"
                  ? "updated"
                  : "id";
          return {
            status: 200,
            body: await listWorksImpl({
              kind: q("kind"),
              status: q("status"),
              tag: q("tag"),
              collection: q("collection"),
              favorite: ["1", "true", "yes"].includes((q("favorite") ?? "").toLowerCase()),
              q: q("q")?.trim() || undefined,
              sort,
              cursor,
              limit: clampInt(q("limit"), 1, 100, 24),
              offset: clampInt(q("offset"), 0, 10_000_000, 0),
            }),
          };
        }
        if (method === "POST") {
          const b = requireBody(body);
          const chapter =
            b.chapter && typeof b.chapter === "object" ? b.chapter : null;
          const input = {
            title: typeof b.title === "string" ? b.title : "",
            author: typeof b.author === "string" ? b.author : b.author === null ? null : undefined,
            kind: typeof b.kind === "string" ? b.kind : undefined,
            status: typeof b.status === "string" ? b.status : undefined,
            summary: typeof b.summary === "string" ? b.summary : b.summary === null ? null : undefined,
            lang: b.lang === undefined ? undefined : b.lang,
            tags: "tags" in b ? (Array.isArray(b.tags) ? b.tags.map((tag) => String(tag)) : b.tags) : undefined,
            chapter:
              chapter && typeof chapter.body === "string"
                ? { title: typeof chapter.title === "string" ? chapter.title : undefined, body: chapter.body }
                : undefined,
          };
          return { status: 201, body: await withCode("work_failed", () => createWorkImpl(input)) };
        }
      }

      const slug = segs[2];
      if (segs.length === 3) {
        if (method === "GET") {
          const detail = await getWorkDetailImpl(slug);
          if (!detail) throw new ApiError(404, "not_found", "Work not found");
          return { status: 200, body: detail };
        }
        if (method === "PATCH") {
          const b = requireBody(body);
          const patch = {};
          const stringOrNull = (v) => (v === null ? null : String(v ?? ""));
          if ("slug" in b) patch.slug = stringOrNull(b.slug);
          if ("title" in b) patch.title = stringOrNull(b.title);
          if ("author" in b) patch.author = stringOrNull(b.author);
          if ("kind" in b) patch.kind = stringOrNull(b.kind);
          if ("status" in b) patch.status = stringOrNull(b.status);
          if ("summary" in b) patch.summary = stringOrNull(b.summary);
          if ("lang" in b) patch.lang = b.lang;
          if ("sourceUrl" in b) patch.sourceUrl = stringOrNull(b.sourceUrl);
          if ("tags" in b) {
            patch.tags = Array.isArray(b.tags) ? b.tags.map((tag) => String(tag)) : b.tags;
          }
          return {
            status: 200,
            body: await withCode("work_update_failed", () => updateWorkImpl(slug, patch)),
          };
        }
        if (method === "DELETE") {
          return {
            status: 200,
            body: await withCode("work_delete_failed", () => deleteWorkImpl(slug)),
          };
        }
      }

      if (segs.length === 4 && segs[3] === "favorite" && method === "PUT") {
        const b = requireBody(body);
        if (typeof b.favorite !== "boolean") {
          throw new ApiError(400, "bad_favorite", "favorite must be a boolean");
        }
        const work = await first("SELECT id FROM works WHERE slug = ? AND archived_at IS NULL", [slug]);
        if (!work) {
          throw new ApiError(404, "favorite_failed", "Work not found");
        }
        await exec("UPDATE works SET favorite = ? WHERE id = ?", [b.favorite ? 1 : 0, Number(work.id)]);
        return { status: 200, body: { ok: true, slug, favorite: b.favorite } };
      }

      if (segs.length === 4 && segs[3] === "tags" && method === "PUT") {
        const b = requireBody(body);
        if (!Array.isArray(b.tags)) {
          throw new ApiError(400, "bad_body", "tags must be an array of strings");
        }
        return {
          status: 200,
          body: await withCode("tags_failed", () =>
            setWorkTagsImpl(slug, b.tags.map((tag) => String(tag))),
          ),
        };
      }

      if (segs.length === 4 && segs[3] === "bookmarks" && method === "GET") {
        const work = await first("SELECT id FROM works WHERE slug = ? AND archived_at IS NULL", [slug]);
        if (!work) throw new ApiError(404, "not_found", "Work not found");
        const rows = await all(
          `SELECT b.*, c.slug AS chapter_slug, c.title AS chapter_title, c.volume_num, c.chapter_number,
                  cv.version_num
             FROM bookmarks b
             JOIN chapters c ON c.id = b.chapter_id
             LEFT JOIN chapter_versions cv ON cv.id = b.version_id
            WHERE b.work_id = ? AND c.archived_at IS NULL
            ORDER BY c.volume_num ASC, c.chapter_number ASC, b.paragraph_index ASC, b.char_offset ASC, b.id ASC`,
          [Number(work.id)],
        );
        return {
          status: 200,
          body: {
            items: rows.map((r) => ({
              ...mapBookmark(r),
              chapterSlug: String(r.chapter_slug),
              chapterTitle: String(r.chapter_title),
              volumeNum: Number(r.volume_num),
              chapterNumber: Number(r.chapter_number),
              versionNum: Number(r.version_num ?? 0),
            })),
          },
        };
      }

      if (segs[3] === "chapters" && segs.length >= 4) {
        if (segs.length === 4) {
          if (method === "POST") {
            const b = requireBody(body);
            if (typeof b.body !== "string") throw new ApiError(400, "bad_body", "body is required");
            const input = {
              title: typeof b.title === "string" ? b.title : undefined,
              body: b.body,
              volumeNum: "volumeNum" in b ? Number(b.volumeNum) : undefined,
              volumeLabel:
                "volumeLabel" in b && b.volumeLabel !== null
                  ? String(b.volumeLabel ?? "")
                  : b.volumeLabel === null
                    ? null
                    : undefined,
            };
            return {
              status: 201,
              body: await withCode("chapter_failed", () => addChapterImpl(slug, input)),
            };
          }
        }
        if (segs.length === 5 && segs[4] === "combine" && method === "POST") {
          if (!body || typeof body !== "object" || !Array.isArray(body.ids)) {
            throw new ApiError(400, "bad_body", "ids must be an array of chapter ids");
          }
          const ids = body.ids.map((id) => Number(id));
          const title = typeof body.title === "string" ? body.title : undefined;
          return {
            status: 200,
            body: await withCode("chapter_combine_failed", () =>
              combineChaptersImpl(slug, { ids, title }),
            ),
          };
        }
        if (segs.length === 5 && segs[4] === "reorder" && method === "POST") {
          if (!body || typeof body !== "object" || !Array.isArray(body.chapters)) {
            throw new ApiError(400, "bad_body", "chapters must be an array of chapter ids with volumes");
          }
          const items = body.chapters.map((raw) => {
            const obj = raw && typeof raw === "object" ? raw : {};
            const item = { id: Number(obj.id), volumeNum: Number(obj.volumeNum) };
            if ("volumeLabel" in obj) item.volumeLabel = obj.volumeLabel === null ? null : String(obj.volumeLabel ?? "");
            return item;
          });
          return {
            status: 200,
            body: await withCode("chapter_reorder_failed", () => reorderChaptersImpl(slug, items)),
          };
        }
        if (segs.length === 5 && segs[4] === "delete" && method === "POST") {
          if (!body || typeof body !== "object" || !Array.isArray(body.ids)) {
            throw new ApiError(400, "bad_body", "ids must be an array of chapter ids");
          }
          const ids = body.ids.map((id) => Number(id));
          const unique = [...new Set(ids)];
          if (!unique.length) {
            throw new ApiError(400, "chapter_delete_failed", "No chapters selected");
          }
          if (unique.some((id) => !Number.isInteger(id) || id <= 0)) {
            throw new ApiError(400, "chapter_delete_failed", "Invalid chapter id");
          }
          if (unique.length > MAX_BULK_DELETE) {
            throw new ApiError(400, "chapter_delete_failed", `Delete at most ${MAX_BULK_DELETE} chapters at once`);
          }
          const placeholders = unique.map(() => "?").join(",");
          const found = await all(
            `SELECT c.id FROM chapters c JOIN works w ON w.id = c.work_id
              WHERE w.slug = ? AND c.id IN (${placeholders})`,
            [slug, ...unique],
          );
          if (found.length !== unique.length) {
            throw new ApiError(404, "chapter_delete_failed", "Chapter not found in this work");
          }
          try {
            for (const id of unique) await deleteChapterImpl(id);
          } catch (err) {
            if (err instanceof DomainError) {
              throw new ApiError(err.status, "chapter_delete_failed", err.message);
            }
            throw err;
          }
          return { status: 200, body: { ok: true, deleted: unique.length } };
        }

        const chapterSeg = segs[4];
        if (segs.length === 5) {
          if (method === "GET") {
            try {
              const payload = await getChapterPayloadImpl(slug, chapterSeg);
              if (!payload) throw new ApiError(404, "not_found", "Chapter not found");
              return { status: 200, body: payload };
            } catch (err) {
              if (err instanceof ApiError) throw err;
              throw new ApiError(500, "chapter_read_failed", err?.message || "Chapter read failed");
            }
          }
          if (method === "PATCH") {
            const id = await resolveChapterId(slug, chapterSeg);
            const b = requireBody(body);
            const patch = {};
            if ("title" in b) patch.title = String(b.title ?? "");
            if ("volumeNum" in b) patch.volumeNum = Number(b.volumeNum);
            if ("chapterNumber" in b) patch.chapterNumber = Number(b.chapterNumber);
            if ("volumeLabel" in b) patch.volumeLabel = b.volumeLabel === null ? null : String(b.volumeLabel ?? "");
            return {
              status: 200,
              body: await withCode("chapter_update_failed", () => updateChapterImpl(id, patch)),
            };
          }
          if (method === "DELETE") {
            const id = await resolveChapterId(slug, chapterSeg);
            return {
              status: 200,
              body: await withCode("chapter_delete_failed", () => deleteChapterImpl(id)),
            };
          }
        }

        if (segs.length === 6 && segs[5] === "bookmarks" && method === "GET") {
          const id = await resolveChapterId(slug, chapterSeg);
          return { status: 200, body: { items: await listChapterBookmarks(id) } };
        }
        if (segs.length === 6 && segs[5] === "versions") {
          const id = await resolveChapterId(slug, chapterSeg);
          if (method === "GET") {
            const chapter = await first(
              `SELECT c.id, c.slug, c.title, c.active_version_id, w.slug AS work_slug
                 FROM chapters c JOIN works w ON w.id = c.work_id WHERE c.id = ?`,
              [id],
            );
            if (!chapter) throw new ApiError(404, "not_found", "Chapter not found");
            const versions = await all(
              `SELECT id, version_num, content_hash, storage_mode, word_count, source_filename, created_at
                 FROM chapter_versions WHERE chapter_id = ? ORDER BY version_num DESC`,
              [id],
            );
            return {
              status: 200,
              body: {
                chapter: {
                  id: Number(chapter.id),
                  slug: String(chapter.slug),
                  title: String(chapter.title),
                  workSlug: String(chapter.work_slug),
                  activeVersionId:
                    chapter.active_version_id == null ? null : Number(chapter.active_version_id),
                },
                versions: versions.map((r) => ({
                  id: Number(r.id),
                  versionNum: Number(r.version_num),
                  contentHash: String(r.content_hash),
                  storageMode: String(r.storage_mode),
                  wordCount: Number(r.word_count ?? 0),
                  sourceFilename: String(r.source_filename),
                  createdAt: String(r.created_at),
                  isActive:
                    chapter.active_version_id != null &&
                    Number(chapter.active_version_id) === Number(r.id),
                })),
              },
            };
          }
          if (method === "POST") {
            const b = requireBody(body);
            if (typeof b.body !== "string") throw new ApiError(400, "bad_body", "body is required");
            const baseVersionId = idFromBody(b.baseVersionId);
            if (!baseVersionId) throw new ApiError(400, "bad_body", "baseVersionId is required");
            return {
              status: 200,
              body: await withCode("version_failed", () =>
                createChapterVersionImpl(id, { body: b.body, baseVersionId }),
              ),
            };
          }
        }
        if (segs.length === 7 && segs[5] === "versions" && method === "GET") {
          const id = await resolveChapterId(slug, chapterSeg);
          const versionNum = parseId(segs[6]);
          if (!versionNum) throw new ApiError(400, "bad_id", "Invalid version");
          const row = await first(
            `SELECT cv.id, cv.version_num, cv.content_hash, cv.storage_mode, cv.body_text, cv.r2_key,
                    cv.word_count, cv.source_filename, cv.created_at,
                    c.slug, c.title, c.active_version_id, w.slug AS work_slug
               FROM chapter_versions cv
               JOIN chapters c ON c.id = cv.chapter_id
               JOIN works w ON w.id = c.work_id
              WHERE cv.chapter_id = ? AND cv.version_num = ?`,
            [id, versionNum],
          );
          if (!row) throw new ApiError(404, "not_found", "Version not found");
          if (row.storage_mode === "r2" && row.body_text == null) {
            throw new ApiError(500, "internal_error", "Version is stored in R2 and is not available offline");
          }
          return {
            status: 200,
            body: {
              chapter: {
                id,
                slug: String(row.slug),
                title: String(row.title),
                workSlug: String(row.work_slug),
                activeVersionId: row.active_version_id == null ? null : Number(row.active_version_id),
              },
              version: {
                id: Number(row.id),
                versionNum: Number(row.version_num),
                contentHash: String(row.content_hash),
                storageMode: String(row.storage_mode),
                wordCount: Number(row.word_count ?? 0),
                sourceFilename: String(row.source_filename),
                createdAt: String(row.created_at),
                isActive: row.active_version_id != null && Number(row.active_version_id) === Number(row.id),
              },
              body: row.body_text ?? "",
            },
          };
        }
        if (segs.length === 6 && segs[5] === "rollback" && method === "POST") {
          const id = await resolveChapterId(slug, chapterSeg);
          const b = requireBody(body);
          const versionNum = parseId(String(b.versionNum ?? b.version ?? ""));
          if (!versionNum) throw new ApiError(400, "bad_body", "versionNum is required");
          return {
            status: 200,
            body: await withCode("rollback_failed", () => rollbackChapterImpl(id, versionNum)),
          };
        }
        if (segs.length === 6 && segs[5] === "split" && method === "POST") {
          const id = await resolveChapterId(slug, chapterSeg);
          const b = requireBody(body);
          const baseVersionId = idFromBody(b?.baseVersionId);
          if (!baseVersionId) throw new ApiError(400, "bad_body", "baseVersionId is required");
          const atOffset = Number(b?.atOffset);
          const atParagraph = Number(b?.atParagraph);
          if (!Number.isFinite(atOffset) || !Number.isFinite(atParagraph)) {
            throw new ApiError(400, "bad_body", "atOffset and atParagraph are required");
          }
          const title = typeof b?.title === "string" ? b.title : undefined;
          return {
            status: 200,
            body: await withCode("split_failed", () =>
              splitChapterImpl(id, { atOffset, atParagraph, title, baseVersionId }),
            ),
          };
        }
      }
    }

    // /api/progress/:workId
    if (method === "PUT" && segs.length === 3 && segs[1] === "progress") {
      const workId = parseId(segs[2]);
      if (!workId) throw new ApiError(400, "bad_id", "Invalid work id");
      const b = requireBody(body);
      const chapterId = idFromBody(b.chapterId);
      if (!chapterId) throw new ApiError(400, "bad_body", "chapterId is required");
      return {
        status: 200,
        body: await withCode("progress_failed", () =>
          upsertProgressImpl(workId, {
            chapterId,
            paragraphIndex: clampInt(b.paragraphIndex, 0, 1_000_000, 0),
            scrollRatio: clampRatio(b.scrollRatio, 0),
          }),
        ),
      };
    }

    // /api/bookmarks
    if (segs[1] === "bookmarks") {
      if (segs.length === 2) {
        if (method === "GET") {
          const rawCursor = q("cursor");
          const cursor = decodeCursor(
            rawCursor,
            (v) => typeof v?.createdAt === "string" && typeof v?.id === "number",
          );
          if (rawCursor && !cursor) throw new ApiError(400, "bad_cursor", "Malformed cursor");
          const queryText = (q("q") ?? "").trim().slice(0, 200);
          const kind = q("kind") || undefined;
          const label = q("label") || undefined;
          const limit = clampInt(q("limit"), 1, 100, 50);
          const where = ["w.archived_at IS NULL", "c.archived_at IS NULL"];
          const binds = [];
          if (kind) {
            where.push("b.kind = ?");
            binds.push(kind);
          }
          if (label) {
            where.push("COALESCE(b.label, '') = ?");
            binds.push(label);
          }
          if (queryText) {
            where.push(
              "(instr(lower(COALESCE(b.label, '')), lower(?)) > 0 OR instr(lower(COALESCE(b.note, '')), lower(?)) > 0 OR instr(lower(COALESCE(b.quote_exact, '')), lower(?)) > 0)",
            );
            binds.push(queryText, queryText, queryText);
          }
          if (cursor) {
            where.push("(b.created_at < ? OR (b.created_at = ? AND b.id < ?))");
            binds.push(cursor.createdAt, cursor.createdAt, cursor.id);
          }
          const rows = await all(
            `SELECT b.*, w.slug AS work_slug, w.title AS work_title,
                    c.slug AS chapter_slug, c.title AS chapter_title
               FROM bookmarks b
               JOIN works w ON w.id = b.work_id
               JOIN chapters c ON c.id = b.chapter_id
              WHERE ${where.join(" AND ")}
              ORDER BY b.created_at DESC, b.id DESC LIMIT ?`,
            [...binds, limit + 1],
          );
          const hasMore = rows.length > limit;
          const page = hasMore ? rows.slice(0, limit) : rows;
          const items = page.map((r) => ({
            ...mapBookmark(r),
            workSlug: String(r.work_slug),
            workTitle: String(r.work_title),
            chapterSlug: String(r.chapter_slug),
            chapterTitle: String(r.chapter_title),
          }));
          const last = page[page.length - 1];
          return {
            status: 200,
            body: {
              items,
              nextCursor:
                hasMore && last
                  ? encodeCursor({ createdAt: String(last.created_at), id: Number(last.id) })
                  : null,
            },
          };
        }
        if (method === "POST") {
          const b = requireBody(body);
          const workId = idFromBody(b.workId);
          const chapterId = idFromBody(b.chapterId);
          if (!workId || !chapterId) {
            throw new ApiError(400, "bad_body", "workId and chapterId are required");
          }
          const kind = b.kind === "highlight" ? "highlight" : "place";
          const quoteExact = typeof b.quoteExact === "string" ? b.quoteExact.slice(0, 2000) : null;
          if (kind === "highlight" && !quoteExact) {
            throw new ApiError(400, "bad_body", "Highlights require quoteExact");
          }
          const input = {
            workId,
            chapterId,
            versionId: idFromBody(b.versionId) ?? undefined,
            kind,
            paragraphIndex: clampInt(b.paragraphIndex, 0, 1_000_000, 0),
            charOffset: clampInt(b.charOffset, 0, 1_000_000, 0),
            scrollRatio: clampRatio(b.scrollRatio, 0),
            quoteExact,
            quotePrefix: typeof b.quotePrefix === "string" ? b.quotePrefix.slice(0, 200) : null,
            quoteSuffix: typeof b.quoteSuffix === "string" ? b.quoteSuffix.slice(0, 200) : null,
            label: typeof b.label === "string" ? b.label.slice(0, 240) : null,
            note: typeof b.note === "string" ? b.note.slice(0, 4000) : null,
            color: typeof b.color === "string" ? b.color.slice(0, 24) : null,
          };
          return {
            status: 201,
            body: await withCode("bookmark_failed", () => createBookmarkImpl(input)),
          };
        }
      }
      if (segs.length === 3) {
        const id = parseId(segs[2]);
        if (!id) throw new ApiError(400, "bad_id", "Invalid bookmark id");
        if (method === "PATCH") {
          const b = requireBody(body);
          const patch = {};
          if ("label" in b) patch.label = typeof b.label === "string" ? b.label.slice(0, 240) : null;
          if ("note" in b) patch.note = typeof b.note === "string" ? b.note.slice(0, 4000) : null;
          if ("color" in b) patch.color = typeof b.color === "string" ? b.color.slice(0, 24) : null;
          if ("paragraphIndex" in b) patch.paragraphIndex = clampInt(b.paragraphIndex, 0, 1_000_000, 0);
          if ("charOffset" in b) patch.charOffset = clampInt(b.charOffset, 0, 1_000_000, 0);
          if ("scrollRatio" in b) patch.scrollRatio = clampRatio(b.scrollRatio, 0);
          if ("versionId" in b) patch.versionId = idFromBody(b.versionId) ?? undefined;
          return {
            status: 200,
            body: await withCode("bookmark_failed", () => updateBookmarkImpl(id, patch)),
          };
        }
        if (method === "DELETE") {
          const deleted = await deleteBookmarkImpl(id);
          if (!deleted) throw new ApiError(404, "not_found", "Bookmark not found");
          return { status: 200, body: { ok: true, id } };
        }
      }
    }

    // /api/tags
    if (segs[1] === "tags") {
      if (segs.length === 2) {
        if (method === "POST") {
          const b = requireBody(body);
          return {
            status: 201,
            body: await withCode("tag_failed", () =>
              createTagImpl({ name: b.name, category: b.category }),
            ),
          };
        }
        if (method === "PATCH") {
          const b = requireBody(body);
          return {
            status: 200,
            body: await withCode("tag_failed", () => renameTagImpl(b.from, b.to)),
          };
        }
        if (method === "DELETE") {
          const force = ["1", "true", "yes"].includes((q("force") ?? "").toLowerCase());
          return {
            status: 200,
            body: await withCode("tag_failed", () => deleteTagImpl(q("name"), { force })),
          };
        }
      }
      if (segs.length === 3 && segs[2] === "merge" && method === "POST") {
        const b = requireBody(body);
        if (!Array.isArray(b.from)) {
          throw new ApiError(400, "bad_body", "from must be an array of tag names");
        }
        return {
          status: 200,
          body: await withCode("tag_merge_failed", () => mergeTagsImpl({ from: b.from, to: b.to })),
        };
      }
      if (segs.length === 3 && segs[2] === "works" && method === "DELETE") {
        return {
          status: 200,
          body: await withCode("tag_works_delete_failed", () => deleteWorksByTagImpl(q("name"))),
        };
      }
      if (segs.length === 3 && segs[2] === "aliases") {
        if (method === "POST") {
          const b = requireBody(body);
          return {
            status: 201,
            body: await withCode("tag_alias_failed", () =>
              createTagAliasImpl({ alias: b.alias, tag: b.tag }),
            ),
          };
        }
        if (method === "DELETE") {
          return {
            status: 200,
            body: await withCode("tag_alias_failed", () => deleteTagAliasImpl(q("alias"))),
          };
        }
      }
    }

    // /api/import
    if (segs.length === 2 && segs[1] === "import" && method === "POST") {
      const b = requireBody(body);
      const work = b.work && typeof b.work === "object" ? b.work : {};
      const chapters = Array.isArray(b.chapters)
        ? b.chapters
            .filter((chapter) => Boolean(chapter) && typeof chapter === "object")
            .map((chapter) => ({
              title: typeof chapter.title === "string" ? chapter.title : undefined,
              body: typeof chapter.body === "string" ? chapter.body : "",
              sourceUrl: typeof chapter.sourceUrl === "string" ? chapter.sourceUrl : undefined,
            }))
        : [];
      const input = {
        mode: b.mode === "append" ? "append" : "new",
        targetSlug: typeof b.targetSlug === "string" ? b.targetSlug : undefined,
        work: {
          title: typeof work.title === "string" ? work.title : undefined,
          author: typeof work.author === "string" ? work.author : work.author === null ? null : undefined,
          kind: typeof work.kind === "string" ? work.kind : undefined,
          status: typeof work.status === "string" ? work.status : undefined,
          summary: typeof work.summary === "string" ? work.summary : work.summary === null ? null : undefined,
          lang: work.lang === undefined ? undefined : work.lang,
          tags: Array.isArray(work.tags) ? work.tags.map((tag) => String(tag)) : undefined,
          sourceUrl: typeof work.sourceUrl === "string" ? work.sourceUrl : undefined,
        },
        chapters,
      };
      return {
        status: 201,
        body: await withCode("import_failed", () => importWorkImpl(input)),
      };
    }

    // /api/media/* — the app build has no R2 bucket.
    if (segs[1] === "media" && method === "GET") {
      throw new ApiError(404, "no_media", "Media bucket is not configured");
    }

    throw new ApiError(404, "not_found", "Unknown API route");
  }

  function makeResponse(status, data) {
    const text = data === null || data === undefined ? "" : JSON.stringify(data);
    if (typeof Response === "function") {
      if (status === 204) return new Response(null, { status });
      return new Response(text || null, {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return text;
      },
      async json() {
        return data === undefined ? null : data;
      },
    };
  }

  async function request(method, path, body) {
    try {
      await ensureReady();
      const result = await dispatch(String(method).toUpperCase(), path, body);
      return result.body;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, "internal_error", err?.message || "Unexpected local error");
    }
  }

  function mediaUrl(key) {
    return `/api/media/${encodeKey(key)}`;
  }

  async function transport(path, init = {}) {
    const method = String(init.method ?? "GET").toUpperCase();
    let body;
    if (typeof init.body === "string" && init.body.length) {
      try {
        body = JSON.parse(init.body);
      } catch {
        return makeResponse(400, { error: { code: "bad_json", message: "Body must be valid JSON" } });
      }
    }
    try {
      await ensureReady();
      const result = await dispatch(method, path, body);
      return makeResponse(result.status, result.body);
    } catch (err) {
      if (err instanceof ApiError) {
        return makeResponse(err.status, { error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  }

  return { request, mediaUrl, transport };
}
