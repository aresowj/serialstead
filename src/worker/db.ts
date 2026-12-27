import type { BookmarkRow, ChapterRow, Env, VersionRow, WorkRow, WorkKind } from "./lib";
import { clampInt, encodeCursor, nowIso } from "./lib";
import { uniqueSlug, slugify } from "../ui/lib/slug.js";
import { sourceAdapterFor } from "./crawl";
import { COVER_KEY_PREFIX, coverBytes, coverKey, isGeneratedCover, randomCoverSeed, renderAiCoverSvg, renderCoverSvg } from "./cover";
import { AiAssistError, PARAGRAPH_PROMPT_CHARS, coverPrompt, generateAiCoverImage, generateAiImage, paragraphPrompt, suggestForWork } from "./ai";
import type { ArtOptions } from "./ai";
import { hasKana, toSimplified } from "./tag-t2s";
import { parseBlocks } from "../ui/lib/markdown.js";

/** Paragraph counting must match the reader UI + CLI splitter (blank-line separated blocks). */
export function countWords(text: string): number {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) ?? []).length;
  const latin = (text.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g, " ").match(/[A-Za-z0-9_'-]+/g) ?? []).length;
  return cjk + latin;
}

export interface CatalogItem {
  slug: string;
  title: string;
  author: string | null;
  kind: WorkKind;
  status: string;
  summary: string | null;
  coverUrl: string | null;
  wordCountTotal: number;
  chapterCount: number;
  updatedAt: string;
  favorite: boolean;
  tags: string[];
  /** Chapters that arrived after the reader's last progress; 0 when unread. */
  newChapters: number;
  progress: {
    workId: number;
    chapterId: number;
    chapterSlug: string;
    chapterTitle: string;
    paragraphIndex: number;
    scrollRatio: number;
    updatedAt: string;
  } | null;
}

export interface CatalogQuery {
  kind?: string;
  status?: string;
  tag?: string;
  collection?: string;
  favorite?: boolean;
  q?: string;
  sort?: "id" | "progress" | "updated" | "random";
  cursor?: { id: number; p?: string } | null;
  limit: number;
}

const CATALOG_SELECT = `
  SELECT w.id, w.slug, w.title, w.author, w.kind, w.status, w.summary,
         w.cover_r2_key, w.word_count_total, w.archived_at, w.created_at, w.updated_at,
         w.favorite,
         (SELECT COUNT(*) FROM chapters c
           WHERE c.work_id = w.id AND c.archived_at IS NULL) AS chapter_count,
         -- Chapters whose first version is later than the last read, so an
         -- unread work (no progress row) is 0 and not "everything is new". A
         -- scalar subquery: it cannot reorder the page or move the cursor.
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
`;

export async function listWorks(env: Env, query: CatalogQuery): Promise<{ items: CatalogItem[]; nextCursor: string | null }> {
  const where: string[] = ["w.archived_at IS NULL"];
  const binds: unknown[] = [];

  if (query.kind) {
    where.push("w.kind = ?");
    binds.push(query.kind);
  }
  if (query.status) {
    where.push("w.status = ?");
    binds.push(query.status);
  }
  if (query.tag) {
    // Filter links are built from stored names, but the query string is public:
    // canonicalize it so ?tag=History matches `history` (a legacy stored name
    // still matches verbatim until ingest folds it).
    const tag = (await resolveTagName(env, query.tag)) ?? query.tag;
    where.push("w.id IN (SELECT wt.work_id FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE t.name = ?)");
    binds.push(tag);
  }
  if (query.collection) {
    where.push("w.id IN (SELECT cw.work_id FROM collection_works cw JOIN collections c ON c.id = cw.collection_id WHERE c.slug = ?)");
    binds.push(query.collection);
  }
  if (query.favorite) {
    where.push("w.favorite = 1");
  }
  if (query.q) {
    // `instr` rather than LIKE: D1 caps a LIKE pattern at 50 bytes, so a
    // longer CJK query would fail instead of returning no rows.
    where.push("(instr(lower(w.title), lower(?)) > 0 OR instr(lower(COALESCE(w.author,'')), lower(?)) > 0 OR instr(lower(COALESCE(w.summary,'')), lower(?)) > 0)");
    binds.push(query.q, query.q, query.q);
  }
  const random = query.sort === "random";
  const sort = query.sort === "progress" ? "progress" : query.sort === "updated" ? "updated" : "id";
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
  const sql = `${CATALOG_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${orderBy} LIMIT ?`;
  const { results } = await env.DB.prepare(sql).bind(...binds, limit + 1).all<Record<string, unknown>>();
  const rows = results ?? [];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const tagMap = await tagsForWorks(env, page.map((r) => Number(r.id)));

  const items: CatalogItem[] = page.map((r) => {
    const workId = Number(r.id);
    const rpChapterId = r.rp_chapter_id == null ? null : Number(r.rp_chapter_id);
    return {
      slug: String(r.slug),
      title: String(r.title),
      author: (r.author as string | null) ?? null,
      kind: r.kind as WorkKind,
      status: String(r.status),
      summary: (r.summary as string | null) ?? null,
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
  let nextCursor: string | null = null;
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

async function tagsForWorks(env: Env, workIds: number[]): Promise<Map<number, string[]>> {
  const map = new Map<number, string[]>();
  if (!workIds.length) return map;
  const placeholders = workIds.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT wt.work_id, t.name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id
      WHERE wt.work_id IN (${placeholders}) ORDER BY t.name ASC`,
  )
    .bind(...workIds)
    .all<{ work_id: number; name: string }>();
  for (const row of results ?? []) {
    const list = map.get(Number(row.work_id)) ?? [];
    list.push(String(row.name));
    map.set(Number(row.work_id), list);
  }
  return map;
}

export interface TocChapter {
  id: number;
  slug: string;
  title: string;
  volumeNum: number;
  volumeLabel: string | null;
  chapterNumber: number;
  wordCount: number;
  updatedAt: string;
}

export interface WorkDetail {
  work: {
    id: number;
    slug: string;
    title: string;
    author: string | null;
    kind: WorkKind;
    status: string;
    summary: string | null;
    coverUrl: string | null;
    wordCountTotal: number;
    lang: string | null;
    origin: string;
    favorite: boolean;
    createdAt: string;
    updatedAt: string;
    /** Crawl provenance (migrations/0004) — all null for a work with no source. */
    sourceUrl: string | null;
    sourceAdapter: string | null;
    lastFollowAt: string | null;
    followError: string | null;
  };
  tags: string[];
  tagDetails: { name: string; fromCli: boolean; fromWeb: boolean }[];
  collections: { slug: string; title: string; position: number }[];
  chapters: TocChapter[];
  progress: {
    chapterId: number;
    chapterSlug: string;
    paragraphIndex: number;
    scrollRatio: number;
    updatedAt: string;
  } | null;
  bookmarkCount: number;
  /** Same rule as the catalog: chapters newer than the last read, else 0. */
  newChapters: number;
}

export async function getWorkDetail(env: Env, slug: string): Promise<WorkDetail | null> {
  const work = await env.DB.prepare(
    `SELECT id, slug, title, author, kind, status, summary, cover_r2_key,
            word_count_total, lang, origin, favorite, created_at, updated_at,
            source_url, source_adapter, last_follow_at, follow_error
       FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(slug)
    .first<Record<string, unknown>>();
  if (!work) return null;
  const workId = Number(work.id);

  const [tagRows, collectionRows, chapterRows, progressRow, bookmarkCount, newChapterRow] = await Promise.all([
    env.DB.prepare(
      `SELECT t.name, wt.from_cli, wt.from_web FROM work_tags wt JOIN tags t ON t.id = wt.tag_id
        WHERE wt.work_id = ? ORDER BY t.name`,
    )
      .bind(workId)
      .all<{ name: string; from_cli: number; from_web: number }>(),
    env.DB.prepare(
      `SELECT c.slug, c.title, cw.position FROM collection_works cw JOIN collections c ON c.id = cw.collection_id
        WHERE cw.work_id = ? ORDER BY cw.position ASC, c.id ASC`,
    )
      .bind(workId)
      .all<{ slug: string; title: string; position: number }>(),
    env.DB.prepare(
      `SELECT c.id, c.slug, c.title, c.volume_num, c.volume_label, c.chapter_number, c.updated_at,
              COALESCE(cv.word_count, 0) AS word_count
         FROM chapters c LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE c.work_id = ? AND c.archived_at IS NULL
        ORDER BY c.volume_num ASC, c.chapter_number ASC, c.id ASC`,
    )
      .bind(workId)
      .all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT rp.chapter_id, rp.paragraph_index, rp.scroll_ratio, rp.updated_at, c.slug AS chapter_slug
         FROM reading_progress rp JOIN chapters c ON c.id = rp.chapter_id WHERE rp.work_id = ?`,
    )
      .bind(workId)
      .first<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM bookmarks b
         JOIN chapters c ON c.id = b.chapter_id
         JOIN works w ON w.id = b.work_id
        WHERE b.work_id = ? AND c.archived_at IS NULL AND w.archived_at IS NULL`,
    )
      .bind(workId)
      .first<{ n: number }>(),
    // The catalog badge's rule, restated for one work: a chapter is new when
    // its first version landed after the last read. With no progress row the
    // comparison is never true, so an unread work reads 0, not "all of them".
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM chapters nc
        WHERE nc.work_id = ? AND nc.archived_at IS NULL
          AND (SELECT MIN(cv.created_at) FROM chapter_versions cv WHERE cv.chapter_id = nc.id)
              > (SELECT updated_at FROM reading_progress WHERE work_id = ?)`,
    )
      .bind(workId, workId)
      .first<{ n: number }>(),
  ]);

  return {
    work: {
      id: workId,
      slug: String(work.slug),
      title: String(work.title),
      author: (work.author as string | null) ?? null,
      kind: work.kind as WorkKind,
      status: String(work.status),
      summary: (work.summary as string | null) ?? null,
      coverUrl: work.cover_r2_key ? `/api/media/${encodeKey(String(work.cover_r2_key))}` : null,
      wordCountTotal: Number(work.word_count_total ?? 0),
      lang: (work.lang as string | null) ?? null,
      origin: String(work.origin ?? "cli"),
      favorite: Number(work.favorite ?? 0) === 1,
      createdAt: String(work.created_at),
      updatedAt: String(work.updated_at),
      sourceUrl: (work.source_url as string | null) ?? null,
      sourceAdapter: (work.source_adapter as string | null) ?? null,
      lastFollowAt: (work.last_follow_at as string | null) ?? null,
      followError: (work.follow_error as string | null) ?? null,
    },
    tags: (tagRows.results ?? []).map((r) => String(r.name)),
    tagDetails: (tagRows.results ?? []).map((r) => ({
      name: String(r.name),
      fromCli: Number(r.from_cli ?? 0) === 1,
      fromWeb: Number(r.from_web ?? 0) === 1,
    })),
    collections: (collectionRows.results ?? []).map((r) => ({
      slug: String(r.slug),
      title: String(r.title),
      position: Number(r.position ?? 0),
    })),
    chapters: (chapterRows.results ?? []).map((r) => ({
      id: Number(r.id),
      slug: String(r.slug),
      title: String(r.title),
      volumeNum: Number(r.volume_num),
      volumeLabel: (r.volume_label as string | null) ?? null,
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

/** Encode an R2 key for path-style media URLs (keeps "/" separators). */
export function encodeKey(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export interface ChapterPayload {
  work: {
    id: number;
    slug: string;
    title: string;
    kind: WorkKind;
    lang: string | null;
    origin: string;
    favorite: boolean;
  };
  chapter: {
    id: number;
    slug: string;
    title: string;
    volumeNum: number;
    volumeLabel: string | null;
    chapterNumber: number;
    activeVersionId: number | null;
  };
  version: {
    id: number;
    versionNum: number;
    contentHash: string;
    storageMode: string;
    wordCount: number;
    createdAt: string;
    sourceFilename: string;
  };
  body: string;
  prev: { slug: string; title: string } | null;
  next: { slug: string; title: string } | null;
  bookmarks: BookmarkRow[];
  /** Painted paragraph photos, ordered by block index. */
  illustrations: ParagraphIllustration[];
}

export async function readVersionBody(env: Env, version: VersionRow): Promise<string> {
  if (version.storage_mode === "r2") {
    if (!version.r2_key) throw new Error("Version is stored in R2 but has no key");
    if (!env.MEDIA_BUCKET) throw new Error("MEDIA_BUCKET is not configured");
    const obj = await env.MEDIA_BUCKET.get(version.r2_key);
    if (!obj) throw new Error(`R2 object missing: ${version.r2_key}`);
    return await obj.text();
  }
  return version.body_text ?? "";
}

export async function getChapterPayload(
  env: Env,
  workSlug: string,
  chapterSlug: string,
): Promise<ChapterPayload | null> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.slug, c.title, c.volume_num, c.volume_label, c.chapter_number, c.active_version_id,
            w.id AS work_id, w.slug AS work_slug, w.title AS work_title, w.kind AS work_kind,
            w.lang AS work_lang, w.origin AS work_origin, w.favorite AS work_favorite,
            cv.id AS v_id, cv.version_num, cv.content_hash, cv.storage_mode, cv.body_text, cv.r2_key,
            cv.word_count, cv.source_filename, cv.created_at AS v_created_at
       FROM chapters c
       JOIN works w ON w.id = c.work_id
       LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE w.slug = ? AND c.slug = ? AND w.archived_at IS NULL AND c.archived_at IS NULL`,
  )
    .bind(workSlug, chapterSlug)
    .first<Record<string, unknown>>();
  if (!row) return null;
  if (row.v_id == null) throw new Error("Chapter has no active version");

  const chapterId = Number(row.id);
  const workId = Number(row.work_id);
  const version: VersionRow = {
    id: Number(row.v_id),
    chapter_id: chapterId,
    version_num: Number(row.version_num),
    content_hash: String(row.content_hash),
    storage_mode: row.storage_mode as "inline" | "r2",
    body_text: (row.body_text as string | null) ?? null,
    r2_key: (row.r2_key as string | null) ?? null,
    word_count: Number(row.word_count ?? 0),
    source_filename: String(row.source_filename),
    created_at: String(row.v_created_at),
  };
  const body = await readVersionBody(env, version);

  const prev = await env.DB.prepare(
    `SELECT slug, title FROM chapters
      WHERE work_id = ? AND archived_at IS NULL
        AND (volume_num, chapter_number, id) < (?, ?, ?)
      ORDER BY volume_num DESC, chapter_number DESC, id DESC LIMIT 1`,
  )
    .bind(workId, Number(row.volume_num), Number(row.chapter_number), chapterId)
    .first<{ slug: string; title: string }>();
  const next = await env.DB.prepare(
    `SELECT slug, title FROM chapters
      WHERE work_id = ? AND archived_at IS NULL
        AND (volume_num, chapter_number, id) > (?, ?, ?)
      ORDER BY volume_num ASC, chapter_number ASC, id ASC LIMIT 1`,
  )
    .bind(workId, Number(row.volume_num), Number(row.chapter_number), chapterId)
    .first<{ slug: string; title: string }>();

  const chapterBookmarks = await listChapterBookmarks(env, chapterId);
  const illustrations = await listChapterIllustrations(env, chapterId);

  return {
    work: {
      id: workId,
      slug: String(row.work_slug),
      title: String(row.work_title),
      kind: row.work_kind as WorkKind,
      lang: (row.work_lang as string | null) ?? null,
      origin: String(row.work_origin ?? "cli"),
      favorite: Number(row.work_favorite ?? 0) === 1,
    },
    chapter: {
      id: chapterId,
      slug: String(row.slug),
      title: String(row.title),
      volumeNum: Number(row.volume_num),
      volumeLabel: (row.volume_label as string | null) ?? null,
      chapterNumber: Number(row.chapter_number),
      activeVersionId: version.id,
    },
    version: {
      id: version.id,
      versionNum: version.version_num,
      contentHash: version.content_hash,
      storageMode: version.storage_mode,
      wordCount: version.word_count,
      createdAt: version.created_at,
      sourceFilename: version.source_filename,
    },
    body,
    prev: prev ? { slug: String(prev.slug), title: String(prev.title) } : null,
    next: next ? { slug: String(next.slug), title: String(next.title) } : null,
    bookmarks: chapterBookmarks,
    illustrations,
  };
}

export async function listChapterVersions(env: Env, chapterId: number): Promise<
  | {
      chapter: { id: number; slug: string; title: string; workSlug: string; activeVersionId: number | null };
      versions: {
        id: number;
        versionNum: number;
        contentHash: string;
        storageMode: string;
        wordCount: number;
        sourceFilename: string;
        createdAt: string;
        isActive: boolean;
      }[];
    }
  | null
> {
  const chapter = await env.DB.prepare(
    `SELECT c.id, c.slug, c.title, c.active_version_id, w.slug AS work_slug
       FROM chapters c JOIN works w ON w.id = c.work_id WHERE c.id = ?`,
  )
    .bind(chapterId)
    .first<Record<string, unknown>>();
  if (!chapter) return null;
  const { results } = await env.DB.prepare(
    `SELECT id, version_num, content_hash, storage_mode, word_count, source_filename, created_at
       FROM chapter_versions WHERE chapter_id = ? ORDER BY version_num DESC`,
  )
    .bind(chapterId)
    .all<Record<string, unknown>>();
  return {
    chapter: {
      id: Number(chapter.id),
      slug: String(chapter.slug),
      title: String(chapter.title),
      workSlug: String(chapter.work_slug),
      activeVersionId: chapter.active_version_id == null ? null : Number(chapter.active_version_id),
    },
    versions: (results ?? []).map((r) => ({
      id: Number(r.id),
      versionNum: Number(r.version_num),
      contentHash: String(r.content_hash),
      storageMode: String(r.storage_mode),
      wordCount: Number(r.word_count ?? 0),
      sourceFilename: String(r.source_filename),
      createdAt: String(r.created_at),
      isActive: chapter.active_version_id != null && Number(chapter.active_version_id) === Number(r.id),
    })),
  };
}

export async function getVersionSnapshot(
  env: Env,
  chapterId: number,
  versionNum: number,
): Promise<
  | {
      chapter: { id: number; slug: string; title: string; workSlug: string; activeVersionId: number | null };
      version: {
        id: number;
        versionNum: number;
        contentHash: string;
        storageMode: string;
        wordCount: number;
        sourceFilename: string;
        createdAt: string;
        isActive: boolean;
      };
      body: string;
    }
  | null
> {
  const row = await env.DB.prepare(
    `SELECT cv.id, cv.version_num, cv.content_hash, cv.storage_mode, cv.body_text, cv.r2_key,
            cv.word_count, cv.source_filename, cv.created_at,
            c.slug, c.title, c.active_version_id, w.slug AS work_slug
       FROM chapter_versions cv
       JOIN chapters c ON c.id = cv.chapter_id
       JOIN works w ON w.id = c.work_id
      WHERE cv.chapter_id = ? AND cv.version_num = ?`,
  )
    .bind(chapterId, versionNum)
    .first<Record<string, unknown>>();
  if (!row) return null;
  const version: VersionRow = {
    id: Number(row.id),
    chapter_id: chapterId,
    version_num: Number(row.version_num),
    content_hash: String(row.content_hash),
    storage_mode: row.storage_mode as "inline" | "r2",
    body_text: (row.body_text as string | null) ?? null,
    r2_key: (row.r2_key as string | null) ?? null,
    word_count: Number(row.word_count ?? 0),
    source_filename: String(row.source_filename),
    created_at: String(row.created_at),
  };
  return {
    chapter: {
      id: chapterId,
      slug: String(row.slug),
      title: String(row.title),
      workSlug: String(row.work_slug),
      activeVersionId: row.active_version_id == null ? null : Number(row.active_version_id),
    },
    version: {
      id: version.id,
      versionNum: version.version_num,
      contentHash: version.content_hash,
      storageMode: version.storage_mode,
      wordCount: version.word_count,
      sourceFilename: version.source_filename,
      createdAt: version.created_at,
      isActive: row.active_version_id != null && Number(row.active_version_id) === version.id,
    },
    body: await readVersionBody(env, version),
  };
}

/** Rebuild the FTS row for the chapter's active version (delete + insert, keeps exactly one row). */
export async function resyncChapterFts(env: Env, chapterId: number): Promise<{ indexed: boolean }> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.slug AS chapter_slug, c.title AS chapter_title, c.active_version_id, c.archived_at,
            w.slug AS work_slug, w.title AS work_title,
            cv.storage_mode, cv.body_text, cv.r2_key
       FROM chapters c
       JOIN works w ON w.id = c.work_id
       LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE c.id = ?`,
  )
    .bind(chapterId)
    .first<Record<string, unknown>>();
  if (!row) return { indexed: false };

  await env.DB.prepare(`DELETE FROM chapters_fts WHERE chapter_slug = ? AND work_slug = ?`)
    .bind(String(row.chapter_slug), String(row.work_slug))
    .run();

  if (row.archived_at != null || row.active_version_id == null) return { indexed: false };

  const version: VersionRow = {
    id: Number(row.active_version_id),
    chapter_id: chapterId,
    version_num: 0,
    content_hash: "",
    storage_mode: (row.storage_mode as "inline" | "r2") ?? "inline",
    body_text: (row.body_text as string | null) ?? null,
    r2_key: (row.r2_key as string | null) ?? null,
    word_count: 0,
    source_filename: "",
    created_at: "",
  };
  let body = await readVersionBody(env, version);
  // Keep the FTS write well under D1's per-statement cap; oversized R2 bodies
  // are indexed by their leading excerpt (documented in the README).
  if (new TextEncoder().encode(body).length > 70_000) {
    body = body.slice(0, 20_000);
  }
  await env.DB.prepare(
    `INSERT INTO chapters_fts (work_slug, chapter_slug, title, body_text) VALUES (?, ?, ?, ?)`,
  )
    .bind(String(row.work_slug), String(row.chapter_slug), String(row.chapter_title), body)
    .run();
  return { indexed: true };
}

export async function rollbackChapter(
  env: Env,
  chapterId: number,
  versionNum: number,
): Promise<
  | { ok: true; chapterId: number; versionNum: number; versionId: number; ftsIndexed: boolean }
  | { ok: false; status: number; message: string }
> {
  const target = await env.DB.prepare(
    `SELECT id, version_num FROM chapter_versions WHERE chapter_id = ? AND version_num = ?`,
  )
    .bind(chapterId, versionNum)
    .first<{ id: number; version_num: number }>();
  if (!target) return { ok: false, status: 404, message: "Version not found" };
  const chapter = await env.DB.prepare(`SELECT id FROM chapters WHERE id = ?`).bind(chapterId).first<{ id: number }>();
  if (!chapter) return { ok: false, status: 404, message: "Chapter not found" };

  const now = nowIso();
  await env.DB.prepare(`UPDATE chapters SET active_version_id = ?, updated_at = ? WHERE id = ?`)
    .bind(Number(target.id), now, chapterId)
    .run();
  const fts = await resyncChapterFts(env, chapterId);
  await env.DB.prepare(
    `UPDATE works SET word_count_total = COALESCE((
        SELECT SUM(cv.word_count) FROM chapters c
        JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE c.work_id = works.id AND c.archived_at IS NULL), 0),
        updated_at = ?
      WHERE id = (SELECT work_id FROM chapters WHERE id = ?)`,
  )
    .bind(now, chapterId)
    .run();
  return {
    ok: true,
    chapterId,
    versionNum: Number(target.version_num),
    versionId: Number(target.id),
    ftsIndexed: fts.indexed,
  };
}

// ---- Web edits: new versions + chapter splits ------------------------------
//
// The CLI's import also writes chapter_versions, so both writers share one rule:
// a version is only ever appended, never rewritten. Ingest computes the next
// version number in SQL (MAX(version_num) + 1), so a version created here can
// never collide with an import that has stale local state.
//
// source_filename marks web-created rows (`web:edit`, `web:split`), which lets
// History show their origin and lets the CLI recognise user-owned content.

const CHAPTER_INLINE_LIMIT_BYTES = 80_000;
const MAX_WEB_BODY_BYTES = 2_000_000;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function recomputeWorkWordCount(env: Env, workId: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE works SET word_count_total = COALESCE((
        SELECT SUM(cv.word_count) FROM chapters c
        JOIN chapter_versions cv ON cv.id = c.active_version_id
        WHERE c.work_id = works.id AND c.archived_at IS NULL), 0)
      WHERE id = ?`,
  )
    .bind(workId)
    .run();
}

type StoreResult =
  | { ok: true; storageMode: "inline" | "r2"; bodyText: string | null; r2Key: string | null }
  | { ok: false; status: number; message: string };

async function storeBody(
  env: Env,
  workSlug: string,
  chapterSlug: string,
  tag: string,
  body: string,
): Promise<StoreResult> {
  const bytes = new TextEncoder().encode(body).length;
  if (bytes > MAX_WEB_BODY_BYTES) {
    return { ok: false, status: 413, message: "Chapter body is too large (2 MB limit)" };
  }
  if (bytes <= CHAPTER_INLINE_LIMIT_BYTES) {
    return { ok: true, storageMode: "inline", bodyText: body, r2Key: null };
  }
  if (!env.MEDIA_BUCKET) {
    return { ok: false, status: 413, message: "Chapter is too large to store inline and R2 is not configured" };
  }
  const key = `chapters/${workSlug}/${chapterSlug}/web-${tag}.md`;
  await env.MEDIA_BUCKET.put(key, body, {
    httpMetadata: { contentType: "text/markdown; charset=utf-8" },
  });
  return { ok: true, storageMode: "r2", bodyText: null, r2Key: key };
}

/**
 * Save an edited chapter body as a new immutable version and activate it.
 * `baseVersionId` is the version the editor loaded: if the chapter moved on
 * (another edit, an import) the write is refused instead of clobbering it.
 */
export async function createChapterVersion(
  env: Env,
  chapterId: number,
  input: { body: string; baseVersionId: number },
): Promise<
  | {
      ok: true;
      chapterId: number;
      versionNum: number;
      versionId: number;
      contentHash: string;
      wordCount: number;
      storageMode: string;
      ftsIndexed: boolean;
      createdAt: string;
    }
  | { ok: false; status: number; message: string }
> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.slug AS chapter_slug, c.work_id, c.active_version_id,
            w.slug AS work_slug, cv.version_num AS active_version_num
       FROM chapters c JOIN works w ON w.id = c.work_id
       LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE c.id = ? AND c.archived_at IS NULL`,
  )
    .bind(chapterId)
    .first<Record<string, unknown>>();
  if (!row) return { ok: false, status: 404, message: "Chapter not found" };
  if (row.active_version_id == null) return { ok: false, status: 409, message: "Chapter has no active version" };
  if (Number(row.active_version_id) !== input.baseVersionId) {
    return {
      ok: false,
      status: 409,
      message: "Chapter changed since you opened it (another edit or an import). Reload and edit again.",
    };
  }
  const body = input.body;
  if (!body.trim()) return { ok: false, status: 400, message: "Chapter body cannot be empty" };

  const workSlug = String(row.work_slug);
  const chapterSlug = String(row.chapter_slug);
  const contentHash = await sha256Hex(body);
  const stored = await storeBody(env, workSlug, chapterSlug, contentHash.slice(0, 16), body);
  if (!stored.ok) return stored;

  const wordCount = countWords(body);
  const createdAt = nowIso();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
       VALUES (?, COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = ?), 0) + 1,
               ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      chapterId,
      chapterId,
      contentHash,
      stored.storageMode,
      stored.bodyText,
      stored.r2Key,
      wordCount,
      "web:edit",
      createdAt,
      crypto.randomUUID(),
    ),
    env.DB.prepare(
      `UPDATE chapters SET active_version_id = (
         SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
       ), updated_at = ? WHERE id = ?`,
    ).bind(createdAt, chapterId),
    env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(createdAt, Number(row.work_id)),
  ]);

  const fts = await resyncChapterFts(env, chapterId);
  await recomputeWorkWordCount(env, Number(row.work_id));

  const inserted = await env.DB.prepare(
    `SELECT id, version_num FROM chapter_versions WHERE chapter_id = ? ORDER BY version_num DESC LIMIT 1`,
  )
    .bind(chapterId)
    .first<{ id: number; version_num: number }>();
  const versionNum = Number(inserted?.version_num ?? 0);

  return {
    ok: true,
    chapterId,
    versionNum,
    versionId: Number(inserted?.id ?? 0),
    contentHash,
    wordCount,
    storageMode: stored.storageMode,
    ftsIndexed: fts.indexed,
    createdAt,
  };
}

/**
 * Split one chapter in two at a block boundary.
 *
 * The caller sends the raw markdown offset of the paragraph that starts the new
 * chapter (the reader knows it from parseBlocks). The current chapter keeps the
 * first half as a new version; a new chapter is inserted right after it with the
 * second half, later chapter numbers shift by one, and bookmarks/progress that
 * sat past the cut move to the new chapter.
 */
export async function splitChapter(
  env: Env,
  chapterId: number,
  input: { atOffset: number; atParagraph: number; title?: string; baseVersionId: number },
): Promise<
  | {
      ok: true;
      chapter: { id: number; slug: string; title: string; chapterNumber: number };
      created: { id: number; slug: string; title: string; chapterNumber: number };
      movedBookmarks: number;
      ftsIndexed: boolean;
    }
  | { ok: false; status: number; message: string }
> {
  const chapter = await env.DB.prepare(
    `SELECT c.id, c.slug, c.title, c.work_id, c.volume_num, c.volume_label, c.chapter_number,
            c.active_version_id, w.slug AS work_slug
       FROM chapters c JOIN works w ON w.id = c.work_id
      WHERE c.id = ? AND c.archived_at IS NULL`,
  )
    .bind(chapterId)
    .first<Record<string, unknown>>();
  if (!chapter) return { ok: false, status: 404, message: "Chapter not found" };
  if (chapter.active_version_id == null) return { ok: false, status: 409, message: "Chapter has no active version" };
  if (Number(chapter.active_version_id) !== input.baseVersionId) {
    return {
      ok: false,
      status: 409,
      message: "Chapter changed since you opened it (another edit or an import). Reload and split again.",
    };
  }

  const version = await env.DB.prepare(
    `SELECT id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count,
            source_filename, created_at
       FROM chapter_versions WHERE id = ?`,
  )
    .bind(Number(chapter.active_version_id))
    .first<Record<string, unknown>>();
  if (!version) return { ok: false, status: 409, message: "Active version is missing" };
  const body = await readVersionBody(env, {
    id: Number(version.id),
    chapter_id: chapterId,
    version_num: Number(version.version_num),
    content_hash: String(version.content_hash),
    storage_mode: version.storage_mode as "inline" | "r2",
    body_text: (version.body_text as string | null) ?? null,
    r2_key: (version.r2_key as string | null) ?? null,
    word_count: Number(version.word_count ?? 0),
    source_filename: String(version.source_filename),
    created_at: String(version.created_at),
  });

  const offset = Math.trunc(Number(input.atOffset));
  if (!Number.isFinite(offset) || offset <= 0 || offset >= body.length) {
    return { ok: false, status: 400, message: "Split point is outside the chapter body" };
  }
  const atParagraph = Math.trunc(Number(input.atParagraph));
  if (!Number.isFinite(atParagraph) || atParagraph < 1) {
    return { ok: false, status: 400, message: "Split point must be a paragraph after the first" };
  }
  const first = body.slice(0, offset).replace(/\s+$/, "");
  const second = body.slice(offset);
  if (!first.trim() || !second.trim()) {
    return { ok: false, status: 400, message: "Both halves must contain text" };
  }

  const workId = Number(chapter.work_id);
  const workSlug = String(chapter.work_slug);
  const parentTitle = String(chapter.title);
  const title = (input.title ?? "").trim().slice(0, MAX_TITLE_CHARS) || `${parentTitle} (part 2)`;
  const chapterNumber = Number(chapter.chapter_number);
  const createdAt = nowIso();

  // Unique slug within the work, derived from the new title.
  const base = slugify(title, { fallback: `${String(chapter.slug)}-part-2` });
  const slug = await freeChapterSlug(env, workId, base);

  const firstHash = await sha256Hex(first);
  const secondHash = await sha256Hex(second);
  const firstStored = await storeBody(env, workSlug, String(chapter.slug), `split-${firstHash.slice(0, 12)}`, first);
  if (!firstStored.ok) return firstStored;
  const secondStored = await storeBody(env, workSlug, slug, `split-${secondHash.slice(0, 12)}`, second);
  if (!secondStored.ok) return secondStored;

  const newIdExpr = `(SELECT id FROM chapters WHERE work_id = ? AND slug = ?)`;
  const newVersionExpr = `(SELECT cv.id FROM chapter_versions cv WHERE cv.chapter_id = ${newIdExpr} ORDER BY cv.version_num DESC LIMIT 1)`;

  await env.DB.batch([
    // Make room: every later chapter *in the same volume* moves down one
    // number. Chapter numbers restart per volume, so other volumes must not shift.
    env.DB.prepare(
      `UPDATE chapters SET chapter_number = chapter_number + 1, updated_at = ?
        WHERE work_id = ? AND volume_num = ? AND chapter_number > ?`,
    ).bind(createdAt, workId, Number(chapter.volume_num), chapterNumber),
    // The new chapter takes the slot just after its parent.
    env.DB.prepare(
      `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at, sync_uid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      workId,
      Number(chapter.volume_num),
      (chapter.volume_label as string | null) ?? null,
      chapterNumber + 1,
      slug,
      title,
      createdAt,
      crypto.randomUUID(),
    ),
    // Parent: append the first half as a new version and activate it.
    env.DB.prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
       SELECT c.id, COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = c.id), 0) + 1,
              ?, ?, ?, ?, ?, ?, ?, ?
         FROM chapters c WHERE c.id = ?`,
    ).bind(
      firstHash,
      firstStored.storageMode,
      firstStored.bodyText,
      firstStored.r2Key,
      countWords(first),
      "web:split",
      createdAt,
      crypto.randomUUID(),
      chapterId,
    ),
    env.DB.prepare(
      `UPDATE chapters SET active_version_id = (
         SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
       ), updated_at = ? WHERE id = ?`,
    ).bind(createdAt, chapterId),
    // New chapter: version 1 with the second half.
    env.DB.prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
       SELECT c.id, 1, ?, ?, ?, ?, ?, ?, ?, ?
         FROM chapters c WHERE c.work_id = ? AND c.slug = ?`,
    ).bind(
      secondHash,
      secondStored.storageMode,
      secondStored.bodyText,
      secondStored.r2Key,
      countWords(second),
      "web:split",
      createdAt,
      crypto.randomUUID(),
      workId,
      slug,
    ),
    env.DB.prepare(
      `UPDATE chapters SET active_version_id = (
         SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
       ), updated_at = ? WHERE work_id = ? AND slug = ?`,
    ).bind(createdAt, workId, slug),
    // Bookmarks that pointed past the cut now belong to the new chapter.
    env.DB.prepare(
      `UPDATE bookmarks
          SET chapter_id = ${newIdExpr},
              version_id = ${newVersionExpr},
              paragraph_index = paragraph_index - ?,
              updated_at = ?
        WHERE chapter_id = ? AND paragraph_index >= ?`,
    ).bind(workId, slug, workId, slug, atParagraph, createdAt, chapterId, atParagraph),
    // Same for reading progress, so "continue" lands in the right chapter.
    env.DB.prepare(
      `UPDATE reading_progress
          SET chapter_id = ${newIdExpr},
              paragraph_index = paragraph_index - ?,
              updated_at = ?
        WHERE work_id = ? AND chapter_id = ? AND paragraph_index >= ?`,
    ).bind(workId, slug, atParagraph, createdAt, workId, chapterId, atParagraph),
    // And the photos: a picture painted for a paragraph past the cut belongs to
    // the paragraph in its new chapter, under its new block index. The R2 object
    // is untouched — only the row's chapter and index move.
    env.DB.prepare(
      `UPDATE paragraph_illustrations
          SET chapter_id = ${newIdExpr},
              paragraph_index = paragraph_index - ?
        WHERE chapter_id = ? AND paragraph_index >= ?`,
    ).bind(workId, slug, atParagraph, chapterId, atParagraph),
    env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(createdAt, workId),
  ]);

  // Paragraph indices are DOM block indices, not character offsets, so the
  // offset/bookmark mapping only needs the block delta supplied by the caller.
  const created = await env.DB.prepare(
    `SELECT id, slug, title, chapter_number FROM chapters WHERE work_id = ? AND slug = ?`,
  )
    .bind(workId, slug)
    .first<Record<string, unknown>>();

  const newId = Number(created?.id ?? 0);
  let ftsIndexed = true;
  try {
    await resyncChapterFts(env, chapterId);
    if (newId) await resyncChapterFts(env, newId);
  } catch {
    // The split itself is committed; a failed reindex must not look like a
    // failed split. Search catches up on the next edit/import/rollback.
    ftsIndexed = false;
  }
  await recomputeWorkWordCount(env, workId);

  const movedRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM bookmarks WHERE chapter_id = ?`,
  )
    .bind(newId)
    .first<{ n: number }>();

  return {
    ok: true,
    chapter: {
      id: chapterId,
      slug: String(chapter.slug),
      title: parentTitle,
      chapterNumber,
    },
    created: {
      id: newId,
      slug,
      title,
      chapterNumber: chapterNumber + 1,
    },
    movedBookmarks: Number(movedRow?.n ?? 0),
    ftsIndexed,
  };
}

/** Upper bound on one combine request: enough for a split-up book, small enough
 *  to keep the batch and the placeholder list bounded. */
const MAX_COMBINE_CHAPTERS = 50;

/**
 * Combine several chapters of one volume into the earliest of them.
 *
 * The inverse of `splitChapter`, and deliberately the mirror of `deleteChapter`
 * for everything it removes: the selected texts are appended in reading order
 * into the first chapter, which keeps its id and slug forever (URLs and
 * bookmarks stay valid), while the others lose their versions, bookmarks,
 * reading progress, FTS rows and R2 bodies.
 *
 * The survivor's own history is never rewritten: `chapter_versions` stays
 * append-only and the next `version_num` comes from `MAX(version_num) + 1` in
 * SQL, so the combined text lands as a new `web:combine` version on top of it
 * and every earlier version stays restorable from History.
 *
 * Chapter numbers restart per volume, so the selection has to share one volume;
 * what is left of that volume is then renumbered to contiguous 1..n, exactly as
 * a delete does.
 */
export async function combineChapters(
  env: Env,
  workSlug: string,
  input: { ids: number[]; title?: string },
): Promise<
  | {
      ok: true;
      chapter: { id: number; slug: string; title: string; chapterNumber: number };
      combined: number;
      removed: number[];
      ftsIndexed: boolean;
    }
  | ErrorResult
> {
  const ids = input.ids;
  if (!Array.isArray(ids)) return fail(400, "ids must be an array of chapter ids");
  if (ids.length < 2) return fail(400, "Select at least 2 chapters to combine");
  if (ids.length > MAX_COMBINE_CHAPTERS) {
    return fail(400, `Combine at most ${MAX_COMBINE_CHAPTERS} chapters at a time`);
  }
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) return fail(400, "ids must be positive integer chapter ids");
  if (new Set(ids).size !== ids.length) return fail(400, "ids must not list the same chapter twice");

  const work = await env.DB.prepare(`SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(workSlug)
    .first<{ id: number; slug: string }>();
  if (!work) return fail(404, "Work not found");
  const workId = Number(work.id);
  const realSlug = String(work.slug);

  const marks = ids.map(() => "?").join(", ");
  const { results: found } = await env.DB.prepare(
    `SELECT id, slug, title, volume_num, chapter_number, active_version_id
       FROM chapters
      WHERE work_id = ? AND archived_at IS NULL AND id IN (${marks})`,
  )
    .bind(workId, ...ids)
    .all<{
      id: number;
      slug: string;
      title: string;
      volume_num: number;
      chapter_number: number;
      active_version_id: number | null;
    }>();
  const selected = found ?? [];
  // A stale, archived or foreign id must not quietly combine a subset.
  if (selected.length !== ids.length) return fail(404, "Chapter not found");

  const volumeNum = Number(selected[0].volume_num);
  if (selected.some((row) => Number(row.volume_num) !== volumeNum)) {
    return fail(400, "Only chapters in the same volume can be combined");
  }

  // Reading order, the same (chapter_number, id) the TOC and deleteChapter use.
  const ordered = [...selected].sort(
    (a, b) => Number(a.chapter_number) - Number(b.chapter_number) || Number(a.id) - Number(b.id),
  );
  const survivor = ordered[0];
  const survivorId = Number(survivor.id);
  const absorbed = ordered.slice(1);
  const absorbedIds = absorbed.map((row) => Number(row.id));

  const activeIds = ordered.map((row) => Number(row.active_version_id ?? 0));
  if (activeIds.some((id) => !id)) return fail(409, "Chapter has no active version");
  const versionMarks = activeIds.map(() => "?").join(", ");
  const { results: versionRows } = await env.DB.prepare(
    `SELECT id, chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count,
            source_filename, created_at
       FROM chapter_versions WHERE id IN (${versionMarks})`,
  )
    .bind(...activeIds)
    .all<Record<string, unknown>>();
  const byId = new Map((versionRows ?? []).map((row) => [Number(row.id), row as unknown as VersionRow]));
  if (byId.size !== activeIds.length) return fail(409, "Active version is missing");

  const parts: string[] = [];
  for (const row of ordered) {
    const version = byId.get(Number(row.active_version_id));
    if (!version) return fail(409, "Active version is missing");
    parts.push(await readVersionBody(env, version));
  }
  const body = parts.join("\n\n");

  // The title is optional; the slug never changes — combining is not renaming.
  const title = (input.title ?? "").trim().slice(0, MAX_TITLE_CHARS) || String(survivor.title);
  const createdAt = nowIso();
  const contentHash = await sha256Hex(body);
  const stored = await storeBody(
    env,
    realSlug,
    String(survivor.slug),
    `combine-${contentHash.slice(0, 12)}`,
    body,
  );
  // Nothing has been written yet, so a body that cannot be stored (the 2 MB
  // cap, or R2 unconfigured) simply refuses the request.
  if (!stored.ok) return stored;

  // The absorbed versions' R2 bodies go after the batch, like deleteChapter's.
  const absorbedMarks = absorbedIds.map(() => "?").join(", ");
  const { results: absorbedKeys } = await env.DB.prepare(
    `SELECT r2_key FROM chapter_versions WHERE r2_key IS NOT NULL AND chapter_id IN (${absorbedMarks})`,
  )
    .bind(...absorbedIds)
    .all<{ r2_key: string }>();
  const { results: absorbedArt } = await env.DB.prepare(
    `SELECT r2_key FROM paragraph_illustrations WHERE chapter_id IN (${absorbedMarks})`,
  )
    .bind(...absorbedIds)
    .all<{ r2_key: string }>();

  // Renumber the volume afterwards: the survivor stays, the rest close the gaps.
  // Slugs are stable identifiers (URLs, bookmarks) and are never rewritten.
  const { results: siblings } = await env.DB.prepare(
    `SELECT id, chapter_number FROM chapters
      WHERE work_id = ? AND volume_num = ? AND id NOT IN (${absorbedMarks})
      ORDER BY chapter_number, id`,
  )
    .bind(workId, volumeNum, ...absorbedIds)
    .all<{ id: number; chapter_number: number }>();
  const renumbered = (siblings ?? []).map((row, index) => ({
    id: Number(row.id),
    number: index + 1,
    was: Number(row.chapter_number),
  }));
  const survivorNumber = renumbered.find((row) => row.id === survivorId)?.number ?? Number(survivor.chapter_number);

  const statements: D1PreparedStatement[] = [
    // Survivor: append the combined text as the next version, then activate it.
    env.DB.prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
       SELECT c.id, COALESCE((SELECT MAX(version_num) FROM chapter_versions WHERE chapter_id = c.id), 0) + 1,
              ?, ?, ?, ?, ?, ?, ?, ?
         FROM chapters c WHERE c.id = ?`,
    ).bind(
      contentHash,
      stored.storageMode,
      stored.bodyText,
      stored.r2Key,
      countWords(body),
      "web:combine",
      createdAt,
      crypto.randomUUID(),
      survivorId,
    ),
    env.DB.prepare(
      `UPDATE chapters SET title = ?, active_version_id = (
         SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
       ), updated_at = ? WHERE id = ?`,
    ).bind(title, createdAt, survivorId),
    // Absorbed chapters, with the same cleanup deleteChapter does.
    ...absorbed.flatMap((row) => {
      const absorbedId = Number(row.id);
      return [
        env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ? AND chapter_slug = ?`).bind(
          realSlug,
          String(row.slug),
        ),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE chapter_id = ? AND sync_uid IS NOT NULL`,
        ).bind(createdAt, absorbedId),
        env.DB.prepare(`DELETE FROM bookmarks WHERE chapter_id = ?`).bind(absorbedId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'reading_progress', ? FROM reading_progress WHERE chapter_id = ? AND sync_uid IS NOT NULL`,
        ).bind(createdAt, absorbedId),
        env.DB.prepare(`DELETE FROM reading_progress WHERE chapter_id = ?`).bind(absorbedId),
        env.DB.prepare(`DELETE FROM paragraph_illustrations WHERE chapter_id = ?`).bind(absorbedId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions WHERE chapter_id = ? AND sync_uid IS NOT NULL`,
        ).bind(createdAt, absorbedId),
        env.DB.prepare(`DELETE FROM chapter_versions WHERE chapter_id = ?`).bind(absorbedId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapters', ? FROM chapters WHERE id = ? AND sync_uid IS NOT NULL`,
        ).bind(createdAt, absorbedId),
        env.DB.prepare(`DELETE FROM chapters WHERE id = ?`).bind(absorbedId),
      ];
    }),
    ...renumbered
      .filter((row) => row.was !== row.number)
      .map((row) =>
        env.DB.prepare(`UPDATE chapters SET chapter_number = ?, updated_at = ? WHERE id = ?`).bind(
          row.number,
          createdAt,
          row.id,
        ),
      ),
    env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(createdAt, workId),
  ];
  await env.DB.batch(statements);

  let ftsIndexed = true;
  try {
    await resyncChapterFts(env, survivorId);
  } catch {
    // The combine is committed; a failed reindex must not look like a failed
    // combine. Search catches up on the next edit/import/rollback.
    ftsIndexed = false;
  }
  await recomputeWorkWordCount(env, workId);
  await deleteStoredBodies(env, [
    ...(absorbedKeys ?? []).map((row) => row.r2_key),
    ...(absorbedArt ?? []).map((row) => row.r2_key),
  ]);

  return {
    ok: true,
    chapter: { id: survivorId, slug: String(survivor.slug), title, chapterNumber: survivorNumber },
    combined: ordered.length,
    removed: absorbedIds,
    ftsIndexed,
  };
}

