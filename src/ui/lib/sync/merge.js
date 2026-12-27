/**
 * Pure merge rules for the local-first sync core.
 *
 * A sync record is a plain row-shaped object:
 *   { table, sync_uid, updated_at, ...columns }
 * Tombstones mirror the `sync_tombstones` table:
 *   { sync_uid, table_name, deleted_at }
 *
 * Rules:
 *   - Most tables are last-write-wins (LWW): newer `updated_at` wins; a tie is
 *     broken by the lexicographically greater `sync_uid`.
 *   - `chapter_versions` are immutable and append-only: union by chapter
 *     identity and content hash, then the active version per chapter is the one
 *     with the greatest `version_num`.
 *   - Tombstones are final for a `sync_uid`: a deleted row is never resurrected
 *     by a late update carrying the same identity.
 *   - `reading_progress` is one row per work and also resolves by LWW.
 *
 * Every function is pure and returns new arrays/objects (or the winning input
 * record); nothing mutates its arguments.
 */

export const MERGE_RULES = Object.freeze({
  works: "lww",
  chapters: "lww",
  chapter_versions: "versions",
  bookmarks: "lww",
  reading_progress: "progress",
});

/** Stable JSON used only as a deterministic final tie-break. */
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function timeOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value) return 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function uidOf(record) {
  return String(record?.sync_uid ?? record?.uid ?? "");
}

function tableOf(record) {
  return String(record?.table ?? record?.table_name ?? "");
}

/**
 * Compare two LWW records. >0 means `a` wins, <0 means `b` wins, 0 means the
 * records are indistinguishable. Ties beyond `sync_uid` use canonical JSON so
 * the result never depends on argument order.
 */
export function compareLww(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  const ta = timeOf(a.updated_at ?? a.created_at);
  const tb = timeOf(b.updated_at ?? b.created_at);
  if (ta !== tb) return ta > tb ? 1 : -1;
  const ua = uidOf(a);
  const ub = uidOf(b);
  if (ua !== ub) return ua > ub ? 1 : -1;
  const ca = stableStringify(a);
  const cb = stableStringify(b);
  if (ca === cb) return 0;
  return ca > cb ? 1 : -1;
}

function collectionKey(record) {
  return `${tableOf(record)}\u0000${uidOf(record)}`;
}

function mergeLwwCollection(local, remote) {
  const winners = new Map();
  for (const record of [...(local ?? []), ...(remote ?? [])]) {
    if (!record) continue;
    const key = collectionKey(record);
    const current = winners.get(key);
    if (!current || compareLww(record, current) > 0) winners.set(key, record);
  }
  return [...winners.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, record]) => record);
}

/**
 * LWW merge. With two records, returns the winning record. With two arrays,
 * unions them by `(table, sync_uid)` and picks the LWW winner per identity.
 */
export function mergeLww(local, remote) {
  if (local == null) return remote ?? null;
  if (remote == null) return local ?? null;
  const localIsArray = Array.isArray(local);
  const remoteIsArray = Array.isArray(remote);
  if (localIsArray || remoteIsArray) {
    if (!localIsArray || !remoteIsArray) {
      throw new TypeError("mergeLww expects two records or two arrays");
    }
    return mergeLwwCollection(local, remote);
  }
  return compareLww(local, remote) >= 0 ? local : remote;
}

function versionHash(version) {
  const hash = version?.content_hash ?? version?.sha ?? version?.hash ?? version?.contentHash;
  if (hash != null && String(hash) !== "") return String(hash);
  return `nohash:${stableStringify(version ?? null)}`;
}

function chapterKeyOf(version) {
  const chapter =
    version?.chapter_sync_uid ??
    version?.chapter_uid ??
    version?.chapter_id ??
    version?.chapter;
  if (chapter != null && String(chapter) !== "") return String(chapter);
  return "";
}

function chapterMatches(version, chapter) {
  const key = chapterKeyOf(version);
  const wanted =
    chapter !== null && typeof chapter === "object" ? chapterKeyOf(chapter) : String(chapter ?? "");
  return key === wanted;
}

function compareVersions(a, b) {
  const na = Number(a?.version_num ?? 0);
  const nb = Number(b?.version_num ?? 0);
  if (na !== nb) return na > nb ? 1 : -1;
  const ta = timeOf(a?.updated_at ?? a?.created_at);
  const tb = timeOf(b?.updated_at ?? b?.created_at);
  if (ta !== tb) return ta > tb ? 1 : -1;
  const ua = uidOf(a);
  const ub = uidOf(b);
  if (ua !== ub) return ua > ub ? 1 : -1;
  const ca = stableStringify(a ?? null);
  const cb = stableStringify(b ?? null);
  if (ca === cb) return 0;
  return ca > cb ? 1 : -1;
}

/**
 * Append-only chapter version union. Versions with the same content hash in
 * the same chapter are one snapshot even if two devices assigned different
 * local version numbers; the deterministic winner is the one with the greater
 * version metadata.
 */
