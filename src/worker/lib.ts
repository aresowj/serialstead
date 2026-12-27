export interface Env {
  DB: D1Database;
  MEDIA_BUCKET?: R2Bucket;
  ASSETS: Fetcher;
  /** Workers AI, for the opt-in summary/tag assist and AI covers. */
  AI: Ai;
  APP_NAME?: string;
  APP_SHORT_NAME?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_BYPASS_ACCESS?: string;
  CLI_TOKEN?: string;
}

export type WorkKind = "novel" | "article" | "note";
export type WorkStatus = "ongoing" | "completed" | "oneshot";

export interface WorkRow {
  id: number;
  slug: string;
  title: string;
  author: string | null;
  kind: WorkKind;
  status: WorkStatus;
  summary: string | null;
  cover_r2_key: string | null;
  word_count_total: number;
  archived_at: string | null;
  lang: string | null;
  origin: string;
  favorite: number;
  created_at: string;
  updated_at: string;
}

export interface ChapterRow {
  id: number;
  work_id: number;
  volume_num: number;
  volume_label: string | null;
  chapter_number: number;
  slug: string;
  title: string;
  active_version_id: number | null;
  archived_at: string | null;
  updated_at: string;
}

export interface VersionRow {
  id: number;
  chapter_id: number;
  version_num: number;
  content_hash: string;
  storage_mode: "inline" | "r2";
  body_text: string | null;
  r2_key: string | null;
  word_count: number;
  source_filename: string;
  created_at: string;
}

export interface BookmarkRow {
  id: number;
  work_id: number;
  chapter_id: number;
  version_id: number;
  kind: "place" | "highlight";
  paragraph_index: number;
  char_offset: number;
  scroll_ratio: number;
  quote_exact: string | null;
  quote_prefix: string | null;
  quote_suffix: string | null;
  label: string | null;
  note: string | null;
  color: string | null;
  created_at: string;
  updated_at: string;
  version_num?: number;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function apiError(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

export function parseId(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function clampRatio(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

export function encodeCursor(payload: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor<T>(cursor: string | undefined, guard: (v: unknown) => v is T): T | null {
  if (!cursor) return null;
  try {
    const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return guard(value) ? value : null;
  } catch {
    return null;
  }
}