// ---- Web CRUD: works + chapters ---------------------------------------------
//
// Writes are Access-gated at the route, validated here, and go through the same
// storage and immutable-version rules as the CLI:
//   * work slugs are derived server-side (the UI never invents one);
//   * chapter bodies use storeBody() (inline ≤ 80 KB, R2 above that, 2 MB cap);
//   * every write appends a version and marks its source `web:*`;
//   * word counts and FTS are recomputed after each mutation.

const MAX_TITLE_CHARS = 1024;
const MAX_AUTHOR_CHARS = 200;
const MAX_SUMMARY_CHARS = 4000;
const MAX_VOLUME_LABEL_CHARS = 80;
const MAX_TAGS = 24;
const MAX_TAG_CHARS = 64;
/** Long enough for any real chapter-list URL, short enough to bound the column. */
const MAX_SOURCE_URL_CHARS = 2000;
const WORK_KINDS = new Set(["novel", "article", "note"]);
const WORK_STATUSES = new Set(["ongoing", "completed", "oneshot"]);
const WORK_LANGS = new Set(["zh-Hans", "zh-Hant", "ja"]);

type ErrorResult = { ok: false; status: number; message: string };

function fail(status: number, message: string): ErrorResult {
  return { ok: false, status, message };
}

const TAG_SEPARATORS = /[\s,，、;；]+/;
const TAG_DISALLOWED = /[^\p{L}\p{N}\-_]/gu;
const TAG_EDGES = /^[-_]+|[-_]+$/g;
const TAG_LEADING_HASH = /^#+/;
const TAG_SHAPE = `a tag is 1-${MAX_TAG_CHARS} letters, digits, - or _ (spaces and , 、 ; split one entry into several tags)`;