export function mergeVersions(local, remote) {
  const bySnapshot = new Map();
  for (const version of [...(local ?? []), ...(remote ?? [])]) {
    if (!version) continue;
    const snapshot = `${chapterKeyOf(version)}\u0000${versionHash(version)}`;
    const current = bySnapshot.get(snapshot);
    if (!current || compareVersions(version, current) > 0) bySnapshot.set(snapshot, version);
  }
  return [...bySnapshot.entries()]
    .sort(([ka, a], [kb, b]) => {
      const ca = chapterKeyOf(a);
      const cb = chapterKeyOf(b);
      if (ca !== cb) return ca < cb ? -1 : 1;
      const na = Number(a?.version_num ?? 0);
      const nb = Number(b?.version_num ?? 0);
      if (na !== nb) return na - nb;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .map(([, version]) => version);
}

/**
 * The active chapter version is the one with the greatest version_num within a
 * chapter. Pass a chapter identity (`chapter_sync_uid`, `chapter_uid`,
 * `chapter_id`, or their string value) to select among mixed-chapter input.
 */
export function activeVersion(versions, chapter = null) {
  const list = (versions ?? []).filter(Boolean);
  if (chapter == null) {
    const chapters = new Set(list.map(chapterKeyOf));
    if (chapters.size > 1) {
      throw new TypeError("activeVersion requires a chapter when versions span multiple chapters");
    }
  }
  let winner = null;
  for (const version of list) {
    if (chapter != null && !chapterMatches(version, chapter)) continue;
    if (!winner || compareVersions(version, winner) > 0) winner = version;
  }
  return winner;
}

export const pickActiveVersion = activeVersion;

function progressKey(record) {
  const work =
    record?.work_sync_uid ??
    record?.work_uid ??
    record?.work_slug ??
    record?.work_id ??
    record?.work;
  if (work != null && String(work) !== "") return String(work);
  return uidOf(record);
}

function mergeProgressCollection(local, remote) {
  const winners = new Map();
  for (const record of [...(local ?? []), ...(remote ?? [])]) {
    if (!record) continue;
    const key = progressKey(record);
    const current = winners.get(key);
    if (!current || compareLww(record, current) > 0) winners.set(key, record);
  }
  return [...winners.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, record]) => record);
}

/**
 * Reading progress merge: one row per work, resolved by LWW. Two records return
 * the winner; two arrays union by work identity (`work_sync_uid`, then
 * `work_slug`, then `work_id`, falling back to `sync_uid`) and pick per work.
 */
export function mergeProgress(local, remote) {
  if (local == null) return remote ?? null;
  if (remote == null) return local ?? null;
  const localIsArray = Array.isArray(local);
  const remoteIsArray = Array.isArray(remote);
  if (localIsArray || remoteIsArray) {
    if (!localIsArray || !remoteIsArray) {
      throw new TypeError("mergeProgress expects two records or two arrays");
    }
    return mergeProgressCollection(local, remote);
  }
  return compareLww(local, remote) >= 0 ? local : remote;
}

function tombstoneUid(tombstone) {
  return String(tombstone?.sync_uid ?? tombstone?.uid ?? "");
}

function tombstoneTable(tombstone) {
  return String(tombstone?.table_name ?? tombstone?.table ?? "");
}

/**
 * Drop records covered by a tombstone. A tombstone is final for its
 * `(table_name, sync_uid)`: delete beats any late or concurrent upsert, even
 * one with a newer timestamp, because a deleted identity is never reused.
 *
 * `records` may be an array or an object keyed by table name. Array input
 * returns a filtered array; object input returns a filtered object.
 */
export function applyTombstones(records, tombstones = []) {
  const byTable = new Map();
  for (const tombstone of tombstones ?? []) {
    const uid = tombstoneUid(tombstone);
    if (!uid) continue;
    const table = tombstoneTable(tombstone);
    // A tombstone without table_name is malformed and must not drop records
    // from every table that happens to share the uid.
    if (!table) continue;
    if (!byTable.has(table)) byTable.set(table, new Set());
    byTable.get(table).add(uid);
  }

  const filterRecord = (record, groupTable) => {
    const uid = uidOf(record);
    if (!uid) return true;
    const table = groupTable || tableOf(record);
    if (!table) return true;
    return !(byTable.get(table)?.has(uid) ?? false);
  };

  if (Array.isArray(records)) {
    return records.filter((record) => filterRecord(record, ""));
  }
  if (records && typeof records === "object") {
    const out = {};
    for (const [table, list] of Object.entries(records)) {
      out[table] = Array.isArray(list) ? list.filter((record) => filterRecord(record, table)) : list;
    }
    return out;
  }
  return records;
}

/** Dispatch helper for a future sync-engine loop. */
export function mergeRecords(table, local, remote) {
  const rule = MERGE_RULES[table];
  if (rule === "versions") return mergeVersions(local, remote);
  if (rule === "progress") return mergeProgress(local, remote);
  if (rule === "lww") return mergeLww(local, remote);
  throw new Error(`no merge rule for table: ${table}`);
}
