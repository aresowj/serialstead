/**
 * Sync provider contract plus an in-memory reference implementation.
 *
 * A provider is a push/pull transport for sync records:
 *   {
 *     id: string,
 *     available(): Promise<boolean>,
 *     push(batch): Promise<{ token }>,
 *     pullSince(token): Promise<{ records, tombstones, token }>,
 *   }
 *
 * Canonical shapes:
 *   record:    { table, sync_uid, updated_at, ...columns }
 *   tombstone: { sync_uid, table_name, deleted_at }
 *   batch:     { records: [record...], tombstones: [tombstone...] }
 *              (a flat array of records/tombstones is also accepted)
 *
 * Tokens are opaque strings owned by the provider. Passing `null`/`undefined`
 * to `pullSince` requests everything the provider has.
 *
 * `MemoryProvider` is the reference server used by tests and the template for
 * future adapters (CloudKit, Google Drive). See docs/SYNC.md.
 */

import { compareLww } from "./merge.js";

function keyOf(table, uid) {
  return `${table}\u0000${uid}`;
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function isTombstone(item) {
  return (
    item?.op === "delete" ||
    item?.kind === "tombstone" ||
    (item?.deleted_at != null && item?.updated_at == null) ||
    (item?.table_name != null && item?.deleted_at != null && item?.updated_at == null)
  );
}

function toRecord(input) {
  const source = input?.record && typeof input.record === "object" ? input.record : input;
  const table = String(source?.table ?? source?.table_name ?? "");
  const sync_uid = String(source?.sync_uid ?? source?.uid ?? "");
  const updated_at = source?.updated_at ?? source?.created_at;
  if (!table) throw new TypeError("sync record requires table");
  if (!sync_uid) throw new TypeError("sync record requires sync_uid");
  if (!updated_at) throw new TypeError("sync record requires updated_at");
  const record = { ...source, table, sync_uid, updated_at: String(updated_at) };
  delete record.op;
  delete record.kind;
  delete record.record;
  return record;
}

function toTombstone(input) {
  if (input?.tombstone && typeof input.tombstone === "object") input = input.tombstone;
  const table_name = String(input?.table_name ?? input?.table ?? "");
  const sync_uid = String(input?.sync_uid ?? input?.uid ?? "");
  const deleted_at = input?.deleted_at ?? input?.updated_at;
  if (!table_name) throw new TypeError("tombstone requires table_name");
  if (!sync_uid) throw new TypeError("tombstone requires sync_uid");
  if (!deleted_at) throw new TypeError("tombstone requires deleted_at");
  return { sync_uid, table_name, deleted_at: String(deleted_at) };
}

function normalizeBatch(batch) {
  const records = [];
  const tombstones = [];
  if (!batch) return { records, tombstones };
  if (Array.isArray(batch)) {
    for (const item of batch) {
      if (isTombstone(item)) tombstones.push(toTombstone(item));
      else records.push(toRecord(item));
    }
    return { records, tombstones };
  }
  for (const item of batch.records ?? []) {
    if (isTombstone(item)) tombstones.push(toTombstone(item));
    else records.push(toRecord(item));
  }
  for (const item of batch.tombstones ?? []) tombstones.push(toTombstone(item));
  return { records, tombstones };
}

/** Base interface. Subclasses override the transport methods. */
export class SyncProvider {
  constructor(id = "abstract") {
    this.id = id;
  }

  async available() {
    return false;
  }

  async push(_batch) {
    throw new Error(`${this.id}: push() not implemented`);
  }

  async pullSince(_token) {
    throw new Error(`${this.id}: pullSince() not implemented`);
  }
}

/**
 * In-memory reference provider. It behaves like a tiny sync server: accepted
 * writes append to a revision log, LWW suppresses stale record pushes, and a
 * tombstone permanently blocks the same `(table, sync_uid)`.
 */
export class MemoryProvider extends SyncProvider {
  constructor({ id = "memory" } = {}) {
    super(id);
    this._rev = 0;
    this._log = [];
    this._state = new Map();
  }

  _encodeToken(rev) {
    return `${this.id}:${rev}`;
  }

  _decodeToken(token) {
    if (token == null || token === "") return 0;
    const value = String(token);
    const prefix = `${this.id}:`;
    if (!value.startsWith(prefix)) throw new Error(`invalid ${this.id} token: ${value}`);
    const rev = Number(value.slice(prefix.length));
    if (!Number.isInteger(rev) || rev < 0) throw new Error(`invalid ${this.id} token: ${value}`);
    return rev;
  }

  async available() {
    return true;
  }

  async push(batch) {
    const { records, tombstones } = normalizeBatch(batch);

    for (const raw of records) {
      const record = clone(raw);
      const key = keyOf(record.table, record.sync_uid);
      const current = this._state.get(key);
      // A tombstoned identity is never resurrected by a late/concurrent write.
      if (current?.kind === "tombstone") continue;
      if (current?.kind === "record" && compareLww(record, current.value) <= 0) continue;
      this._state.set(key, { kind: "record", value: record });
      this._rev += 1;
      this._log.push({
        rev: this._rev,
        kind: "record",
        table: record.table,
        sync_uid: record.sync_uid,
        value: clone(record),
      });
    }

    for (const raw of tombstones) {
      const tombstone = clone(raw);
      const key = keyOf(tombstone.table_name, tombstone.sync_uid);
      const current = this._state.get(key);
      if (
        current?.kind === "tombstone" &&
        Date.parse(current.value.deleted_at) >= Date.parse(tombstone.deleted_at)
      ) {
        continue;
      }
      this._state.set(key, { kind: "tombstone", value: tombstone });
      this._rev += 1;
      this._log.push({
        rev: this._rev,
        kind: "tombstone",
        table: tombstone.table_name,
        sync_uid: tombstone.sync_uid,
        value: clone(tombstone),
      });
    }

    return { token: this._encodeToken(this._rev) };
  }

  async pullSince(token) {
    const since = this._decodeToken(token);
    const records = [];
    const tombstones = [];
    for (const entry of this._log) {
      if (entry.rev <= since) continue;
      if (entry.kind === "record") records.push(clone(entry.value));
      else tombstones.push(clone(entry.value));
    }
    return { records, tombstones, token: this._encodeToken(this._rev) };
  }
}
