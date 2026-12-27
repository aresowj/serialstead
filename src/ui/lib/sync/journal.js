/**
 * Local change journal for sync.
 *
 * Entries are deliberately tiny and transport-agnostic:
 *   { uid, table, op: "upsert" | "delete", updated_at, sha }
 *
 * `uid` is the row's `sync_uid`, `updated_at` is the ISO 8601 UTC change time
 * (for deletes the tombstone's `deleted_at`), and `sha` is a content digest for
 * cheap dedupe/echo detection. The journal stores metadata only; a sync engine
 * reads the current row from the local store by `(table, uid)` when pushing.
 */

import { sha256Hex } from "../slug.js";

const ENTRY_FIELDS = ["uid", "table", "op", "updated_at", "sha"];

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

/** Deterministic content digest for a record, ignoring local-only fields. */
export function recordSha(record) {
  const filtered = {};
  for (const key of Object.keys(record ?? {})) {
    if (key === "id" || key === "sha" || key === "op") continue;
    if (record[key] === undefined) continue;
    filtered[key] = record[key];
  }
  return sha256Hex(stableStringify(filtered));
}

const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function isIsoUtc(value) {
  if (typeof value !== "string") return false;
  const match = ISO_UTC_RE.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const millis = Number((match[7] ?? "").padEnd(3, "0"));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second &&
    date.getUTCMilliseconds() === millis
  );
}

/** Build a validated journal entry. */
export function createEntry(entry = {}) {
  const uid = String(entry.uid ?? entry.sync_uid ?? "");
  const table = String(entry.table ?? entry.table_name ?? "");
  const op = entry.op;
  if (!uid) throw new TypeError("journal entry requires uid");
  if (!table) throw new TypeError("journal entry requires table");
  if (op !== "upsert" && op !== "delete") {
    throw new TypeError('journal entry op must be "upsert" or "delete"');
  }
  const updated_at = entry.updated_at;
  if (!updated_at) throw new TypeError("journal entry requires updated_at");
  if (!isIsoUtc(updated_at)) {
    throw new TypeError("journal entry updated_at must be an ISO 8601 UTC timestamp");
  }
  const sha = String(entry.sha ?? "");
  return { uid, table, op, updated_at, sha };
}

/** Build a journal entry from a record or tombstone-shaped object. */
export function entryForRecord(record, op = "upsert") {
  if (op === "delete") {
    return createEntry({
      uid: record?.sync_uid ?? record?.uid,
      table: record?.table_name ?? record?.table,
      op: "delete",
      updated_at: record?.deleted_at ?? record?.updated_at,
      sha: record?.sha ?? "",
    });
  }
  return createEntry({
    uid: record?.sync_uid ?? record?.uid,
    table: record?.table ?? record?.table_name,
    op: "upsert",
    updated_at: record?.updated_at ?? record?.deleted_at,
    sha: record?.sha ?? recordSha(record),
  });
}

function timeOf(value) {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareEntries(a, b) {
  const ta = timeOf(a.updated_at);
  const tb = timeOf(b.updated_at);
  if (ta !== tb) return ta - tb;
  const rankA = a.op === "delete" ? 1 : 0;
  const rankB = b.op === "delete" ? 1 : 0;
  if (rankA !== rankB) return rankA - rankB;
  if (a.sha !== b.sha) return a.sha < b.sha ? -1 : 1;
  return 0;
}

/**
 * Keep one entry per `(table, uid)`: the newest `updated_at`, with a delete
 * winning a same-timestamp tie. Output is sorted chronologically then by
 * table/uid so batches are deterministic.
 */
export function dedupeEntries(entries = []) {
  const winners = new Map();
  for (const raw of entries) {
    const entry = createEntry(raw);
    const key = `${entry.table}\u0000${entry.uid}`;
    const current = winners.get(key);
    if (!current || compareEntries(entry, current) > 0) winners.set(key, entry);
  }
  return [...winners.values()].sort((a, b) => {
    const byTime = timeOf(a.updated_at) - timeOf(b.updated_at);
    if (byTime !== 0) return byTime;
    if (a.table !== b.table) return a.table < b.table ? -1 : 1;
    if (a.uid !== b.uid) return a.uid < b.uid ? -1 : 1;
    return 0;
  });
}

/** Split entries into fixed-size batches (the last one may be smaller). */
export function batchEntries(entries = [], maxSize = 100) {
  if (!Number.isInteger(maxSize) || maxSize < 1) {
    throw new RangeError("batch size must be a positive integer");
  }
  const normalized = entries.map(createEntry);
  const batches = [];
  for (let i = 0; i < normalized.length; i += maxSize) {
    batches.push(normalized.slice(i, i + maxSize));
  }
  return batches;
}

export const batchJournal = batchEntries;

/** Serialize journal entries to a versioned JSON document. */
export function serializeJournal(entries = []) {
  const normalized = entries.map(createEntry).map((entry) => {
    const out = {};
    for (const key of ENTRY_FIELDS) out[key] = entry[key];
    return out;
  });
  return JSON.stringify({ version: 1, entries: normalized });
}

/** Parse a journal document; accepts the versioned envelope or a bare array. */
export function deserializeJournal(raw) {
  if (raw == null || raw === "") return [];
  let parsed;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new SyntaxError(`invalid journal JSON: ${err.message}`);
    }
  } else {
    parsed = raw;
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.entries;
  if (!Array.isArray(list)) throw new TypeError("journal document must contain an entries array");
  return list.map(createEntry);
}