/** One tag with its separators gone: simplified Han, lowercase, alphanumerics only. */
function canonicalTagPiece(piece: string): string {
  // Kana marks the tag as Japanese, so its Han forms stay Japanese: folding
  // 日本の歴史 to simplified would yield a mixed-script word, not a Chinese one.
  const han = hasKana(piece) ? piece : toSimplified(piece);
  return han
    .toLowerCase()
    .replace(TAG_DISALLOWED, "")
    .replace(TAG_EDGES, "")
    .normalize("NFC");
}

/**
 * The one tag shape shared by the browser, work.yaml and the CLI.
 *
 * Canonical, not cosmetic: `tags.name` is matched verbatim, so mixed case,
 * embedded spaces and traditional forms each create a second tag for the same
 * idea. One entry may carry several tags — whitespace and `,` `，` `、` `;` `；`
 * split it — and anything that is not a letter, digit, `-` or `_` is dropped.
 * Combining marks go too, so a stray variation selector cannot hide inside a
 * name: `#Sci-Fi!` yields `sci-fi`, and `sci fi` yields `sci` + `fi`.
 */
export function tagTokens(value: unknown): string[] {
  const text = String(value ?? "").normalize("NFC").trim().replace(TAG_LEADING_HASH, "");
  const tags: string[] = [];
  for (const piece of text.split(TAG_SEPARATORS)) {
    const tag = canonicalTagPiece(piece.replace(TAG_LEADING_HASH, ""));
    if (tag && tag.length <= MAX_TAG_CHARS && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/** The canonical name of exactly one tag, or null when the input is not one. */
export function normalizeTag(value: unknown): string | null {
  const tags = tagTokens(value);
  return tags.length === 1 ? tags[0]! : null;
}

function tagList(value: unknown): { tags: string[] } | ErrorResult {
  if (value === undefined || value === null) return { tags: [] };
  if (!Array.isArray(value)) return fail(400, "tags must be an array of strings");
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return fail(400, "tags must be an array of strings");
    const names = tagTokens(raw);
    if (raw.trim() && !names.length) return fail(400, TAG_SHAPE);
    for (const name of names) if (!tags.includes(name)) tags.push(name);
  }
  if (tags.length > MAX_TAGS) return fail(400, `A work can have at most ${MAX_TAGS} tags`);
  return { tags };
}

function parseLang(value: unknown): { lang: string | null } | ErrorResult {
  if (value === undefined || value === null || value === "") return { lang: null };
  const text = String(value);
  if (!WORK_LANGS.has(text)) return fail(400, "lang must be zh-Hans, zh-Hant, ja or null");
  return { lang: text };
}

function optionalText(value: unknown, max: number, field: string): { text: string | null } | ErrorResult {
  if (value === undefined || value === null) return { text: null };
  const text = String(value).trim();
  if (!text) return { text: null };
  if (text.length > max) return fail(400, `${field} must be ${max} characters or fewer`);
  return { text };
}

function hasError<T extends object>(value: T | ErrorResult): value is ErrorResult {
  return (value as ErrorResult).ok === false;
}

/**
 * A work's source URL is checked when it is saved, not six hours later in the
 * cron: it must be an absolute `http(s)` URL — exactly the two schemes
 * `follow.ts`'s fetcher accepts — or every run against it fails on a typo the
 * reader could have fixed here. Returns the normalized URL, or `url: ""` for
 * "no source", which clears the provenance.
 */
function parseSourceUrl(value: unknown): { url: string } | ErrorResult {
  const text = String(value ?? "").trim();
  if (!text) return { url: "" };
  if (text.length > MAX_SOURCE_URL_CHARS) {
    return fail(400, `sourceUrl must be ${MAX_SOURCE_URL_CHARS} characters or fewer`);
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return fail(400, "sourceUrl must be a full http(s) URL, for example https://site.test/books/1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return fail(400, "sourceUrl must be an http:// or https:// URL");
  }
  return { url: url.toString() };
}

/**
 * First free slug of the `base`, `base-2`, `base-3`, … series.
 *
 * Probed by exact equality instead of `slug LIKE 'base%'`: D1 caps a LIKE
 * pattern at 50 bytes, and a slug derived from a CJK title passes that after
 * ~16 characters, so the prefix scan made create/import/follow/rename fail
 * with an empty-message D1 error. The unique indexes on `works.slug` and
 * `chapters(work_id, slug)` also make the equality probe cheaper than a scan.
 */
async function freeSlug(base: string, isTaken: (candidate: string) => Promise<boolean>): Promise<string> {
  let slug = base;
  for (let n = 2; await isTaken(slug); n += 1) slug = `${base}-${n}`;
  return slug;
}

async function freeWorkSlug(env: Env, base: string): Promise<string> {
  const probe = env.DB.prepare(`SELECT 1 AS hit FROM works WHERE slug = ? LIMIT 1`);
  return freeSlug(base, async (candidate) => Boolean(await probe.bind(candidate).first()));
}

/** `keep` is the chapter's current slug when renaming: reusing it is free. */
async function freeChapterSlug(env: Env, workId: number, base: string, keep?: string): Promise<string> {
  const probe = env.DB.prepare(`SELECT 1 AS hit FROM chapters WHERE work_id = ? AND slug = ? LIMIT 1`);
  return freeSlug(
    base,
    async (candidate) => candidate !== keep && Boolean(await probe.bind(workId, candidate).first()),
  );
}

/** Replace the browser-owned tag set. CLI-declared tags are never removed. */
export async function setWorkTags(env: Env, workSlug: string, tags: string[]): Promise<{ ok: true; tags: string[] } | ErrorResult> {
  const work = await env.DB.prepare(`SELECT id FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(workSlug)
    .first<{ id: number }>();
  if (!work) return fail(404, "Work not found");
  const workId = Number(work.id);
  let names: string[] = [];
  for (const raw of tags) {
    const parsed = tagTokens(raw);
    if (String(raw ?? "").trim() && !parsed.length) return fail(400, TAG_SHAPE);
    for (const name of parsed) if (!names.includes(name)) names.push(name);
  }
  // An alias typed here is the canonical tag, never a second tag beside it.
  names = await resolveTagNames(env, names);
  if (names.length > MAX_TAGS) return fail(400, `A work can have at most ${MAX_TAGS} tags`);
  const inNames = `(SELECT id FROM tags WHERE name IN (${names.map(() => "?").join(",") || "NULL"}))`;

  const statements = [
    ...names.map((name) => env.DB.prepare(`INSERT OR IGNORE INTO tags (name, category) VALUES (?, 'general')`).bind(name)),
    env.DB.prepare(`UPDATE work_tags SET from_web = 0 WHERE work_id = ? AND tag_id NOT IN ${inNames}`).bind(workId, ...names),
  ];
  if (names.length) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_web)
         SELECT w.id, t.id, 1 FROM works w, tags t WHERE w.id = ? AND t.name IN (${names.map(() => "?").join(",")})`,
      ).bind(workId, ...names),
      env.DB.prepare(`UPDATE work_tags SET from_web = 1 WHERE work_id = ? AND tag_id IN ${inNames}`).bind(workId, ...names),
    );
  }
  statements.push(
    env.DB.prepare(`DELETE FROM work_tags WHERE work_id = ? AND from_cli = 0 AND from_web = 0`).bind(workId),
  );
  await env.DB.batch(statements);

  const { results } = await env.DB.prepare(
    `SELECT t.name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE wt.work_id = ? ORDER BY t.name`,
  )
    .bind(workId)
    .all<{ name: string }>();
  return { ok: true, tags: (results ?? []).map((row) => String(row.name)) };
}

export interface CreateWorkInput {
  title: string;
  author?: string | null;
  kind?: string;
  status?: string;
  summary?: string | null;
  lang?: string | null;
  tags?: string[];
  /** Where the work came from, so the follow cron can revisit it. */
  sourceUrl?: string | null;
  chapter?: { title?: string; body: string };
}

export async function createWork(
  env: Env,
  input: CreateWorkInput,
): Promise<
  | { ok: true; work: { id: number; slug: string; title: string }; chapter: { id: number; slug: string; title: string } | null }
  | ErrorResult
> {
  const title = String(input.title ?? "").trim();
  if (!title) return fail(400, "title is required");
  if (title.length > MAX_TITLE_CHARS) return fail(400, `title must be ${MAX_TITLE_CHARS} characters or fewer`);

  const kind = String(input.kind ?? "novel");
  if (!WORK_KINDS.has(kind)) return fail(400, "kind must be novel, article or note");
  const status = input.status == null ? "completed" : String(input.status);
  if (!WORK_STATUSES.has(status)) return fail(400, "status must be ongoing, completed or oneshot");

  const author = optionalText(input.author, MAX_AUTHOR_CHARS, "author");
  if (hasError(author)) return author;
  const summary = optionalText(input.summary, MAX_SUMMARY_CHARS, "summary");
  if (hasError(summary)) return summary;
  const langResult = parseLang(input.lang);
  if (hasError(langResult)) return langResult;
  const tags = tagList(input.tags);
  if (hasError(tags)) return tags;
  const source = parseSourceUrl(input.sourceUrl ?? null);
  if (hasError(source)) return source;

  const base = slugify(title, { fallback: "work" });
  const slug = await freeWorkSlug(env, base);
  const now = nowIso();

  const inserted = await env.DB.prepare(
    `INSERT INTO works (slug, title, author, kind, status, summary, lang, origin, word_count_total, source_url, source_adapter, created_at, updated_at, sync_uid)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'web', 0, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      slug,
      title,
      author.text,
      kind,
      status,
      summary.text,
      langResult.lang,
      source.url || null,
      source.url ? sourceAdapterFor(source.url) : null,
      now,
      now,
      crypto.randomUUID(),
    )
    .first<{ id: number }>();
  const workId = Number(inserted?.id ?? 0);

  if (tags.tags.length) {
    const applied = await setWorkTags(env, slug, tags.tags);
    if (!applied.ok) {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'works', ? FROM works WHERE id = ? AND sync_uid IS NOT NULL`,
        ).bind(nowIso(), workId),
        env.DB.prepare(`DELETE FROM works WHERE id = ?`).bind(workId),
      ]);
      return applied;
    }
  }

  let chapter: { id: number; slug: string; title: string } | null = null;
  if (input.chapter && typeof input.chapter.body === "string" && input.chapter.body.trim()) {
    const added = await addChapter(env, slug, {
      title: input.chapter.title || "Chapter 1",
      body: input.chapter.body,
    });
    if (!added.ok) {
      // Cascade removes the chapter/version rows, but FTS is a virtual table
      // without foreign keys, so clear its rows explicitly; tombstones are
      // recorded for every syncable child before the cascade runs.
      const ts = nowIso();
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ?`).bind(slug),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE work_id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'reading_progress', ? FROM reading_progress WHERE work_id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions
            WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?) AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapters', ? FROM chapters WHERE work_id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'works', ? FROM works WHERE id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(`DELETE FROM works WHERE id = ?`).bind(workId),
      ]);
      return added;
    }
    chapter = { id: added.chapter.id, slug: added.chapter.slug, title: added.chapter.title };
  }

  return { ok: true, work: { id: workId, slug, title }, chapter };
}

export interface UpdateWorkInput {
  /** The work's URL/DB identity. Renaming re-keys the FTS rows with it; stored R2 objects keep their existing keys (every read goes through the stored `r2_key`). */
  slug?: string;
  title?: string;
  author?: string | null;
  kind?: string;
  status?: string;
  summary?: string | null;
  lang?: string | null;
  tags?: string[];
  /**
   * The page the follow cron revisits (`works.source_url`), stored together
   * with the adapter derived from it. Empty or null clears both.
   */
  sourceUrl?: string | null;
}

export async function updateWork(
  env: Env,
  slug: string,
  patch: UpdateWorkInput,
): Promise<{ ok: true; slug: string; updatedAt: string } | ErrorResult> {
  const work = await env.DB.prepare(`SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(slug)
    .first<{ id: number; slug: string }>();
  if (!work) return fail(404, "Work not found");

  const sets: string[] = [];
  const binds: unknown[] = [];
  const oldSlug = String(work.slug);
  let newSlug = oldSlug;
  if (patch.slug !== undefined) {
    const rawSlug = String(patch.slug).trim();
    if (!rawSlug) return fail(400, "slug cannot be empty");
    // The server owns slug shape (the same slugify() that derives a slug from
    // a title at creation), so a typed slug is normalised, never trusted raw.
    newSlug = slugify(rawSlug, { fallback: "work" });
    if (newSlug !== oldSlug) {
      const clash = await env.DB.prepare(`SELECT 1 AS hit FROM works WHERE slug = ? AND id <> ? LIMIT 1`)
        .bind(newSlug, Number(work.id))
        .first();
      if (clash) return fail(409, "slug is already in use");
      sets.push("slug = ?");
      binds.push(newSlug);
    }
  }
  if (patch.title !== undefined) {
    const title = String(patch.title).trim();
    if (!title) return fail(400, "title cannot be empty");
    if (title.length > MAX_TITLE_CHARS) return fail(400, `title must be ${MAX_TITLE_CHARS} characters or fewer`);
    sets.push("title = ?");
    binds.push(title);
  }
  if (patch.author !== undefined) {
    const author = optionalText(patch.author, MAX_AUTHOR_CHARS, "author");
    if (hasError(author)) return author;
    sets.push("author = ?");
    binds.push(author.text);
  }
  if (patch.summary !== undefined) {
    const summary = optionalText(patch.summary, MAX_SUMMARY_CHARS, "summary");
    if (hasError(summary)) return summary;
    sets.push("summary = ?");
    binds.push(summary.text);
  }
  if (patch.kind !== undefined) {
    if (!WORK_KINDS.has(String(patch.kind))) return fail(400, "kind must be novel, article or note");
    sets.push("kind = ?");
    binds.push(String(patch.kind));
  }
  if (patch.status !== undefined) {
    if (!WORK_STATUSES.has(String(patch.status))) return fail(400, "status must be ongoing, completed or oneshot");
    sets.push("status = ?");
    binds.push(String(patch.status));
  }
  if (patch.lang !== undefined) {
    const lang = parseLang(patch.lang);
    if (hasError(lang)) return lang;
    sets.push("lang = ?");
    binds.push(lang.lang);
  }
  if (patch.sourceUrl !== undefined) {
    // The adapter is derived here rather than typed by the reader: it is what
    // the follow cron selects on, and a wrong one means either a work that is
    // never re-checked or one re-checked by an adapter that cannot read it.
    // Clearing the URL clears the adapter with it, so no row can claim an
    // adapter for a source it no longer has.
    const source = parseSourceUrl(patch.sourceUrl);
    if (hasError(source)) return source;
    if (!source.url) {
      sets.push("source_url = NULL", "source_adapter = NULL");
    } else {
      sets.push("source_url = ?", "source_adapter = ?");
      binds.push(source.url, sourceAdapterFor(source.url));
    }
  }

  const updatedAt = nowIso();
  const statements: D1PreparedStatement[] = [];
  if (sets.length) {
    statements.push(
      env.DB.prepare(`UPDATE works SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
        .bind(...binds, updatedAt, Number(work.id)),
    );
  }
  if (newSlug !== oldSlug) {
    // Search joins on the fts row's denormalised work_slug, so the rename has
    // to move those rows too or the work vanishes from search. Everything else
    // keys on works.id, and R2 objects are read through their stored r2_key,
    // so neither needs moving.
    statements.push(
      env.DB.prepare(`UPDATE chapters_fts SET work_slug = ? WHERE work_slug = ?`).bind(newSlug, oldSlug),
    );
  }
  if (statements.length) await env.DB.batch(statements);

  if (patch.tags !== undefined) {
    const tags = tagList(patch.tags);
    if (hasError(tags)) return tags;
    const applied = await setWorkTags(env, newSlug, tags.tags);
    if (!applied.ok) return applied;
  }

  return { ok: true, slug: newSlug, updatedAt };
}

/**
 * Generate (or regenerate) a work's procedural cover and store it in R2.
 *
 * Deliberately not part of `updateWork`: a cover is media, and rolling a new one
 * must not ride along with every metadata save. It also leaves `updated_at`
 * alone, so regenerating art never reshuffles "Recently updated".
 *
 * The previous object is deleted only when it is itself a generated cover —
 * a real cover file staged by the CLI is never removed from the bucket.
 */
export async function generateWorkCover(
  env: Env,
  slug: string,
  options: { seed?: string } = {},
): Promise<{ ok: true; slug: string; coverUrl: string; seed: string } | ErrorResult> {
  const work = await env.DB.prepare(
    `SELECT id, slug, title, author, kind, cover_r2_key FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(slug)
    .first<{ id: number; slug: string; title: string; author: string | null; kind: string; cover_r2_key: string | null }>();
  if (!work) return fail(404, "Work not found");
  if (!env.MEDIA_BUCKET) return fail(503, "Cover generation needs an R2 bucket (MEDIA_BUCKET)");

  const seed = options.seed ?? randomCoverSeed();
  const svg = renderCoverSvg(await coverBytes(seed), {
    title: work.title,
    author: work.author,
    kind: work.kind,
  });
  const key = coverKey(work.slug);
  await env.MEDIA_BUCKET.put(key, svg, { httpMetadata: { contentType: "image/svg+xml" } });
  await env.DB.prepare(`UPDATE works SET cover_r2_key = ? WHERE id = ?`).bind(key, work.id).run();

  const previous = work.cover_r2_key;
  if (isGeneratedCover(previous) && previous !== key) await deleteStoredBodies(env, [previous]);

  return { ok: true, slug: work.slug, coverUrl: `/api/media/${encodeKey(key)}`, seed };
}

/**
 * The review step before painting: auto-drafts and saves a summary when the
 * work has none — no consent question, because the reader reviews the prompt
 * itself before anything is painted — then builds the prompt with the reader's
 * scene options folded in. `redraft` re-summarizes a work that already has a
 * summary. A failed draft degrades to a title-only prompt with a warning
 * rather than blocking the paint; a failed *redraft* keeps the stored summary.
 */
export async function prepareWorkAiCover(
  env: Env,
  slug: string,
  options: ArtOptions = {},
  redraft = false,
): Promise<{ ok: true; slug: string; prompt: string; summary: string | null; summarized: boolean; warning: string | null } | ErrorResult> {
  const work = await env.DB.prepare(`SELECT slug, title, summary FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(slug)
    .first<{ slug: string; title: string; summary: string | null }>();
  if (!work) return fail(404, "Work not found");

  let summary = work.summary?.trim() ? work.summary : null;
  let summarized = false;
  let warning: string | null = null;
  if (!summary || redraft) {
    try {
      const suggestion = await suggestForWork(env, slug);
      const saved = await updateWork(env, slug, { summary: suggestion.summary });
      if (!saved.ok) return saved;
      summary = suggestion.summary;
      summarized = true;
    } catch (err) {
      if (!(err instanceof AiAssistError)) throw err;
      warning = err.message;
    }
  }
  return { ok: true, slug, prompt: coverPrompt({ title: work.title, summary }, options), summary, summarized, warning };
}

/**
 * Works that still lack an AI cover: no cover at all, or only the procedural
 * art. A user-supplied cover (`media/…`) is a deliberate choice and is never
 * offered for replacement. Oldest first, so a bulk run is resumable.
 */
export async function listWorksMissingAiCover(
  env: Env,
): Promise<{ ok: true; total: number; works: { slug: string; title: string }[] }> {
  const { results } = await env.DB.prepare(
    `SELECT slug, title FROM works
      WHERE archived_at IS NULL
        AND (cover_r2_key IS NULL
             OR (cover_r2_key LIKE 'covers/%' AND cover_r2_key NOT LIKE 'covers/%/ai-%'))
      ORDER BY id ASC`,
  ).all<{ slug: string; title: string }>();
  const works = (results ?? []).map((row) => ({ slug: String(row.slug), title: String(row.title) }));
  return { ok: true, total: works.length, works };
}

/**
 * Works missing a summary, tags, or both, with which half is missing. A bulk
 * AI run fills only the missing half, so nothing a reader wrote is overwritten.
 */
export async function listWorksMissingSummaryOrTags(
  env: Env,
): Promise<{ ok: true; total: number; works: { slug: string; title: string; needsSummary: boolean; needsTags: boolean }[] }> {
  const { results } = await env.DB.prepare(
    `SELECT w.slug, w.title,
            (w.summary IS NULL OR TRIM(w.summary) = '') AS needs_summary,
            NOT EXISTS (SELECT 1 FROM work_tags wt WHERE wt.work_id = w.id) AS needs_tags
       FROM works w
      WHERE w.archived_at IS NULL
        AND ((w.summary IS NULL OR TRIM(w.summary) = '')
             OR NOT EXISTS (SELECT 1 FROM work_tags wt WHERE wt.work_id = w.id))
      ORDER BY w.id ASC`,
  ).all<{ slug: string; title: string; needs_summary: number; needs_tags: number }>();
  const works = (results ?? []).map((row) => ({
    slug: String(row.slug),
    title: String(row.title),
    needsSummary: Number(row.needs_summary) === 1,
    needsTags: Number(row.needs_tags) === 1,
  }));
  return { ok: true, total: works.length, works };
}

/** A chapter shorter than this many characters is treated as invalid. */
export const MIN_CHAPTER_CHARS = 1000;
/** Short chapters are listed this many per page, so each can be previewed. */
export const SHORT_CHAPTERS_PAGE = 50;
/** One bulk delete removes at most this many chapters. */
export const MAX_BULK_DELETE = 200;

export interface ShortChapter {
  id: number;
  slug: string;
  title: string;
  chapterNumber: number;
  volumeNum: number;
  chars: number;
  /** The start of the body, for a quick look before deleting. */
  preview: string;
}

/**
 * Active chapters shorter than `minChars` characters (trimmed length of the
 * active version), one page at a time, grouped by work. `totalChapters` and
 * `totalWorks` count everything, not just the page. Bodies over the inline
 * limit live in R2, so only inline versions can be short. Read-only: deleting
 * is the reader's explicit follow-up.
 */
export async function listWorksWithShortChapters(
  env: Env,
  minChars: number = MIN_CHAPTER_CHARS,
  limit: number = SHORT_CHAPTERS_PAGE,
  offset = 0,
): Promise<{
  ok: true;
  minChars: number;
  limit: number;
  offset: number;
  totalWorks: number;
  totalChapters: number;
  works: { slug: string; title: string; chapters: ShortChapter[] }[];
}> {
  const from = `FROM chapters c
       JOIN works w ON w.id = c.work_id
       JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE w.archived_at IS NULL AND c.archived_at IS NULL
        AND cv.storage_mode = 'inline'
        AND LENGTH(TRIM(COALESCE(cv.body_text, ''))) < ?`;
  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS chapters, COUNT(DISTINCT w.id) AS works ${from}`,
  )
    .bind(minChars)
    .first<{ chapters: number; works: number }>();
  const { results } = await env.DB.prepare(
    `SELECT w.slug AS work_slug, w.title AS work_title,
            c.id, c.slug, c.title, c.chapter_number, c.volume_num,
            LENGTH(TRIM(cv.body_text)) AS chars,
            SUBSTR(TRIM(cv.body_text), 1, 160) AS preview
       ${from}
      ORDER BY w.id ASC, c.volume_num ASC, c.chapter_number ASC, c.id ASC
      LIMIT ? OFFSET ?`,
  )
    .bind(minChars, limit, offset)
    .all<{
      work_slug: string;
      work_title: string;
      id: number;
      slug: string;
      title: string;
      chapter_number: number;
      volume_num: number;
      chars: number;
      preview: string | null;
    }>();
  const byWork = new Map<string, { slug: string; title: string; chapters: ShortChapter[] }>();
  for (const row of results ?? []) {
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

/**
 * Delete several chapters of one work. Every id must belong to the work, or
 * nothing is deleted. Each goes through `deleteChapter`, so numbering,
 * bookmarks, search rows and stored bodies are handled exactly as for one.
 */
export async function deleteChapters(
  env: Env,
  workSlug: string,
  ids: number[],
): Promise<{ ok: true; deleted: number } | ErrorResult> {
  const unique = [...new Set(ids)];
  if (!unique.length) return fail(400, "No chapters selected");
  if (unique.some((id) => !Number.isInteger(id) || id <= 0)) return fail(400, "Invalid chapter id");
  if (unique.length > MAX_BULK_DELETE) return fail(400, `Delete at most ${MAX_BULK_DELETE} chapters at once`);
  const placeholders = unique.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT c.id FROM chapters c JOIN works w ON w.id = c.work_id WHERE w.slug = ? AND c.id IN (${placeholders})`,
  )
    .bind(workSlug, ...unique)
    .all<{ id: number }>();
  if ((results ?? []).length !== unique.length) return fail(404, "Chapter not found in this work");
  let deleted = 0;
  for (const id of unique) {
    const result = await deleteChapter(env, id);
    if (!result.ok) return result;
    deleted++;
  }
  return { ok: true, deleted };
}

/** A work keeps at most this many painted candidates; older ones are deleted. */
export const MAX_AI_COVER_CANDIDATES = 10;

/** `covers/{slug}/ai-{version}.svg` — every candidate keeps its own object. */
function coverCandidateKey(slug: string, version: string): string {
  return `${COVER_KEY_PREFIX}${slug}/ai-${version}.svg`;
}

function coverCandidateVersion(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1).replace(/^ai-/, "").replace(/\.svg$/, "");
}

function coverCandidateUrl(key: string): string {
  return `/api/media/${encodeKey(key)}`;
}

/**
 * Delete every candidate beyond the ten newest, rows and R2 objects together.
 * Runs after each paint, so the bucket cannot grow with discarded prompts.
 */
async function pruneWorkCovers(env: Env, workId: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM work_covers WHERE work_id = ?
      ORDER BY id DESC LIMIT -1 OFFSET ?`,
  )
    .bind(workId, MAX_AI_COVER_CANDIDATES)
    .all<{ id: number; r2_key: string }>();
  const stale = results ?? [];
  if (!stale.length) return;
  await env.DB.batch(stale.map((row) => env.DB.prepare(`DELETE FROM work_covers WHERE id = ?`).bind(Number(row.id))));
  await deleteStoredBodies(env, stale.map((row) => String(row.r2_key)));
}

/**
 * Paint a *candidate* cover with Workers AI. Opt-in only (the work page's AI
 * cover button); never runs on import.
 *
 * A paint must not replace the cover the reader already has: the model's image
 * is wrapped in a bare SVG under its own `covers/{slug}/ai-<version>.svg` key,
 * recorded in `work_covers`, and returned. `saveWorkAiCover` is the explicit
 * promotion; until then `works.cover_r2_key` is untouched, as is `updated_at`.
 * The oldest candidate falls off once ten exist. Model failures throw
 * `AiAssistError` for the route to answer; nothing is written before the image
 * validates.
 */
export async function generateWorkAiCover(
  env: Env,
  slug: string,
  promptOverride?: string,
): Promise<
  | { ok: true; slug: string; candidate: { id: number; coverUrl: string; version: string } }
  | ErrorResult
> {
  const work = await env.DB.prepare(
    `SELECT id, slug, title, author, kind, summary FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(slug)
    .first<{ id: number; slug: string; title: string; author: string | null; kind: string; summary: string | null }>();
  if (!work) return fail(404, "Work not found");
  if (!env.MEDIA_BUCKET) return fail(503, "Cover generation needs an R2 bucket (MEDIA_BUCKET)");

  const { image, mime } = await generateAiCoverImage(env, work, promptOverride);
  const version = randomCoverSeed();
  const svg = renderAiCoverSvg(image, mime, work.title);
  const key = coverCandidateKey(String(work.slug), version);
  await env.MEDIA_BUCKET.put(key, svg, { httpMetadata: { contentType: "image/svg+xml" } });

  const inserted = await env.DB.prepare(
    `INSERT INTO work_covers (work_id, r2_key, created_at) VALUES (?, ?, ?) RETURNING id`,
  )
    .bind(Number(work.id), key, nowIso())
    .first<{ id: number }>();
  await pruneWorkCovers(env, Number(work.id));

  return {
    ok: true,
    slug: String(work.slug),
    candidate: { id: Number(inserted?.id ?? 0), coverUrl: coverCandidateUrl(key), version },
  };
}

export interface WorkAiCover {
  id: number;
  coverUrl: string;
  version: string;
  createdAt: string;
}

/** The painted candidates still waiting for a decision, newest first. */
export async function listWorkAiCovers(
  env: Env,
  slug: string,
): Promise<{ ok: true; slug: string; savedCoverUrl: string | null; candidates: WorkAiCover[] } | ErrorResult> {
  const work = await env.DB.prepare(
    `SELECT id, slug, cover_r2_key FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(slug)
    .first<{ id: number; slug: string; cover_r2_key: string | null }>();
  if (!work) return fail(404, "Work not found");

  const { results } = await env.DB.prepare(
    `SELECT id, r2_key, created_at FROM work_covers WHERE work_id = ? ORDER BY id DESC`,
  )
    .bind(Number(work.id))
    .all<{ id: number; r2_key: string; created_at: string }>();
  return {
    ok: true,
    slug: String(work.slug),
    savedCoverUrl: work.cover_r2_key ? coverCandidateUrl(String(work.cover_r2_key)) : null,
    candidates: (results ?? []).map((row) => ({
      id: Number(row.id),
      coverUrl: coverCandidateUrl(String(row.r2_key)),
      version: coverCandidateVersion(String(row.r2_key)),
      createdAt: String(row.created_at),
    })),
  };
}

/**
 * Promote one painted candidate to the work's cover.
 *
 * The candidate object is already in R2, so promotion is a pointer update: the
 * row becomes `works.cover_r2_key` and its `work_covers` entry is removed. A
 * previous generated cover is deleted only if it is not the candidate itself;
 * a user-supplied `media/…` object is never removed. `updated_at` stays put.
 */
export async function saveWorkAiCover(
  env: Env,
  slug: string,
  candidateId: number,
): Promise<{ ok: true; slug: string; coverUrl: string; version: string } | ErrorResult> {
  const work = await env.DB.prepare(
    `SELECT id, slug, cover_r2_key FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(slug)
    .first<{ id: number; slug: string; cover_r2_key: string | null }>();
  if (!work) return fail(404, "Work not found");

  const candidate = await env.DB.prepare(
    `SELECT id, r2_key FROM work_covers WHERE id = ? AND work_id = ?`,
  )
    .bind(candidateId, Number(work.id))
    .first<{ id: number; r2_key: string }>();
  if (!candidate) return fail(404, "Cover candidate not found");

  const key = String(candidate.r2_key);
  await env.DB.batch([
    env.DB.prepare(`UPDATE works SET cover_r2_key = ? WHERE id = ?`).bind(key, Number(work.id)),
    env.DB.prepare(`DELETE FROM work_covers WHERE id = ?`).bind(Number(candidate.id)),
  ]);

  const previous = work.cover_r2_key;
  if (isGeneratedCover(previous) && previous !== key) await deleteStoredBodies(env, [previous]);

  return {
    ok: true,
    slug: String(work.slug),
    coverUrl: coverCandidateUrl(key),
    version: coverCandidateVersion(key),
  };
}

/**
 * A photo painted for one paragraph, as the reader consumes it: the DOM block
 * index it sits under, the authenticated media URL, and the exact prompt it was
 * painted from.
 */
export interface ParagraphIllustration {
  paragraphIndex: number;
  url: string;
  prompt: string;
  createdAt: string;
  updatedAt: string;
}

/** R2 prefix for painted paragraph art. Covers live under `covers/`. */
export const ILLUSTRATION_KEY_PREFIX = "illustrations/";

function illustrationKey(workSlug: string, chapterSlug: string, paragraphIndex: number, mime: string): string {
  const ext = mime === "image/png" ? "png" : "jpg";
  return `${ILLUSTRATION_KEY_PREFIX}${workSlug}/${chapterSlug}/${paragraphIndex}-${randomCoverSeed()}.${ext}`;
}

function illustrationFromRow(row: Record<string, unknown>): ParagraphIllustration {
  return {
    paragraphIndex: Number(row.paragraph_index),
    url: `/api/media/${encodeKey(String(row.r2_key))}`,
    prompt: String(row.prompt ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

/** Every illustration on one chapter, in reading order. */
export async function listChapterIllustrations(env: Env, chapterId: number): Promise<ParagraphIllustration[]> {
  const { results } = await env.DB.prepare(
    `SELECT paragraph_index, r2_key, prompt, created_at, updated_at
       FROM paragraph_illustrations WHERE chapter_id = ? ORDER BY paragraph_index ASC`,
  )
    .bind(chapterId)
    .all<Record<string, unknown>>();
  return (results ?? []).map(illustrationFromRow);
}

interface IllustrationSource {
  workSlug: string;
  workTitle: string;
  chapterSlug: string;
  paragraphIndex: number;
  paragraph: string;
  context: string | null;
}

/**
 * Resolve what the model will be told about `paragraphIndex`, from the chapter's
 * active version rather than the request body.
 *
 * The paragraph text and its lead-in come from the same markdown-lite parser the
 * reader renders (`parseBlocks`), so the index a tap produced is the index this
 * reads. A request cannot smuggle arbitrary text in as "the paragraph": it can
 * only choose a block, and only a block that actually holds text.
 */
async function illustrationSource(
  env: Env,
  chapterId: number,
  paragraphIndex: number,
): Promise<IllustrationSource | ErrorResult> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.slug, c.active_version_id, w.slug AS work_slug, w.title AS work_title,
            cv.version_num, cv.content_hash, cv.storage_mode, cv.body_text, cv.r2_key, cv.word_count,
            cv.source_filename, cv.created_at
       FROM chapters c
       JOIN works w ON w.id = c.work_id
       LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE c.id = ? AND c.archived_at IS NULL AND w.archived_at IS NULL`,
  )
    .bind(chapterId)
    .first<Record<string, unknown>>();
  if (!row) return fail(404, "Chapter not found");
  if (row.active_version_id == null) return fail(409, "Chapter has no active version");
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return fail(400, "paragraphIndex must be a non-negative integer");
  }

  const version: VersionRow = {
    id: Number(row.active_version_id),
    chapter_id: chapterId,
    version_num: Number(row.version_num),
    content_hash: String(row.content_hash),
    storage_mode: row.storage_mode as "inline" | "r2",
    body_text: (row.body_text as string | null) ?? null,
    r2_key: (row.r2_key as string | null) ?? null,
    word_count: Number(row.word_count ?? 0),
    source_filename: String(row.source_filename ?? ""),
    created_at: String(row.created_at ?? ""),
  };
  const body = await readVersionBody(env, version);
  const blocks = parseBlocks(body);
  const block = blocks[paragraphIndex];
  if (!block) return fail(400, "paragraphIndex is past the end of the chapter");
  const paragraph = (block.text ?? "").trim();
  if (!paragraph) return fail(400, "That block has no text to illustrate");
  const context = blocks
    .slice(0, paragraphIndex)
    .map((b) => (b.text ?? "").trim())
    .filter(Boolean)
    .join(" ") || null;

  return {
    workSlug: String(row.work_slug),
    workTitle: String(row.work_title),
    chapterSlug: String(row.slug),
    paragraphIndex,
    paragraph,
    context,
  };
}

/**
 * The review step before painting a paragraph: the prompt the reader will see
 * and may edit. Nothing is written; the index is validated against the real
 * chapter so the sheet can never prepare a prompt for a block that does not
 * exist. The reader's art directives (style, mood, era, race, people, scene)
 * fold into the prompt exactly as they do for a cover. `prompt` in the body is
 * the reader's own text (a reopened sheet sends the stored prompt back);
 * without it the prompt is built from the paragraph and those directives.
 */
export async function prepareParagraphIllustration(
  env: Env,
  chapterId: number,
  input: { paragraphIndex: number; prompt?: string; options?: ArtOptions },
): Promise<{ ok: true; prompt: string } | ErrorResult> {
  const source = await illustrationSource(env, chapterId, input.paragraphIndex);
  if ("ok" in source) return source;
  const override = (input.prompt ?? "").trim();
  if (override.length > PARAGRAPH_PROMPT_CHARS) {
    return fail(400, `prompt must be ${PARAGRAPH_PROMPT_CHARS} characters or fewer`);
  }
  const prompt = override || paragraphPrompt({ title: source.workTitle }, source.paragraph, source.context, input.options);
  if (!prompt) return fail(400, "prompt cannot be empty");
  return { ok: true, prompt };
}

/**
 * Paint one paragraph's photo and store it under `illustrations/`.
 *
 * One row per (chapter, paragraph): repainting replaces the row and points it at
 * a fresh object whose name carries a random suffix, so a browser holding the
 * old URL never renders the new bytes from cache. The replaced object is deleted
 * after the row moves. `updated_at` on the work stays put, like every other piece
 * of art. Model failures throw `AiAssistError` for the route to answer, and
 * nothing is written before the image validates.
 */
export async function generateParagraphIllustration(
  env: Env,
  chapterId: number,
  input: { paragraphIndex: number; prompt?: string; options?: ArtOptions },
): Promise<{ ok: true; illustration: ParagraphIllustration } | ErrorResult> {
  const source = await illustrationSource(env, chapterId, input.paragraphIndex);
  if ("ok" in source) return source;
  if (!env.MEDIA_BUCKET) return fail(503, "Paragraph illustrations need an R2 bucket (MEDIA_BUCKET)");

  const override = (input.prompt ?? "").trim();
  if (override.length > PARAGRAPH_PROMPT_CHARS) {
    return fail(400, `prompt must be ${PARAGRAPH_PROMPT_CHARS} characters or fewer`);
  }
  const prompt = override || paragraphPrompt({ title: source.workTitle }, source.paragraph, source.context, input.options);

  const { image, mime } = await generateAiImage(env, prompt, {
    label: "this paragraph",
    remedy:
      "The chapter text is untouched; the neighbouring paragraphs can still be illustrated.",
  });
  const bytes = Uint8Array.from(atob(image), (ch) => ch.charCodeAt(0));
  const key = illustrationKey(source.workSlug, source.chapterSlug, source.paragraphIndex, mime);
  await env.MEDIA_BUCKET.put(key, bytes, { httpMetadata: { contentType: mime } });

  const existing = await env.DB.prepare(
    `SELECT r2_key, created_at FROM paragraph_illustrations WHERE chapter_id = ? AND paragraph_index = ?`,
  )
    .bind(chapterId, source.paragraphIndex)
    .first<{ r2_key: string; created_at: string }>();
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO paragraph_illustrations (chapter_id, paragraph_index, r2_key, prompt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id, paragraph_index) DO UPDATE SET
       r2_key = excluded.r2_key,
       prompt = excluded.prompt,
       updated_at = excluded.updated_at`,
  )
    .bind(chapterId, source.paragraphIndex, key, prompt, existing?.created_at ?? now, now)
    .run();

  if (existing?.r2_key && existing.r2_key !== key) await deleteStoredBodies(env, [existing.r2_key]);

  return {
    ok: true,
    illustration: {
      paragraphIndex: source.paragraphIndex,
      url: `/api/media/${encodeKey(key)}`,
      prompt,
      createdAt: existing?.created_at ?? now,
      updatedAt: now,
    },
  };
}

/** Remove one paragraph's photo: the row first, then the object. */
export async function deleteParagraphIllustration(
  env: Env,
  chapterId: number,
  paragraphIndex: number,
): Promise<{ ok: true; paragraphIndex: number } | ErrorResult> {
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return fail(400, "paragraphIndex must be a non-negative integer");
  }
  const existing = await env.DB.prepare(
    `SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ? AND paragraph_index = ?`,
  )
    .bind(chapterId, paragraphIndex)
    .first<{ r2_key: string }>();
  if (!existing) return fail(404, "No illustration at that paragraph");
  await env.DB.prepare(`DELETE FROM paragraph_illustrations WHERE chapter_id = ? AND paragraph_index = ?`)
    .bind(chapterId, paragraphIndex)
    .run();
  await deleteStoredBodies(env, [existing.r2_key]);
  return { ok: true, paragraphIndex };
}

/** Import generates a cover when the work has none, but never at the import's cost. */
async function attachGeneratedCover(env: Env, slug: string): Promise<boolean> {  if (!env.MEDIA_BUCKET) return false;
  try {
    return (await generateWorkCover(env, slug)).ok;
  } catch {
    return false;
  }
}

/** Best-effort removal of R2 bodies after the D1 rows are gone. */
async function deleteStoredBodies(env: Env, keys: (string | null)[]): Promise<void> {
  if (!env.MEDIA_BUCKET) return;
  const unique = [...new Set(keys.filter((key): key is string => Boolean(key)))];
  await Promise.all(unique.map((key) => env.MEDIA_BUCKET!.delete(key).catch(() => {})));
}

/** Permanently delete a work and everything that hangs off it. */
export async function deleteWork(env: Env, slug: string): Promise<{ ok: true; slug: string } | ErrorResult> {
  const work = await env.DB.prepare(`SELECT id, slug, cover_r2_key FROM works WHERE slug = ?`)
    .bind(slug)
    .first<{ id: number; slug: string; cover_r2_key: string | null }>();
  if (!work) return fail(404, "Work not found");

  const workId = Number(work.id);
  const { results } = await env.DB.prepare(
    `SELECT cv.r2_key FROM chapter_versions cv
       JOIN chapters c ON c.id = cv.chapter_id
      WHERE c.work_id = ? AND cv.r2_key IS NOT NULL`,
  )
    .bind(workId)
    .all<{ r2_key: string }>();
  const candidates = await env.DB.prepare(`SELECT r2_key FROM work_covers WHERE work_id = ?`)
    .bind(workId)
    .all<{ r2_key: string }>();
  const { results: artRows } = await env.DB.prepare(
    `SELECT pi.r2_key FROM paragraph_illustrations pi
       JOIN chapters c ON c.id = pi.chapter_id
      WHERE c.work_id = ?`,
  )
    .bind(workId)
    .all<{ r2_key: string }>();

  const now = nowIso();
  await env.DB.batch([
    // FTS is a virtual table: no foreign keys and no cascades.
    env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ?`).bind(String(work.slug)),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE work_id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, workId),
    env.DB.prepare(`DELETE FROM bookmarks WHERE work_id = ?`).bind(workId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'reading_progress', ? FROM reading_progress WHERE work_id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, workId),
    env.DB.prepare(`DELETE FROM reading_progress WHERE work_id = ?`).bind(workId),
    env.DB.prepare(
      `DELETE FROM paragraph_illustrations WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)`,
    ).bind(workId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions
        WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?) AND sync_uid IS NOT NULL`,
    ).bind(now, workId),
    env.DB.prepare(`DELETE FROM chapter_versions WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?)`).bind(workId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'chapters', ? FROM chapters WHERE work_id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, workId),
    env.DB.prepare(`DELETE FROM chapters WHERE work_id = ?`).bind(workId),
    env.DB.prepare(`DELETE FROM collection_works WHERE work_id = ?`).bind(workId),
    env.DB.prepare(`DELETE FROM work_tags WHERE work_id = ?`).bind(workId),
    env.DB.prepare(`DELETE FROM work_covers WHERE work_id = ?`).bind(workId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'works', ? FROM works WHERE id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, workId),
    env.DB.prepare(`DELETE FROM works WHERE id = ?`).bind(workId),
  ]);
  await deleteStoredBodies(env, [
    work.cover_r2_key,
    ...(results ?? []).map((row) => row.r2_key),
    ...(candidates.results ?? []).map((row) => row.r2_key),
    ...(artRows ?? []).map((row) => row.r2_key),
  ]);
  return { ok: true, slug: String(work.slug) };
}

/**
 * Star or un-star a work.
 *
 * Deliberately not part of `updateWork`, and for the same reason as
 * `generateWorkCover`: `works.updated_at` is the library's "Recently updated"
 * ordering, and annotating a work you already read must not push it back to
 * the top of it. The CLI never writes this column either, so re-ingesting a
 * folder keeps every star.
 */
export async function setWorkFavorite(
  env: Env,
  slug: string,
  favorite: boolean,
): Promise<{ ok: true; slug: string; favorite: boolean } | ErrorResult> {
  const work = await env.DB.prepare(`SELECT id FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(slug)
    .first<{ id: number }>();
  if (!work) return fail(404, "Work not found");
  await env.DB.prepare(`UPDATE works SET favorite = ? WHERE id = ?`)
    .bind(favorite ? 1 : 0, Number(work.id))
    .run();
  return { ok: true, slug, favorite };
}

export interface AddChapterInput {
  title?: string;
  body: string;
  volumeNum?: number;
  volumeLabel?: string | null;
  /**
   * The URL the chapter was read from, stored in `chapters.source_url` at
   * insert. Only the follow cron sets it: it is how the next run tells which
   * chapters it already imported (migrations/0004).
   */
  sourceUrl?: string | null;
}

export async function addChapter(
  env: Env,
  workSlug: string,
  input: AddChapterInput,
  sourceFilename = "web:chapter",
): Promise<
  | {
      ok: true;
      chapter: { id: number; slug: string; title: string; chapterNumber: number; volumeNum: number };
      version: { id: number; versionNum: number; wordCount: number; storageMode: string };
      ftsIndexed: boolean;
    }
  | ErrorResult
> {
  const work = await env.DB.prepare(`SELECT id FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(workSlug)
    .first<{ id: number }>();
  if (!work) return fail(404, "Work not found");
  const workId = Number(work.id);

  const body = String(input.body ?? "");
  if (!body.trim()) return fail(400, "Chapter body cannot be empty");

  const volumeNum =
    input.volumeNum == null
      ? Number(
          (
            await env.DB.prepare(
              `SELECT volume_num FROM chapters WHERE work_id = ? AND archived_at IS NULL
                ORDER BY volume_num DESC, chapter_number DESC, id DESC LIMIT 1`,
            )
              .bind(workId)
              .first<{ volume_num: number }>()
          )?.volume_num ?? 1,
        )
      : Math.trunc(Number(input.volumeNum));
  if (!Number.isFinite(volumeNum) || volumeNum < 1 || volumeNum > 1000) {
    return fail(400, "volumeNum must be between 1 and 1000");
  }
  const volumeLabel = optionalText(input.volumeLabel, MAX_VOLUME_LABEL_CHARS, "volumeLabel");
  if (hasError(volumeLabel)) return volumeLabel;

  const last = await env.DB.prepare(
    `SELECT COALESCE(MAX(chapter_number), 0) AS n FROM chapters WHERE work_id = ? AND volume_num = ?`,
  )
    .bind(workId, volumeNum)
    .first<{ n: number }>();
  const chapterNumber = Number(last?.n ?? 0) + 1;

  const title = (String(input.title ?? "").trim() || `Chapter ${chapterNumber}`).slice(0, MAX_TITLE_CHARS);
  const base = slugify(`${String(chapterNumber).padStart(3, "0")}-${title}`, { fallback: `chapter-${chapterNumber}` });
  const chapterSlug = await freeChapterSlug(env, workId, base);

  const contentHash = await sha256Hex(body);
  const stored = await storeBody(env, workSlug, chapterSlug, contentHash.slice(0, 16), body);
  if (!stored.ok) return stored;

  const wordCount = countWords(body);
  const now = nowIso();
  const inserted = await env.DB.prepare(
    `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at, source_url, sync_uid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      workId,
      volumeNum,
      volumeLabel.text,
      chapterNumber,
      chapterSlug,
      title,
      now,
      input.sourceUrl?.trim() || null,
      crypto.randomUUID(),
    )
    .first<{ id: number }>();
  const chapterId = Number(inserted?.id ?? 0);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO chapter_versions
         (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      chapterId,
      contentHash,
      stored.storageMode,
      stored.bodyText,
      stored.r2Key,
      wordCount,
      sourceFilename,
      now,
      crypto.randomUUID(),
    ),
    env.DB.prepare(
      `UPDATE chapters SET active_version_id = (
         SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
       ) WHERE id = ?`,
    ).bind(chapterId),
    env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(now, workId),
  ]);

  let ftsIndexed = true;
  try {
    await resyncChapterFts(env, chapterId);
  } catch {
    ftsIndexed = false;
  }
  await recomputeWorkWordCount(env, workId);
  const versionRow = await env.DB.prepare(
    `SELECT id FROM chapter_versions WHERE chapter_id = ? ORDER BY version_num DESC LIMIT 1`,
  )
    .bind(chapterId)
    .first<{ id: number }>();

  return {
    ok: true,
    chapter: { id: chapterId, slug: chapterSlug, title, chapterNumber, volumeNum },
    version: { id: Number(versionRow?.id ?? 0), versionNum: 1, wordCount, storageMode: stored.storageMode },
    ftsIndexed,
  };
}

