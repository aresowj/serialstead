/**
 * CloudKit sync provider backed by the native `CloudKitBridge` plugin.
 *
 * The provider mirrors the sync contract in `docs/SYNC.md` and
 * `src/ui/lib/sync/provider.js`:
 *   - id === "cloudkit"
 *   - available() is gated on the `sync-unlock` entitlement and iCloud status
 *   - push(batch) writes records/tombstones and returns the new opaque token
 *   - pullSince(token) fetches changes after the cursor
 */

import { SyncProvider } from "./provider.js";
import { isSyncUnlocked } from "../native/storekit.js";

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
  let source = input;
  if (source?.tombstone && typeof source.tombstone === "object") source = source.tombstone;
  const table_name = String(source?.table_name ?? source?.table ?? "");
  const sync_uid = String(source?.sync_uid ?? source?.uid ?? "");
  const deleted_at = source?.deleted_at ?? source?.updated_at;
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
  for (const item of batch.tombstones ?? []) {
    tombstones.push(toTombstone(item));
  }
  return { records, tombstones };
}

function validateToken(token, label) {
  if (typeof token !== "string" || token.length === 0) {
    throw new Error(`cloudkit: ${label} returned invalid token`);
  }
  return token;
}

function normalizeRecords(raw, label) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`cloudkit: ${label} returned invalid records`);
  }
  return raw.map((item) => toRecord(item));
}

function normalizeTombstones(raw, label) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`cloudkit: ${label} returned invalid tombstones`);
  }
  return raw.map((item) => toTombstone(item));
}

/** Return the native CloudKit bridge when present. */
export function getCloudKitBridge() {
  return globalThis.Capacitor?.Plugins?.CloudKitBridge ?? null;
}

export class CloudKitProvider extends SyncProvider {
  constructor({ bridge, unlocked } = {}) {
    super("cloudkit");
    this._bridge = bridge;
    this._unlocked = unlocked;
  }

  _getBridge() {
    return this._bridge === undefined ? getCloudKitBridge() : this._bridge;
  }

  async _isUnlocked() {
    if (typeof this._unlocked === "function") {
      try {
        return Boolean(await this._unlocked());
      } catch {
        return false;
      }
    }
    if (this._unlocked && typeof this._unlocked.then === "function") {
      try {
        return Boolean(await this._unlocked);
      } catch {
        return false;
      }
    }
    if (this._unlocked === undefined) {
      try {
        return Boolean(await isSyncUnlocked());
      } catch {
        return false;
      }
    }
    return this._unlocked === true;
  }

  async available() {
    const bridge = this._getBridge();
    if (!bridge || typeof bridge.available !== "function") return false;
    try {
      if (!(await this._isUnlocked())) return false;
      const result = await bridge.available();
      if (typeof result === "boolean") return result;
      return result?.available === true;
    } catch {
      return false;
    }
  }

  async push(batch) {
    const bridge = this._getBridge();
    if (!bridge || typeof bridge.push !== "function") {
      throw new Error("cloudkit: native bridge unavailable");
    }
    const normalized = normalizeBatch(batch);
    let result;
    try {
      result = await bridge.push({
        records: normalized.records,
        tombstones: normalized.tombstones,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`cloudkit: push failed: ${detail}`);
    }
    const token = validateToken(result?.token, "push");
    return { token };
  }

  async pullSince(token) {
    const bridge = this._getBridge();
    if (!bridge || typeof bridge.pullSince !== "function") {
      throw new Error("cloudkit: native bridge unavailable");
    }
    const cursor = token ?? null;
    if (cursor !== null && typeof cursor !== "string") {
      throw new Error("cloudkit: invalid token");
    }

    let result;
    try {
      result = await bridge.pullSince({ token: cursor });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`cloudkit: pullSince failed: ${detail}`);
    }

    const records = normalizeRecords(result?.records, "pullSince");
    const tombstones = normalizeTombstones(result?.tombstones, "pullSince");
    const nextToken = validateToken(result?.token, "pullSince");
    return { records, tombstones, token: nextToken };
  }
}

/** Convenience factory matching the other provider constructors. */
export function createCloudKitProvider(opts = {}) {
  return new CloudKitProvider(opts);
}