export interface UpdateChapterInput {
  title?: string;
  volumeNum?: number;
  volumeLabel?: string | null;
  chapterNumber?: number;
}

export async function updateChapter(
  env: Env,
  chapterId: number,
  patch: UpdateChapterInput,
): Promise<
  | {
      ok: true;
      chapter: { id: number; slug: string; title: string; chapterNumber: number; volumeNum: number };
      ftsIndexed: boolean;
    }
  | ErrorResult
> {
  const chapter = await env.DB.prepare(
    `SELECT c.id, c.slug, c.title, c.work_id, c.volume_num, c.volume_label, c.chapter_number, w.slug AS work_slug
       FROM chapters c JOIN works w ON w.id = c.work_id
      WHERE c.id = ? AND c.archived_at IS NULL`,
  )
    .bind(chapterId)
    .first<Record<string, unknown>>();
  if (!chapter) return fail(404, "Chapter not found");

  const workId = Number(chapter.work_id);
  const oldSlug = String(chapter.slug);
  const oldVolume = Number(chapter.volume_num);
  const oldNumber = Number(chapter.chapter_number);

  let title = String(chapter.title);
  if (patch.title !== undefined) {
    title = String(patch.title).trim();
    if (!title) return fail(400, "title cannot be empty");
    if (title.length > MAX_TITLE_CHARS) return fail(400, `title must be ${MAX_TITLE_CHARS} characters or fewer`);
  }

  let volumeNum = oldVolume;
  if (patch.volumeNum !== undefined) {
    volumeNum = Math.trunc(Number(patch.volumeNum));
    if (!Number.isFinite(volumeNum) || volumeNum < 1 || volumeNum > 1000) {
      return fail(400, "volumeNum must be between 1 and 1000");
    }
  }

  let volumeLabel = (chapter.volume_label as string | null) ?? null;
  if (patch.volumeLabel !== undefined) {
    const label = optionalText(patch.volumeLabel, MAX_VOLUME_LABEL_CHARS, "volumeLabel");
    if (hasError(label)) return label;
    volumeLabel = label.text;
  }

  let chapterNumber = oldNumber;
  if (patch.chapterNumber !== undefined) {
    chapterNumber = Math.trunc(Number(patch.chapterNumber));
    if (!Number.isFinite(chapterNumber) || chapterNumber < 1 || chapterNumber > 100000) {
      return fail(400, "chapterNumber must be between 1 and 100000");
    }
  }

  // Moving to another volume without naming a slot appends to the end of that
  // volume, and adopts its label rather than carrying the old volume's label
  // along. Explicit volumeLabel / chapterNumber still win.
  if (volumeNum !== oldVolume) {
    if (patch.chapterNumber === undefined) {
      const last = await env.DB.prepare(
        `SELECT COALESCE(MAX(chapter_number), 0) AS n FROM chapters
          WHERE work_id = ? AND volume_num = ? AND id <> ?`,
      )
        .bind(workId, volumeNum, chapterId)
        .first<{ n: number }>();
      chapterNumber = Number(last?.n ?? 0) + 1;
    }
    if (patch.volumeLabel === undefined) {
      const targetLabel = await env.DB.prepare(
        `SELECT volume_label FROM chapters
          WHERE work_id = ? AND volume_num = ? AND id <> ?
            AND volume_label IS NOT NULL AND TRIM(volume_label) <> ''
          ORDER BY chapter_number ASC, id ASC LIMIT 1`,
      )
        .bind(workId, volumeNum, chapterId)
        .first<{ volume_label: string }>();
      volumeLabel = targetLabel?.volume_label ?? null;
    }
  }

  let newSlug = oldSlug;
  if (title !== String(chapter.title)) {
    const base = slugify(`${String(chapterNumber).padStart(3, "0")}-${title}`, { fallback: `chapter-${chapterNumber}` });
    newSlug = await freeChapterSlug(env, workId, base, oldSlug);
  }

  const now = nowIso();
  const statements: D1PreparedStatement[] = [];
  if (chapterNumber !== oldNumber || volumeNum !== oldVolume) {
    // Close the gap in the old volume, then open one in the target volume.
    statements.push(
      env.DB.prepare(
        `UPDATE chapters SET chapter_number = chapter_number - 1, updated_at = ?
          WHERE work_id = ? AND volume_num = ? AND chapter_number > ?`,
      ).bind(now, workId, oldVolume, oldNumber),
      env.DB.prepare(
        `UPDATE chapters SET chapter_number = chapter_number + 1, updated_at = ?
          WHERE work_id = ? AND volume_num = ? AND chapter_number >= ?`,
      ).bind(now, workId, volumeNum, chapterNumber),
    );
  }
  // A slug is URL-visible; the old FTS row is keyed by it, so move it too.
  if (newSlug !== oldSlug) {
    statements.push(
      env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ? AND chapter_slug = ?`).bind(
        String(chapter.work_slug),
        oldSlug,
      ),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE chapters SET title = ?, slug = ?, chapter_number = ?, volume_num = ?, volume_label = ?, updated_at = ?
        WHERE id = ?`,
    ).bind(title, newSlug, chapterNumber, volumeNum, volumeLabel, now, chapterId),
    env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(now, workId),
  );
  await env.DB.batch(statements);

  let ftsIndexed = true;
  try {
    await resyncChapterFts(env, chapterId);
  } catch {
    ftsIndexed = false;
  }

  return {
    ok: true,
    chapter: { id: chapterId, slug: newSlug, title, chapterNumber, volumeNum },
    ftsIndexed,
  };
}

export interface ReorderChapterInput {
  id: number;
  volumeNum: number;
  volumeLabel?: string | null;
}

/** Upper bound on one TOC reorder request (the whole TOC is sent at once). */
export const MAX_REORDER_CHAPTERS = 5000;

/**
 * Save a whole table of contents in one atomic request: chapter order, each
 * chapter's volume, and each volume's label. `items` is the desired reading
 * order across volumes (items sharing a volume are numbered 1..n in the order
 * they appear). Slugs stay stable because they are URL/bookmark identifiers,
 * exactly as on single-chapter renumbering.
 *
 * Every active chapter of the work must appear exactly once, so a stale or
 * partial list is refused (400) instead of silently dropping chapters or
 * leaving numbering gaps.
 */
export async function reorderChapters(
  env: Env,
  workSlug: string,
  items: ReorderChapterInput[],
): Promise<
  | {
      ok: true;
      chapters: { id: number; volumeNum: number; volumeLabel: string | null; chapterNumber: number }[];
    }
  | ErrorResult
> {
  const work = await env.DB.prepare(`SELECT id FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(workSlug)
    .first<{ id: number }>();
  if (!work) return fail(404, "Work not found");
  const workId = Number(work.id);

  if (!Array.isArray(items)) return fail(400, "chapters must be an array");
  if (items.length > MAX_REORDER_CHAPTERS) {
    return fail(400, `Reorder at most ${MAX_REORDER_CHAPTERS} chapters at once`);
  }

  const { results: existingRows } = await env.DB.prepare(
    `SELECT id, volume_num, volume_label, chapter_number FROM chapters
      WHERE work_id = ? AND archived_at IS NULL
      ORDER BY volume_num ASC, chapter_number ASC, id ASC`,
  )
    .bind(workId)
    .all<{ id: number; volume_num: number; volume_label: string | null; chapter_number: number }>();
  const existing = existingRows ?? [];
  if (!existing.length && !items.length) return { ok: true, chapters: [] };
  if (items.length !== existing.length) {
    return fail(400, "chapters must list every active chapter of the work exactly once");
  }

  const existingById = new Map(existing.map((row) => [Number(row.id), row]));
  const seen = new Set<number>();
  const parsed: { id: number; volumeNum: number; hasLabel: boolean; volumeLabel: string | null }[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") return fail(400, "Invalid chapter entry");
    const id = Math.trunc(Number(raw.id));
    if (!Number.isFinite(id) || id <= 0) return fail(400, "Invalid chapter id");
    if (seen.has(id)) return fail(400, "Each chapter may appear only once");
    if (!existingById.has(id)) return fail(400, "chapters must list every active chapter of the work exactly once");
    seen.add(id);

    const volumeNum = Math.trunc(Number(raw.volumeNum));
    if (!Number.isFinite(volumeNum) || volumeNum < 1 || volumeNum > 1000) {
      return fail(400, "volumeNum must be between 1 and 1000");
    }
    let hasLabel = false;
    let volumeLabel: string | null = null;
    if (raw.volumeLabel !== undefined) {
      const label = optionalText(raw.volumeLabel, MAX_VOLUME_LABEL_CHARS, "volumeLabel");
      if (hasError(label)) return label;
      hasLabel = true;
      volumeLabel = label.text;
    }
    parsed.push({ id, volumeNum, hasLabel, volumeLabel });
  }

  // Labels belong to a volume, not a row: a volume keeps its existing label
  // unless the request supplies one, and all its chapters get the same value.
  const existingLabels = new Map<number, string | null>();
  for (const row of existing) {
    const v = Number(row.volume_num);
    if (!existingLabels.has(v)) existingLabels.set(v, row.volume_label ?? null);
    else if (!existingLabels.get(v) && row.volume_label) existingLabels.set(v, row.volume_label);
  }
  const explicitLabels = new Map<number, string | null>();
  for (const item of parsed) {
    if (item.hasLabel && !explicitLabels.has(item.volumeNum)) {
      explicitLabels.set(item.volumeNum, item.volumeLabel);
    }
  }
  const labelFor = (volumeNum: number): string | null => {
    if (explicitLabels.has(volumeNum)) return explicitLabels.get(volumeNum) ?? null;
    return existingLabels.get(volumeNum) ?? null;
  };

  const counters = new Map<number, number>();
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
  const statements: D1PreparedStatement[] = next.map((row) =>
    env.DB.prepare(
      `UPDATE chapters SET volume_num = ?, volume_label = ?, chapter_number = ?, updated_at = ?
        WHERE id = ? AND work_id = ?`,
    ).bind(row.volumeNum, row.volumeLabel, row.chapterNumber, now, row.id, workId),
  );
  statements.push(env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(now, workId));
  await env.DB.batch(statements);

  return { ok: true, chapters: next };
}

/** Permanently delete a chapter, its versions, and bookmarks. */
export async function deleteChapter(
  env: Env,
  chapterId: number,
): Promise<{ ok: true; id: number; slug: string; workSlug: string } | ErrorResult> {
  const chapter = await env.DB.prepare(
    `SELECT c.id, c.slug, c.work_id, c.volume_num, c.chapter_number, w.slug AS work_slug
       FROM chapters c JOIN works w ON w.id = c.work_id
      WHERE c.id = ?`,
  )
    .bind(chapterId)
    .first<{ id: number; slug: string; work_id: number; volume_num: number; chapter_number: number; work_slug: string }>();
  if (!chapter) return fail(404, "Chapter not found");

  const workId = Number(chapter.work_id);
  const volumeNum = Number(chapter.volume_num);
  const { results } = await env.DB.prepare(`SELECT r2_key FROM chapter_versions WHERE chapter_id = ? AND r2_key IS NOT NULL`)
    .bind(chapterId)
    .all<{ r2_key: string }>();
  const { results: artRows } = await env.DB.prepare(
    `SELECT r2_key FROM paragraph_illustrations WHERE chapter_id = ?`,
  )
    .bind(chapterId)
    .all<{ r2_key: string }>();

  // Renumber what is left in this volume as positions 1..n in reading order,
  // so numbers can never drift into a 9, 10, 11 list. Slugs are stable
  // identifiers (URLs, bookmarks) and stay untouched.
  const { results: siblings } = await env.DB.prepare(
    `SELECT id, chapter_number FROM chapters
      WHERE work_id = ? AND volume_num = ? AND id <> ?
      ORDER BY chapter_number, id`,
  )
    .bind(workId, volumeNum, chapterId)
    .all<{ id: number; chapter_number: number }>();

  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ? AND chapter_slug = ?`)
      .bind(String(chapter.work_slug), String(chapter.slug)),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE chapter_id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, chapterId),
    env.DB.prepare(`DELETE FROM bookmarks WHERE chapter_id = ?`).bind(chapterId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'reading_progress', ? FROM reading_progress WHERE chapter_id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, chapterId),
    env.DB.prepare(`DELETE FROM reading_progress WHERE chapter_id = ?`).bind(chapterId),
    env.DB.prepare(`DELETE FROM paragraph_illustrations WHERE chapter_id = ?`).bind(chapterId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions WHERE chapter_id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, chapterId),
    env.DB.prepare(`DELETE FROM chapter_versions WHERE chapter_id = ?`).bind(chapterId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'chapters', ? FROM chapters WHERE id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, chapterId),
    env.DB.prepare(`DELETE FROM chapters WHERE id = ?`).bind(chapterId),
    ...(siblings ?? [])
      .map((row, index) => ({ id: Number(row.id), number: index + 1, was: Number(row.chapter_number) }))
      .filter((row) => row.was !== row.number)
      .map((row) =>
        env.DB.prepare(`UPDATE chapters SET chapter_number = ?, updated_at = ? WHERE id = ?`).bind(
          row.number,
          now,
          row.id,
        ),
      ),
    env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(now, workId),
  ]);
  await recomputeWorkWordCount(env, workId);
  await deleteStoredBodies(env, [
    ...(results ?? []).map((row) => row.r2_key),
    ...(artRows ?? []).map((row) => row.r2_key),
  ]);
  return {
    ok: true,
    id: chapterId,
    slug: String(chapter.slug),
    workSlug: String(chapter.work_slug),
  };
}

/**
 * Bulk chapter insert for paste import: one atomic `DB.batch` instead of N
 * sequential `addChapter` calls.
 *
 * Numbering, slugs, titles, storage and the FTS excerpt rule mirror
 * `addChapter` exactly (same volume/chapter queries, `slugify` + `uniqueSlug`
 * against the work's existing slugs, `storeBody` inline ≤80 KB else R2).
 * Version rows are resolved by subselect on `(work_id, slug)` inside the
 * batch, so the whole write is one round trip and either fully lands or not
 * at all — no hand-rolled mid-loop rollback that can itself fail.
 *
 * The invariant shared with the CLI importer still holds (comment block near
 * `rollbackChapter`): `chapter_versions` is append-only and the next version
 * number is computed in SQL (`MAX(version_num)+1`); fresh chapters created
 * here always start at version 1 and existing rows are never rewritten.
 */
type BulkChapterResult =
  | { ok: true; added: number; slugs: string[] }
  | { ok: false; status: number; message: string; slugs: string[] };

async function addChaptersBulk(
  env: Env,
  workSlug: string,
  prepared: { title?: string; body: string; sourceUrl?: string | null }[],
  source: string,
): Promise<BulkChapterResult> {
  const work = await env.DB.prepare(`SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(workSlug)
    .first<{ id: number; slug: string }>();
  if (!work) return { ok: false, status: 404, message: "Work not found", slugs: [] };
  const workId = Number(work.id);
  const realSlug = String(work.slug);

  const lastVolume = await env.DB.prepare(
    `SELECT volume_num FROM chapters WHERE work_id = ? AND archived_at IS NULL
      ORDER BY volume_num DESC, chapter_number DESC, id DESC LIMIT 1`,
  )
    .bind(workId)
    .first<{ volume_num: number }>();
  const volumeNum = Number(lastVolume?.volume_num ?? 1);

  const lastNumber = await env.DB.prepare(
    `SELECT COALESCE(MAX(chapter_number), 0) AS n FROM chapters WHERE work_id = ? AND volume_num = ?`,
  )
    .bind(workId, volumeNum)
    .first<{ n: number }>();
  let chapterNumber = Number(lastNumber?.n ?? 0);

  const { results: slugRows } = await env.DB.prepare(`SELECT slug FROM chapters WHERE work_id = ?`)
    .bind(workId)
    .all<{ slug: string }>();
  const takenSlugs = new Set((slugRows ?? []).map((row) => String(row.slug)));

  interface Row {
    number: number;
    slug: string;
    title: string;
    contentHash: string;
    storageMode: "inline" | "r2";
    bodyText: string | null;
    r2Key: string | null;
    wordCount: number;
    ftsBody: string;
    sourceUrl: string | null;
  }
  const rows: Row[] = [];
  const writtenKeys: (string | null)[] = [];
  const failBulk = async (status: number, message: string): Promise<BulkChapterResult> => {
    await deleteStoredBodies(env, writtenKeys);
    return { ok: false, status, message, slugs: rows.map((row) => row.slug) };
  };

  for (const chapter of prepared) {
    chapterNumber += 1;
    const body = chapter.body;
    const title = (String(chapter.title ?? "").trim() || `Chapter ${chapterNumber}`).slice(0, MAX_TITLE_CHARS);
    const base = slugify(`${String(chapterNumber).padStart(3, "0")}-${title}`, { fallback: `chapter-${chapterNumber}` });
    const chapterSlug = uniqueSlug(base, takenSlugs);
    takenSlugs.add(chapterSlug);

    const contentHash = await sha256Hex(body);
    const stored = await storeBody(env, realSlug, chapterSlug, contentHash.slice(0, 16), body);
    if (!stored.ok) return await failBulk(stored.status, stored.message);
    if (stored.r2Key) writtenKeys.push(stored.r2Key);

    // Same excerpt rule as resyncChapterFts: oversized bodies are indexed by
    // their leading text so the FTS statement stays under D1's per-statement cap.
    let ftsBody = body;
    if (new TextEncoder().encode(ftsBody).length > 70_000) ftsBody = ftsBody.slice(0, 20_000);
    rows.push({
      number: chapterNumber,
      slug: chapterSlug,
      title,
      contentHash,
      storageMode: stored.storageMode,
      bodyText: stored.bodyText,
      r2Key: stored.r2Key,
      wordCount: countWords(body),
      ftsBody,
      sourceUrl: typeof chapter.sourceUrl === "string" ? chapter.sourceUrl.trim() || null : null,
    });
  }

  const now = nowIso();
  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO chapters (work_id, volume_num, volume_label, chapter_number, slug, title, updated_at, source_url, sync_uid)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        workId,
        volumeNum,
        row.number,
        row.slug,
        row.title,
        now,
        row.sourceUrl,
        crypto.randomUUID(),
      ),
      env.DB.prepare(
        `INSERT INTO chapter_versions
           (chapter_id, version_num, content_hash, storage_mode, body_text, r2_key, word_count, source_filename, created_at, sync_uid)
         SELECT id, 1, ?, ?, ?, ?, ?, ?, ?, ? FROM chapters WHERE work_id = ? AND slug = ?`,
      ).bind(
        row.contentHash,
        row.storageMode,
        row.bodyText,
        row.r2Key,
        row.wordCount,
        source,
        now,
        crypto.randomUUID(),
        workId,
        row.slug,
      ),
      env.DB.prepare(
        `UPDATE chapters SET active_version_id = (
           SELECT id FROM chapter_versions WHERE chapter_id = chapters.id ORDER BY version_num DESC LIMIT 1
         ) WHERE work_id = ? AND slug = ?`,
      ).bind(workId, row.slug),
      env.DB.prepare(`INSERT INTO chapters_fts (work_slug, chapter_slug, title, body_text) VALUES (?, ?, ?, ?)`)
        .bind(realSlug, row.slug, row.title, row.ftsBody),
    );
  }
  statements.push(env.DB.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).bind(now, workId));

  try {
    await env.DB.batch(statements);
  } catch {
    return await failBulk(500, "Import failed");
  }
  await recomputeWorkWordCount(env, workId);
  return { ok: true, added: rows.length, slugs: rows.map((row) => row.slug) };
}

export interface ImportInput {
  mode: "new" | "append";
  targetSlug?: string;
  work?: {
    title?: string;
    author?: string | null;
    kind?: string;
    status?: string;
    summary?: string | null;
    lang?: string | null;
    tags?: string[];
    sourceUrl?: string | null;
  };
  chapters: { title?: string; body: string; sourceUrl?: string | null }[];
}

const MAX_IMPORT_CHAPTERS = 200;
const MAX_IMPORT_BYTES = 1_500_000;
const IMPORT_TOO_LARGE =
  "This is larger than the browser importer handles — use `library_cli.py bootstrap`.";

/**
 * Paste-and-parse import: one request, all-or-nothing.
 *
 * The server re-validates and renumbers; client numbering is only a hint.
 * Chapters land through `addChaptersBulk` (a single atomic `DB.batch`). The
 * work row is inserted first so a failure can still be undone by deleting it
 * (cascades to chapters/versions); for an append, only the chapters this
 * request created are removed.
 */
export async function importWork(
  env: Env,
  input: ImportInput,
): Promise<
  | {
      ok: true;
      work: { id: number; slug: string; title: string };
      chapters: number;
      ftsIndexed: boolean;
      /** True when this import generated a cover because the work had none. */
      cover: boolean;
    }
  | ErrorResult
> {
  const chapters = Array.isArray(input.chapters) ? input.chapters : [];
  if (!chapters.length) return fail(400, "chapters must be a non-empty array");
  if (chapters.length > MAX_IMPORT_CHAPTERS) return fail(413, IMPORT_TOO_LARGE);

  const encoder = new TextEncoder();
  let totalBytes = 0;
  const prepared: { title?: string; body: string; sourceUrl?: string | null }[] = [];
  for (const chapter of chapters) {
    const body = typeof chapter?.body === "string" ? chapter.body : "";
    if (!body.trim()) continue;
    totalBytes += encoder.encode(body).length;
    if (totalBytes > MAX_IMPORT_BYTES) return fail(413, IMPORT_TOO_LARGE);
    if (chapter.title !== undefined && String(chapter.title).length > MAX_TITLE_CHARS) {
      return fail(400, `chapter title must be ${MAX_TITLE_CHARS} characters or fewer`);
    }
    // A crawled chapter keeps the page it came from, so the follow cron's
    // "already have it" test (`chapters.source_url`) does not re-append the
    // whole book on the first check.
    const chapterUrl = typeof chapter.sourceUrl === "string" ? chapter.sourceUrl.trim() : "";
    if (chapterUrl.length > MAX_SOURCE_URL_CHARS) {
      return fail(400, `chapter sourceUrl must be ${MAX_SOURCE_URL_CHARS} characters or fewer`);
    }
    prepared.push({ title: chapter.title, body, sourceUrl: chapterUrl || null });
  }
  if (!prepared.length) return fail(400, "No chapter text to import");

  const mode = input.mode === "append" ? "append" : "new";
  const workInputData = input.work ?? {};
  let workId = 0;
  let workSlug = "";

  if (mode === "append") {
    const target = String(input.targetSlug ?? "");
    if (!target) return fail(400, "targetSlug is required when mode is append");
    const existing = await env.DB.prepare(`SELECT id, slug FROM works WHERE slug = ? AND archived_at IS NULL`)
      .bind(target)
      .first<{ id: number; slug: string }>();
    if (!existing) return fail(404, "Work not found");
    workId = Number(existing.id);
    workSlug = String(existing.slug);
    // Metadata is optional on append; only overwrite what was sent.
    const patch: UpdateWorkInput = {};
    if (workInputData.title !== undefined) patch.title = workInputData.title;
    if (workInputData.author !== undefined) patch.author = workInputData.author;
    if (workInputData.kind !== undefined) patch.kind = workInputData.kind;
    if (workInputData.status !== undefined) patch.status = workInputData.status;
    if (workInputData.summary !== undefined) patch.summary = workInputData.summary;
    if (workInputData.lang !== undefined) patch.lang = workInputData.lang;
    if (workInputData.tags !== undefined) patch.tags = workInputData.tags;
    if (workInputData.sourceUrl !== undefined) patch.sourceUrl = workInputData.sourceUrl;
    if (Object.keys(patch).length) {
      const updated = await updateWork(env, workSlug, patch);
      if (!updated.ok) return updated;
    }
  } else {
    const created = await createWork(env, {
      title: workInputData.title ?? "",
      author: workInputData.author,
      kind: workInputData.kind,
      status: workInputData.status,
      summary: workInputData.summary,
      lang: workInputData.lang,
      tags: workInputData.tags,
      sourceUrl: workInputData.sourceUrl,
    });
    if (!created.ok) return created;
    workId = created.work.id;
    workSlug = created.work.slug;
  }

  const bulk = await addChaptersBulk(env, workSlug, prepared, "web:import");
  if (!bulk.ok) {
    // The bulk write is atomic, so normally nothing landed. The deletes below
    // are the same defensive cleanup the old loop ran, kept for a partial
    // failure window; R2 spillover objects were removed inside `addChaptersBulk`.
    if (mode === "new") {
      const ts = nowIso();
      await env.DB.batch([
        // FTS is a virtual table without foreign keys: clear it before the work row.
        env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ?`).bind(workSlug),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE work_id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'reading_progress', ? FROM reading_progress WHERE work_id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions
            WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ?) AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapters', ? FROM chapters WHERE work_id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'works', ? FROM works WHERE id = ? AND sync_uid IS NOT NULL`,
        ).bind(ts, workId),
        env.DB.prepare(`DELETE FROM works WHERE id = ?`).bind(workId),
      ]);
    } else if (bulk.slugs.length) {
      const marks = bulk.slugs.map(() => "?").join(",");
      const ts = nowIso();
      const chapterFilter = `work_id = ? AND slug IN (${marks})`;
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug = ? AND chapter_slug IN (${marks})`)
          .bind(workSlug, ...bulk.slugs),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'bookmarks', ? FROM bookmarks
            WHERE chapter_id IN (SELECT id FROM chapters WHERE ${chapterFilter}) AND sync_uid IS NOT NULL`,
        ).bind(ts, workId, ...bulk.slugs),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'reading_progress', ? FROM reading_progress
            WHERE chapter_id IN (SELECT id FROM chapters WHERE ${chapterFilter}) AND sync_uid IS NOT NULL`,
        ).bind(ts, workId, ...bulk.slugs),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions
            WHERE chapter_id IN (SELECT id FROM chapters WHERE ${chapterFilter}) AND sync_uid IS NOT NULL`,
        ).bind(ts, workId, ...bulk.slugs),
        env.DB.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
           SELECT sync_uid, 'chapters', ? FROM chapters WHERE ${chapterFilter} AND sync_uid IS NOT NULL`,
        ).bind(ts, workId, ...bulk.slugs),
        env.DB.prepare(
          `DELETE FROM chapter_versions WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id = ? AND slug IN (${marks}))`,
        ).bind(workId, ...bulk.slugs),
        env.DB.prepare(`DELETE FROM chapters WHERE work_id = ? AND slug IN (${marks})`).bind(workId, ...bulk.slugs),
        env.DB.prepare(
          `UPDATE works SET word_count_total = COALESCE((
              SELECT SUM(cv.word_count) FROM chapters c
              JOIN chapter_versions cv ON cv.id = c.active_version_id
              WHERE c.work_id = works.id AND c.archived_at IS NULL), 0)
            WHERE id = ?`,
        ).bind(workId),
      ]);
      await recomputeWorkWordCount(env, workId);
    }
    return fail(bulk.status, bulk.message);
  }

  const work = await env.DB.prepare(`SELECT id, slug, title, cover_r2_key FROM works WHERE id = ?`)
    .bind(workId)
    .first<{ id: number; slug: string; title: string; cover_r2_key: string | null }>();

  // A work that arrives without art gets a generated cover — a new one always,
  // an append only if it still has none. Decorative, so a bucket that is missing
  // or failing must never turn a finished import into an error.
  const cover = work?.cover_r2_key ? false : await attachGeneratedCover(env, workSlug);

  return {
    ok: true,
    work: { id: workId, slug: workSlug, title: String(work?.title ?? "") },
    chapters: bulk.added,
    ftsIndexed: true,
    cover,
  };
}

export async function upsertProgress(
  env: Env,
  workId: number,
  body: { chapterId: number; paragraphIndex: number; scrollRatio: number },
): Promise<{ ok: true; updatedAt: string } | { ok: false; status: number; message: string }> {
  const chapter = await env.DB.prepare(`SELECT id FROM chapters WHERE id = ? AND work_id = ?`)
    .bind(body.chapterId, workId)
    .first<{ id: number }>();
  if (!chapter) return { ok: false, status: 404, message: "Chapter does not belong to this work" };
  const ts = nowIso();
  await env.DB.prepare(
    `INSERT INTO reading_progress (work_id, chapter_id, paragraph_index, scroll_ratio, updated_at, sync_uid)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(work_id) DO UPDATE SET
       chapter_id = excluded.chapter_id,
       paragraph_index = excluded.paragraph_index,
       scroll_ratio = excluded.scroll_ratio,
       updated_at = excluded.updated_at`,
  )
    .bind(workId, body.chapterId, body.paragraphIndex, body.scrollRatio, ts, crypto.randomUUID())
    .run();
  return { ok: true, updatedAt: ts };
}

export interface SearchHit {
  workSlug: string;
  workTitle: string;
  chapterSlug: string;
  chapterTitle: string;
  chapterId: number;
  versionId: number;
  snippet: string;
  rank: number;
}

export async function searchChapters(
  env: Env,
  q: string,
  cursor: { rank: number; chapterSlug: string } | null,
  limit: number,
): Promise<{ items: SearchHit[]; nextCursor: string | null; total: number | null }> {
  const ftsQuery = buildFtsQuery(q);
  if (!ftsQuery) return searchShortQuery(env, q, limit);

  const where = ["chapters_fts MATCH ?"];
  const binds: unknown[] = [ftsQuery];
  if (cursor) {
    where.push("(rank > ? OR (rank = ? AND f.chapter_slug > ?))");
    binds.push(cursor.rank, cursor.rank, cursor.chapterSlug);
  }
  // Active-only: the FTS table itself only ever holds active rows (maintained by the CLI
  // and resyncChapterFts), but we re-verify against chapters.active_version_id so a stale
  // index can never surface historical content.
  const sql = `
    SELECT f.work_slug, f.chapter_slug, f.title AS chapter_title,
           bm25(chapters_fts, 4.0, 8.0, 2.0, 1.0) AS rank,
           c.id AS chapter_id, c.active_version_id AS version_id,
           w.title AS work_title,
           cv.body_text
      FROM chapters_fts f
      JOIN chapters c ON c.slug = f.chapter_slug
      JOIN works w ON w.id = c.work_id AND w.slug = f.work_slug
      LEFT JOIN chapter_versions cv ON cv.id = c.active_version_id
     WHERE ${where.join(" AND ")}
       AND c.archived_at IS NULL AND w.archived_at IS NULL
       AND c.active_version_id IS NOT NULL
     ORDER BY rank ASC, f.chapter_slug ASC
     LIMIT ?`;
  const { results } = await env.DB.prepare(sql).bind(...binds, limit + 1).all<Record<string, unknown>>();
  const rows = results ?? [];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items: SearchHit[] = page.map((r) => ({
    workSlug: String(r.work_slug),
    workTitle: String(r.work_title),
    chapterSlug: String(r.chapter_slug),
    chapterTitle: String(r.chapter_title),
    chapterId: Number(r.chapter_id),
    versionId: Number(r.version_id),
    snippet: buildSnippet(String(r.body_text ?? ""), q),
    rank: Number(r.rank),
  }));
  const last = page[page.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor({ rank: Number(last.rank), chapterSlug: String(last.chapter_slug) }) : null,
    total: null,
  };
}

/**
 * Fallback for 1-2 character queries (common in CJK), where the trigram
 * tokenizer cannot build a match. Scans active inline bodies with LIKE and
 * returns a hand-built snippet. Bounded by `limit` and keyset on chapter id.
 */
async function searchShortQuery(
  env: Env,
  q: string,
  limit: number,
): Promise<{ items: SearchHit[]; nextCursor: string | null; total: number | null }> {
  const needle = q.trim();
  if (!needle) return { items: [], nextCursor: null, total: 0 };
  const like = `%${needle}%`;
  const { results } = await env.DB.prepare(
    `SELECT w.slug AS work_slug, w.title AS work_title, c.slug AS chapter_slug, c.title AS chapter_title,
            c.id AS chapter_id, c.active_version_id AS version_id, cv.body_text
       FROM chapters c
       JOIN works w ON w.id = c.work_id
       JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE (cv.body_text LIKE ? OR c.title LIKE ? OR w.title LIKE ?)
        AND c.archived_at IS NULL AND w.archived_at IS NULL
        AND cv.storage_mode = 'inline'
      ORDER BY c.id ASC LIMIT ?`,
  )
    .bind(like, like, like, limit)
    .all<Record<string, unknown>>();
  const items = (results ?? []).map((r) => {
    const body = String(r.body_text ?? "");
    const haystack = body.toLowerCase();
    const idx = haystack.indexOf(needle.toLowerCase());
    let snippet: string;
    if (idx >= 0) {
      const start = Math.max(0, idx - 48);
      const end = Math.min(body.length, idx + needle.length + 96);
      const before = body.slice(start, idx).replace(/\s+/g, " ");
      const hit = body.slice(idx, idx + needle.length);
      const after = body.slice(idx + needle.length, end).replace(/\s+/g, " ");
      snippet = `${start > 0 ? "… " : ""}${escapeSnippet(before)}<mark>${escapeSnippet(hit)}</mark>${escapeSnippet(after)}${end < body.length ? " …" : ""}`;
    } else {
      snippet = escapeSnippet(body.slice(0, 140));
    }
    return {
      workSlug: String(r.work_slug),
      workTitle: String(r.work_title),
      chapterSlug: String(r.chapter_slug),
      chapterTitle: String(r.chapter_title),
      chapterId: Number(r.chapter_id),
      versionId: Number(r.version_id),
      snippet,
      rank: 0,
    };
  });
  return { items, nextCursor: null, total: items.length };
}

/**
 * Build a snippet around the first query term from the actual body text.
 * FTS5's built-in snippet() cuts trigram tokens oddly (e.g. "searchabletok"),
 * so we compute a clean, escaped window ourselves.
 */
export function buildSnippet(body: string, query: string): string {
  const terms = query
    .split(/["'\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);
  const flat = body.replace(/\s+/g, " ");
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
  return `${start > 0 ? "… " : ""}${escapeSnippet(flat.slice(start, hitAt))}<mark>${escapeSnippet(flat.slice(hitAt, hitAt + hitLen))}</mark>${escapeSnippet(flat.slice(hitAt + hitLen, end))}${end < flat.length ? " …" : ""}`;
}

function escapeSnippet(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Build a safe FTS5 query: split on whitespace, quote each term, AND them together. */
export function buildFtsQuery(q: string): string {
  const terms = q
    .replace(/["']/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (!terms.length) return "";
  const usable = terms.map((t) => t.replace(/[^\p{L}\p{N}\p{M}_-]/gu, "")).filter((t) => Array.from(t).length >= 3);
  if (!usable.length) return "";
  return usable.map((t) => `"${t}"`).join(" AND ");
}

export async function listChapterBookmarks(env: Env, chapterId: number): Promise<BookmarkRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT b.*, cv.version_num FROM bookmarks b
       LEFT JOIN chapter_versions cv ON cv.id = b.version_id
      WHERE b.chapter_id = ? ORDER BY b.paragraph_index ASC, b.char_offset ASC, b.id ASC`,
  )
    .bind(chapterId)
    .all<Record<string, unknown>>();
  return (results ?? []).map(mapBookmark);
}

export interface WorkBookmark extends BookmarkRow {
  chapterSlug: string;
  chapterTitle: string;
  volumeNum: number;
  chapterNumber: number;
  versionNum: number;
}

export async function listWorkBookmarks(env: Env, workSlug: string): Promise<WorkBookmark[] | null> {
  const work = await env.DB.prepare(`SELECT id FROM works WHERE slug = ? AND archived_at IS NULL`)
    .bind(workSlug)
    .first<{ id: number }>();
  if (!work) return null;
  const { results } = await env.DB.prepare(
    `SELECT b.*, c.slug AS chapter_slug, c.title AS chapter_title, c.volume_num, c.chapter_number,
            cv.version_num
       FROM bookmarks b
       JOIN chapters c ON c.id = b.chapter_id
       LEFT JOIN chapter_versions cv ON cv.id = b.version_id
      WHERE b.work_id = ? AND c.archived_at IS NULL
      ORDER BY c.volume_num ASC, c.chapter_number ASC, b.paragraph_index ASC, b.char_offset ASC, b.id ASC`,
  )
    .bind(Number(work.id))
    .all<Record<string, unknown>>();
  return (results ?? []).map((r) => ({
    ...mapBookmark(r),
    chapterSlug: String(r.chapter_slug),
    chapterTitle: String(r.chapter_title),
    volumeNum: Number(r.volume_num),
    chapterNumber: Number(r.chapter_number),
    versionNum: Number(r.version_num ?? 0),
  }));
}

export function mapBookmark(r: Record<string, unknown>): BookmarkRow {
  return {
    id: Number(r.id),
    work_id: Number(r.work_id),
    chapter_id: Number(r.chapter_id),
    version_id: Number(r.version_id),
    kind: r.kind as "place" | "highlight",
    paragraph_index: Number(r.paragraph_index ?? 0),
    char_offset: Number(r.char_offset ?? 0),
    scroll_ratio: Number(r.scroll_ratio ?? 0),
    quote_exact: (r.quote_exact as string | null) ?? null,
    quote_prefix: (r.quote_prefix as string | null) ?? null,
    quote_suffix: (r.quote_suffix as string | null) ?? null,
    label: (r.label as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    color: (r.color as string | null) ?? null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    ...(r.version_num != null ? { version_num: Number(r.version_num) } : {}),
  };
}

export async function listGlobalBookmarks(
  env: Env,
  opts: { kind?: string; label?: string; q?: string; cursor: { createdAt: string; id: number } | null; limit: number },
): Promise<{ items: (BookmarkRow & { workSlug: string; workTitle: string; chapterSlug: string; chapterTitle: string })[]; nextCursor: string | null }> {
  const where: string[] = ["w.archived_at IS NULL", "c.archived_at IS NULL"];
  const binds: unknown[] = [];
  if (opts.kind) {
    where.push("b.kind = ?");
    binds.push(opts.kind);
  }
  if (opts.label) {
    where.push("COALESCE(b.label, '') = ?");
    binds.push(opts.label);
  }
  if (opts.q) {
    // `instr` rather than LIKE: D1 caps a LIKE pattern at 50 bytes, so a
    // longer CJK query would fail instead of returning no rows.
    where.push(
      "(instr(lower(COALESCE(b.label, '')), lower(?)) > 0 OR instr(lower(COALESCE(b.note, '')), lower(?)) > 0 OR instr(lower(COALESCE(b.quote_exact, '')), lower(?)) > 0)",
    );
    binds.push(opts.q, opts.q, opts.q);
  }
  if (opts.cursor) {
    where.push("(b.created_at < ? OR (b.created_at = ? AND b.id < ?))");
    binds.push(opts.cursor.createdAt, opts.cursor.createdAt, opts.cursor.id);
  }
  const limit = clampInt(opts.limit, 1, 100, 50);
  const { results } = await env.DB.prepare(
    `SELECT b.*, w.slug AS work_slug, w.title AS work_title,
            c.slug AS chapter_slug, c.title AS chapter_title
       FROM bookmarks b
       JOIN works w ON w.id = b.work_id
       JOIN chapters c ON c.id = b.chapter_id
      WHERE ${where.join(" AND ")}
      ORDER BY b.created_at DESC, b.id DESC LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<Record<string, unknown>>();
  const rows = results ?? [];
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
    items,
    nextCursor:
      hasMore && last ? encodeCursor({ createdAt: String(last.created_at), id: Number(last.id) }) : null,
  };
}

export async function createBookmark(
  env: Env,
  input: {
    workId: number;
    chapterId: number;
    versionId?: number;
    kind: "place" | "highlight";
    paragraphIndex: number;
    charOffset: number;
    scrollRatio: number;
    quoteExact?: string | null;
    quotePrefix?: string | null;
    quoteSuffix?: string | null;
    label?: string | null;
    note?: string | null;
    color?: string | null;
  },
): Promise<BookmarkRow | { error: string; status: number }> {
  const chapter = await env.DB.prepare(
    `SELECT c.id, c.work_id, c.active_version_id, c.archived_at FROM chapters c WHERE c.id = ?`,
  )
    .bind(input.chapterId)
    .first<{ id: number; work_id: number; active_version_id: number | null; archived_at: string | null }>();
  if (!chapter) return { error: "Chapter not found", status: 404 };
  if (chapter.work_id !== input.workId) return { error: "Chapter does not belong to work", status: 400 };

  let versionId = input.versionId ?? chapter.active_version_id ?? 0;
  const version = await env.DB.prepare(`SELECT id FROM chapter_versions WHERE id = ? AND chapter_id = ?`)
    .bind(versionId, input.chapterId)
    .first<{ id: number }>();
  if (!version) {
    if (input.versionId != null) return { error: "versionId does not belong to this chapter", status: 400 };
    if (chapter.active_version_id == null) return { error: "Chapter has no version", status: 400 };
    versionId = chapter.active_version_id;
  }

  const ts = nowIso();
  const result = await env.DB.prepare(
    `INSERT INTO bookmarks
       (work_id, chapter_id, version_id, kind, paragraph_index, char_offset, scroll_ratio,
        quote_exact, quote_prefix, quote_suffix, label, note, color, created_at, updated_at, sync_uid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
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
      crypto.randomUUID(),
    )
    .run();
  const id = Number(result.meta?.last_row_id);
  const row = await env.DB.prepare(`SELECT * FROM bookmarks WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  if (!row) return { error: "Bookmark creation failed", status: 500 };
  return mapBookmark(row);
}

export async function updateBookmark(
  env: Env,
  id: number,
  patch: {
    label?: string | null;
    note?: string | null;
    color?: string | null;
    paragraphIndex?: number;
    charOffset?: number;
    scrollRatio?: number;
    versionId?: number;
  },
): Promise<BookmarkRow | { error: string; status: number }> {
  const existing = await env.DB.prepare(`SELECT * FROM bookmarks WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  if (!existing) return { error: "Bookmark not found", status: 404 };

  const sets: string[] = [];
  const binds: unknown[] = [];
  const push = (col: string, value: unknown) => {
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
    const v = await env.DB.prepare(`SELECT id FROM chapter_versions WHERE id = ? AND chapter_id = ?`)
      .bind(patch.versionId, Number(existing.chapter_id))
      .first<{ id: number }>();
    if (!v) return { error: "versionId does not belong to this chapter", status: 400 };
    push("version_id", patch.versionId);
  }
  if (!sets.length) return mapBookmark(existing);
  push("updated_at", nowIso());
  await env.DB.prepare(`UPDATE bookmarks SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id).run();
  const row = await env.DB.prepare(`SELECT * FROM bookmarks WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  return row ? mapBookmark(row) : { error: "Bookmark not found", status: 404 };
}

export async function deleteBookmark(env: Env, id: number): Promise<boolean> {
  const now = nowIso();
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
       SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE id = ? AND sync_uid IS NOT NULL`,
    ).bind(now, id),
    env.DB.prepare(`DELETE FROM bookmarks WHERE id = ?`).bind(id),
  ]);
  return Number(results?.[1]?.meta?.changes ?? 0) > 0;
}

// ---- Tag API -----------------------------------------------------------------
//
// Names are canonical (see tagTokens), so `Foo` and 歷史 never reach the table.
// Rename and merge are the same operation: if the target name exists the
// source's work_tags rows are unioned into it (from_cli / from_web OR'd per
// work), then the source row is removed.

/** Names stored before the canonical shape existed are still editable by hand. */
function tagLookupName(value: unknown): string | null {
  return normalizeTag(value) ?? String(value ?? "").normalize("NFC").trim();
}

/**
 * Resolve tag names through `tag_aliases`: each name becomes the name of the
 * tag it aliases, or stays itself when it is not an alias. Chains are followed
 * (the API never writes one — an alias always points at a real tag — but a
 * hand-edited row must not loop forever), with a visited set as the backstop.
 * Order is kept and duplicates collapse, so `["old", "new"]` where both mean
 * `new` resolves to a single entry.
 */
export async function resolveTagNames(env: Env, names: string[]): Promise<string[]> {
  const aliases = new Map<string, string>();
  const wanted = new Set(names);
  while (wanted.size) {
    const batch = [...wanted];
    wanted.clear();
    const placeholders = batch.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT ta.alias AS alias, t.name AS name
         FROM tag_aliases ta JOIN tags t ON t.id = ta.tag_id
        WHERE ta.alias IN (${placeholders})`,
    )
      .bind(...batch)
      .all<{ alias: string; name: string }>();
    for (const row of results ?? []) {
      const alias = String(row.alias);
      const target = String(row.name);
      aliases.set(alias, target);
      // A chain link we have not fetched yet: `alias -> target -> …`.
      if (!aliases.has(target) && !batch.includes(target)) wanted.add(target);
    }
  }
  const out: string[] = [];
  for (const name of names) {
    let current = name;
    const seen = new Set<string>();
    while (aliases.has(current) && !seen.has(current)) {
      seen.add(current);
      current = aliases.get(current)!;
    }
    if (!out.includes(current)) out.push(current);
  }
  return out;
}

/** One name through the alias table; null for empty input. */
export async function resolveTagName(env: Env, raw: unknown): Promise<string | null> {
  const lookup = tagLookupName(raw);
  if (!lookup) return null;
  const [resolved] = await resolveTagNames(env, [lookup]);
  return resolved ?? lookup;
}

export async function createTag(
  env: Env,
  input: { name: unknown; category?: unknown },
): Promise<{ ok: true; name: string; category: string } | ErrorResult> {
  const typed = normalizeTag(input.name);
  if (!typed) return fail(400, TAG_SHAPE);
  // Creating by an alias name creates nothing: the tag it names already exists.
  const name = (await resolveTagName(env, typed)) ?? typed;
  const rawCategory = typeof input.category === "string" ? input.category.trim() : "";
  const category = (rawCategory || "general").slice(0, 64);
  await env.DB.prepare(`INSERT OR IGNORE INTO tags (name, category) VALUES (?, ?)`).bind(name, category).run();
  const row = await env.DB.prepare(`SELECT name, COALESCE(category, 'general') AS category FROM tags WHERE name = ?`)
    .bind(name)
    .first<{ name: string; category: string }>();
  return { ok: true, name: String(row?.name ?? name), category: String(row?.category ?? "general") };
}

export async function renameTag(
  env: Env,
  fromRaw: unknown,
  toRaw: unknown,
): Promise<{ ok: true; name: string; merged: boolean; moves: number } | ErrorResult> {
  const fromLookup = tagLookupName(fromRaw);
  const toLookup = normalizeTag(toRaw);
  if (!fromLookup || !toLookup) return fail(400, TAG_SHAPE);
  // Both sides resolve aliases first: renaming *to* an alias merges into the
  // tag it names, and renaming *from* an alias renames that tag (its aliases
  // point at the row, so they follow).
  const from = (await resolveTagName(env, fromLookup)) ?? fromLookup;
  const to = (await resolveTagName(env, toLookup)) ?? toLookup;
  if (from === to) return { ok: true, name: to, merged: false, moves: 0 };

  const source = await env.DB.prepare(`SELECT id FROM tags WHERE name = ?`).bind(from).first<{ id: number }>();
  if (!source) return fail(404, "Tag not found");
  const sourceId = Number(source.id);
  const target = await env.DB.prepare(`SELECT id FROM tags WHERE name = ?`).bind(to).first<{ id: number }>();

  if (!target) {
    await env.DB.prepare(`UPDATE tags SET name = ? WHERE id = ?`).bind(to, sourceId).run();
    return { ok: true, name: to, merged: false, moves: 0 };
  }

  const targetId = Number(target.id);
  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM work_tags WHERE tag_id = ?`)
    .bind(sourceId)
    .first<{ n: number }>();
  await env.DB.batch([
    // Works that only had the source tag get it attached to the target.
    env.DB.prepare(
      `INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_cli, from_web)
       SELECT work_id, ?, from_cli, from_web FROM work_tags WHERE tag_id = ?`,
    ).bind(targetId, sourceId),
    // Works that had both get the union of the two ownership flags.
    env.DB.prepare(
      `UPDATE work_tags SET
         from_cli = MAX(from_cli, COALESCE((SELECT f.from_cli FROM work_tags f
                       WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0)),
         from_web = MAX(from_web, COALESCE((SELECT f.from_web FROM work_tags f
                       WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0))
       WHERE tag_id = ?`,
    ).bind(sourceId, sourceId, targetId),
    env.DB.prepare(`DELETE FROM work_tags WHERE tag_id = ?`).bind(sourceId),
    // Aliases of the source follow it onto the survivor, and the source's own
    // name becomes an alias of the survivor — typing the old name afterwards
    // keeps landing here (canonical names only; a legacy name has no alias row).
    env.DB.prepare(`UPDATE tag_aliases SET tag_id = ? WHERE tag_id = ?`).bind(targetId, sourceId),
    ...(normalizeTag(from) === from
      ? [env.DB.prepare(`INSERT OR IGNORE INTO tag_aliases (alias, tag_id) VALUES (?, ?)`).bind(from, targetId)]
      : []),
    env.DB.prepare(`DELETE FROM tags WHERE id = ?`).bind(sourceId),
  ]);
  return { ok: true, name: to, merged: true, moves: Number(countRow?.n ?? 0) };
}

/** One merge folds at most this many tags; the manager cannot offer more. */
const MAX_TAG_MERGE_SOURCES = 24;

/**
 * Many-to-one merge: every named source is re-attributed onto `to` and removed,
 * in one atomic batch. The pairwise rename above is the same operation for a
 * single source, so the statement shapes are shared — including the flag union,
 * which is what keeps a `work.yaml` tag from turning into a browser tag when its
 * duplicate is folded away.
 *
 * The target may not exist yet (it is then created as `general`), and may be
 * listed among the sources: merging a tag into itself is a no-op, so such an
 * entry is dropped rather than rejected.
 */
export async function mergeTags(
  env: Env,
  input: { from: unknown; to: unknown },
): Promise<{ ok: true; name: string; sources: number; moves: number } | ErrorResult> {
  const toTyped = normalizeTag(input.to);
  if (!toTyped) return fail(400, `tag name must be 1-${MAX_TAG_CHARS} characters`);
  // A target (or source) named by an alias means the tag the alias names.
  const to = (await resolveTagName(env, toTyped)) ?? toTyped;
  if (!Array.isArray(input.from)) return fail(400, "tags must be an array of strings");
  if (input.from.length < 2 || input.from.length > MAX_TAG_MERGE_SOURCES) {
    return fail(400, `merging needs 2-${MAX_TAG_MERGE_SOURCES} tags`);
  }

  const sources: string[] = [];
  for (const raw of input.from) {
    if (typeof raw !== "string") return fail(400, "tags must be an array of strings");
    // Sources may be legacy rows the taxonomy still reports by their old name.
    const name = tagLookupName(raw);
    if (!name) return fail(400, `tag must be 1-${MAX_TAG_CHARS} characters: ${raw.slice(0, 40)}`);
    if (name === to || sources.includes(name)) continue;
    sources.push(name);
  }
  // Sources may be alias names; fold those onto the tags they name, drop any
  // that resolve onto the survivor itself, then re-check we still fold something.
  const resolvedSources = (await resolveTagNames(env, sources)).filter((name) => name !== to);
  sources.length = 0;
  sources.push(...resolvedSources);
  if (!sources.length) return fail(400, "Select at least one other tag to merge");
  const placeholders = sources.map(() => "?").join(", ");

  const found = await env.DB.prepare(`SELECT id, name FROM tags WHERE name IN (${placeholders})`)
    .bind(...sources)
    .all<{ id: number; name: string }>();
  const ids = new Map((found.results ?? []).map((row) => [String(row.name), Number(row.id)]));
  for (const name of sources) {
    if (!ids.has(name)) return fail(404, `Tag not found: ${name}`);
  }

  // Counted before anything moves: `moves` is what the sources held.
  const sourceIds = sources.map((name) => Number(ids.get(name)));
  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM work_tags WHERE tag_id IN (${sources.map(() => "?").join(", ")})`,
  )
    .bind(...sourceIds)
    .first<{ n: number }>();

  const statements = [
    // Idempotent, so an existing target keeps its own category.
    env.DB.prepare(`INSERT OR IGNORE INTO tags (name, category) VALUES (?, 'general')`).bind(to),
  ];
  for (const [index, name] of sources.entries()) {
    const sourceId = sourceIds[index];
    statements.push(
      // Works that only had this source get it attached to the target. The target
      // id is read inside the statement because the row may be this batch's own.
      env.DB.prepare(
        `INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_cli, from_web)
         SELECT work_id, (SELECT id FROM tags WHERE name = ?), from_cli, from_web
           FROM work_tags WHERE tag_id = ?`,
      ).bind(to, sourceId),
      // Works that had both get the union of the two ownership flags. This reads
      // the source rows, so it runs before they are deleted.
      env.DB.prepare(
        `UPDATE work_tags SET
           from_cli = MAX(from_cli, COALESCE((SELECT f.from_cli FROM work_tags f
                         WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0)),
           from_web = MAX(from_web, COALESCE((SELECT f.from_web FROM work_tags f
                         WHERE f.work_id = work_tags.work_id AND f.tag_id = ?), 0))
         WHERE tag_id = (SELECT id FROM tags WHERE name = ?)`,
      ).bind(sourceId, sourceId, to),
      env.DB.prepare(`DELETE FROM work_tags WHERE tag_id = ?`).bind(sourceId),
      // The source's aliases move to the survivor, and a canonical source name
      // becomes an alias of it — as in renameTag's merge path.
      env.DB.prepare(
        `UPDATE tag_aliases SET tag_id = (SELECT id FROM tags WHERE name = ?) WHERE tag_id = ?`,
      ).bind(to, sourceId),
      ...(normalizeTag(name) === name
        ? [
            env.DB.prepare(
              `INSERT OR IGNORE INTO tag_aliases (alias, tag_id)
               SELECT ?, id FROM tags WHERE name = ?`,
            ).bind(name, to),
          ]
        : []),
      env.DB.prepare(`DELETE FROM tags WHERE id = ?`).bind(sourceId),
    );
  }
  await env.DB.batch(statements);

  return { ok: true, name: to, sources: sources.length, moves: Number(countRow?.n ?? 0) };
}

export async function deleteTag(
  env: Env,
  nameRaw: unknown,
  { force = false }: { force?: boolean } = {},
): Promise<{ ok: true; name: string; usage: number } | (ErrorResult & { usage?: number })> {
  const lookup = tagLookupName(nameRaw);
  if (!lookup) return fail(400, TAG_SHAPE);
  // Deleting by an alias deletes the tag it names (and its aliases with it).
  const name = (await resolveTagName(env, lookup)) ?? lookup;
  const tag = await env.DB.prepare(`SELECT id FROM tags WHERE name = ?`).bind(name).first<{ id: number }>();
  if (!tag) return fail(404, "Tag not found");
  const tagId = Number(tag.id);
  const usageRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM work_tags WHERE tag_id = ?`)
    .bind(tagId)
    .first<{ n: number }>();
  const usage = Number(usageRow?.n ?? 0);
  if (usage > 0 && !force) {
    return { ...fail(409, `Tag is used by ${usage} work(s); pass force=1 to remove it everywhere`), usage };
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM work_tags WHERE tag_id = ?`).bind(tagId),
    env.DB.prepare(`DELETE FROM tags WHERE id = ?`).bind(tagId),
  ]);
  return { ok: true, name, usage };
}

/**
 * Point a typed name at an existing tag. The alias must be one canonical tag
 * and must not already be a tag (merge or delete that first — a name is never
 * both); pointing an existing alias at another tag simply moves it.
 */
export async function createTagAlias(
  env: Env,
  input: { alias: unknown; tag: unknown },
): Promise<{ ok: true; alias: string; tag: string } | ErrorResult> {
  const alias = normalizeTag(input.alias);
  if (!alias) return fail(400, TAG_SHAPE);
  const targetLookup = tagLookupName(input.tag);
  if (!targetLookup) return fail(400, TAG_SHAPE);
  const targetName = (await resolveTagName(env, targetLookup)) ?? targetLookup;
  const target = await env.DB.prepare(`SELECT id FROM tags WHERE name = ?`)
    .bind(targetName)
    .first<{ id: number }>();
  if (!target) return fail(404, `Tag not found: ${targetName}`);
  if (alias === targetName) return fail(400, `"${alias}" is already that tag's name`);
  const asTag = await env.DB.prepare(`SELECT id FROM tags WHERE name = ?`).bind(alias).first<{ id: number }>();
  if (asTag) return fail(409, `"${alias}" is already a tag; merge or delete it first`);
  await env.DB.prepare(
    `INSERT INTO tag_aliases (alias, tag_id) VALUES (?, ?)
     ON CONFLICT(alias) DO UPDATE SET tag_id = excluded.tag_id`,
  )
    .bind(alias, Number(target.id))
    .run();
  return { ok: true, alias, tag: targetName };
}

/** Remove one alias. The tag it named, and its works, are untouched. */
export async function deleteTagAlias(
  env: Env,
  aliasRaw: unknown,
): Promise<{ ok: true; alias: string } | ErrorResult> {
  const alias = tagLookupName(aliasRaw);
  if (!alias) return fail(400, TAG_SHAPE);
  const res = await env.DB.prepare(`DELETE FROM tag_aliases WHERE alias = ?`).bind(alias).run();
  if (Number(res.meta?.changes ?? 0) === 0) return fail(404, "Alias not found");
  return { ok: true, alias };
}

/** Works deleted per batch statement group; well under D1's variable limit. */
const DELETE_WORKS_CHUNK = 100;

/**
 * Permanently delete every work carrying a tag — the bulk form of
 * `deleteWork`, chunked so a tag on hundreds of works still fits D1's limits.
 * The tag itself (and its aliases) survives the sweep, now on zero works;
 * deleting the tag afterwards is `deleteTag`'s job. Archived works go too:
 * they are works under the tag, just hidden from the shelf.
 */
export async function deleteWorksByTag(
  env: Env,
  nameRaw: unknown,
): Promise<{ ok: true; name: string; deleted: number; slugs: string[] } | ErrorResult> {
  const lookup = tagLookupName(nameRaw);
  if (!lookup) return fail(400, TAG_SHAPE);
  const name = (await resolveTagName(env, lookup)) ?? lookup;
  const tag = await env.DB.prepare(`SELECT id FROM tags WHERE name = ?`).bind(name).first<{ id: number }>();
  if (!tag) return fail(404, "Tag not found");

  const { results } = await env.DB.prepare(
    `SELECT w.id, w.slug, w.cover_r2_key
       FROM works w JOIN work_tags wt ON wt.work_id = w.id
      WHERE wt.tag_id = ? ORDER BY w.id`,
  )
    .bind(Number(tag.id))
    .all<{ id: number; slug: string; cover_r2_key: string | null }>();
  const works = results ?? [];
  if (!works.length) return { ok: true, name, deleted: 0, slugs: [] };

  const r2Keys: (string | null)[] = works.map((row) => row.cover_r2_key);
  for (let at = 0; at < works.length; at += DELETE_WORKS_CHUNK) {
    const ids = works.slice(at, at + DELETE_WORKS_CHUNK).map((row) => Number(row.id));
    const marks = ids.map(() => "?").join(", ");
    const [versions, covers, art] = await Promise.all([
      env.DB.prepare(
        `SELECT cv.r2_key FROM chapter_versions cv JOIN chapters c ON c.id = cv.chapter_id
          WHERE c.work_id IN (${marks}) AND cv.r2_key IS NOT NULL`,
      ).bind(...ids).all<{ r2_key: string }>(),
      env.DB.prepare(`SELECT r2_key FROM work_covers WHERE work_id IN (${marks})`).bind(...ids).all<{ r2_key: string }>(),
      env.DB.prepare(
        `SELECT pi.r2_key FROM paragraph_illustrations pi JOIN chapters c ON c.id = pi.chapter_id
          WHERE c.work_id IN (${marks})`,
      ).bind(...ids).all<{ r2_key: string }>(),
    ]);
    r2Keys.push(
      ...(versions.results ?? []).map((row) => row.r2_key),
      ...(covers.results ?? []).map((row) => row.r2_key),
      ...(art.results ?? []).map((row) => row.r2_key),
    );
  }

  for (let at = 0; at < works.length; at += DELETE_WORKS_CHUNK) {
    const chunk = works.slice(at, at + DELETE_WORKS_CHUNK);
    const idMarks = chunk.map(() => "?").join(", ");
    const slugMarks = chunk.map(() => "?").join(", ");
    const ids = chunk.map((row) => Number(row.id));
    const slugs = chunk.map((row) => String(row.slug));
    const now = nowIso();
    await env.DB.batch([
      // FTS is a virtual table: no foreign keys and no cascades (as in deleteWork).
      env.DB.prepare(`DELETE FROM chapters_fts WHERE work_slug IN (${slugMarks})`).bind(...slugs),
      env.DB.prepare(
        `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
         SELECT sync_uid, 'bookmarks', ? FROM bookmarks WHERE work_id IN (${idMarks}) AND sync_uid IS NOT NULL`,
      ).bind(now, ...ids),
      env.DB.prepare(`DELETE FROM bookmarks WHERE work_id IN (${idMarks})`).bind(...ids),
      env.DB.prepare(
        `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
         SELECT sync_uid, 'reading_progress', ? FROM reading_progress
          WHERE work_id IN (${idMarks}) AND sync_uid IS NOT NULL`,
      ).bind(now, ...ids),
      env.DB.prepare(`DELETE FROM reading_progress WHERE work_id IN (${idMarks})`).bind(...ids),
      env.DB.prepare(
        `DELETE FROM paragraph_illustrations WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id IN (${idMarks}))`,
      ).bind(...ids),
      env.DB.prepare(
        `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
         SELECT sync_uid, 'chapter_versions', ? FROM chapter_versions
          WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id IN (${idMarks})) AND sync_uid IS NOT NULL`,
      ).bind(now, ...ids),
      env.DB.prepare(
        `DELETE FROM chapter_versions WHERE chapter_id IN (SELECT id FROM chapters WHERE work_id IN (${idMarks}))`,
      ).bind(...ids),
      env.DB.prepare(
        `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
         SELECT sync_uid, 'chapters', ? FROM chapters WHERE work_id IN (${idMarks}) AND sync_uid IS NOT NULL`,
      ).bind(now, ...ids),
      env.DB.prepare(`DELETE FROM chapters WHERE work_id IN (${idMarks})`).bind(...ids),
      env.DB.prepare(`DELETE FROM collection_works WHERE work_id IN (${idMarks})`).bind(...ids),
      env.DB.prepare(`DELETE FROM work_tags WHERE work_id IN (${idMarks})`).bind(...ids),
      env.DB.prepare(`DELETE FROM work_covers WHERE work_id IN (${idMarks})`).bind(...ids),
      env.DB.prepare(
        `INSERT OR REPLACE INTO sync_tombstones (sync_uid, table_name, deleted_at)
         SELECT sync_uid, 'works', ? FROM works WHERE id IN (${idMarks}) AND sync_uid IS NOT NULL`,
      ).bind(now, ...ids),
      env.DB.prepare(`DELETE FROM works WHERE id IN (${idMarks})`).bind(...ids),
    ]);
  }
  await deleteStoredBodies(env, r2Keys);
  return { ok: true, name, deleted: works.length, slugs: works.map((row) => String(row.slug)) };
}

export async function getTaxonomy(env: Env): Promise<{
  tags: { name: string; category: string; count: number; aliases: string[] }[];
  collections: { slug: string; title: string; count: number }[];
}> {
  const [aliasRows, tagRows, collectionRows] = await Promise.all([
    env.DB.prepare(
      `SELECT ta.tag_id, ta.alias FROM tag_aliases ta ORDER BY ta.alias ASC`,
    ).all<{ tag_id: number; alias: string }>(),
    env.DB.prepare(
      `SELECT t.id, t.name, COALESCE(t.category, 'general') AS category, COUNT(w.id) AS count
         FROM tags t
         LEFT JOIN work_tags wt ON wt.tag_id = t.id
         LEFT JOIN works w ON w.id = wt.work_id AND w.archived_at IS NULL
        GROUP BY t.id ORDER BY count DESC, t.name ASC`,
    ).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT c.slug, c.title, COUNT(w.id) AS count
         FROM collections c
         LEFT JOIN collection_works cw ON cw.collection_id = c.id
         LEFT JOIN works w ON w.id = cw.work_id AND w.archived_at IS NULL
        GROUP BY c.id ORDER BY count DESC, c.title ASC`,
    ).all<Record<string, unknown>>(),
  ]);
  const aliasesByTag = new Map<number, string[]>();
  for (const row of aliasRows.results ?? []) {
    const list = aliasesByTag.get(Number(row.tag_id)) ?? [];
    list.push(String(row.alias));
    aliasesByTag.set(Number(row.tag_id), list);
  }
  return {
    tags: (tagRows.results ?? []).map((r) => ({
      name: String(r.name),
      category: String(r.category ?? "general"),
      count: Number(r.count ?? 0),
      aliases: aliasesByTag.get(Number(r.id)) ?? [],
    })),
    collections: (collectionRows.results ?? []).map((r) => ({
      slug: String(r.slug),
      title: String(r.title),
      count: Number(r.count ?? 0),
    })),
  };
}

export async function getWorkRow(env: Env, slug: string): Promise<WorkRow | null> {
  return await env.DB.prepare(`SELECT * FROM works WHERE slug = ?`).bind(slug).first<WorkRow>();
}

export async function getChapterRow(env: Env, id: number): Promise<ChapterRow | null> {
  return await env.DB.prepare(`SELECT * FROM chapters WHERE id = ?`).bind(id).first<ChapterRow>();
}
