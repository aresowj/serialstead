import test from "node:test";
import assert from "node:assert/strict";

import {
  MERGE_RULES,
  activeVersion,
  applyTombstones,
  compareLww,
  mergeLww,
  mergeProgress,
  mergeRecords,
  mergeVersions,
  pickActiveVersion,
} from "../../src/ui/lib/sync/merge.js";
import {
  batchEntries,
  createEntry,
  dedupeEntries,
  deserializeJournal,
  entryForRecord,
  recordSha,
  serializeJournal,
} from "../../src/ui/lib/sync/journal.js";
import { MemoryProvider, SyncProvider } from "../../src/ui/lib/sync/provider.js";

const T = (minute) => `2026-12-24T10:${String(minute).padStart(2, "0")}:00.000Z`;

function bookmark(sync_uid, updated_at, patch = {}) {
  return {
    table: "bookmarks",
    sync_uid,
    updated_at,
    work_id: 7,
    chapter_id: 70,
    version_id: 700,
    paragraph_index: 2,
    label: "mark",
    ...patch,
  };
}

function tombstone(table_name, sync_uid, deleted_at) {
  return { table_name, sync_uid, deleted_at };
}

function keyOf(record) {
  return `${record.table}\u0000${record.sync_uid}`;
}

/** Tiny simulated device: local record map, pending outbox, pull cursor. */
function createDevice(provider) {
  const device = {
    provider,
    records: new Map(),
    tombstones: new Map(),
    token: null,
    pendingRecords: [],
    pendingTombstones: [],

    upsert(record) {
      const old = device.records.get(keyOf(record));
      if (old) {
        const rule = MERGE_RULES[record.table] ?? "lww";
        let merged;
        if (rule === "versions") merged = mergeVersions([old], [record])[0] ?? old;
        else if (rule === "progress") merged = mergeProgress(old, record);
        else merged = mergeLww(old, record);
        device.records.set(keyOf(record), merged);
      } else {
        device.records.set(keyOf(record), record);
      }
      const idx = device.pendingRecords.findIndex((r) => keyOf(r) === keyOf(record));
      if (idx >= 0) device.pendingRecords[idx] = record;
      else device.pendingRecords.push(record);
    },

    remove(table_name, sync_uid, deleted_at) {
      const tomb = tombstone(table_name, sync_uid, deleted_at);
      device.records.delete(`${table_name}\u0000${sync_uid}`);
      device.tombstones.set(`${table_name}\u0000${sync_uid}`, tomb);
      device.pendingTombstones.push(tomb);
      return tomb;
    },

    async flush() {
      if (!device.pendingRecords.length && !device.pendingTombstones.length) return null;
      const batch = {
        records: device.pendingRecords,
        tombstones: device.pendingTombstones,
      };
      device.pendingRecords = [];
      device.pendingTombstones = [];
      return device.provider.push(batch);
    },

    async pull() {
      const res = await device.provider.pullSince(device.token);
      device.token = res.token;
      for (const tomb of res.tombstones ?? []) {
        device.tombstones.set(`${tomb.table_name}\u0000${tomb.sync_uid}`, tomb);
      }

      const grouped = {};
      for (const record of device.records.values()) {
        grouped[record.table] ??= [];
        grouped[record.table].push(record);
      }
      const incoming = {};
      for (const record of res.records ?? []) {
        incoming[record.table] ??= [];
        incoming[record.table].push(record);
      }

      const mergedGrouped = {};
      const tables = new Set([...Object.keys(grouped), ...Object.keys(incoming)]);
      for (const table of tables) {
        const localList = grouped[table] ?? [];
        const remoteList = incoming[table] ?? [];
        let merged;
        if (table === "chapter_versions") {
          merged = mergeVersions(localList, remoteList);
        } else if (table === "reading_progress") {
          merged = mergeProgress(localList, remoteList);
        } else {
          merged = mergeLww(localList, remoteList);
        }
        mergedGrouped[table] = merged;
      }

      const filtered = applyTombstones(mergedGrouped, [...device.tombstones.values()]);
      device.records = new Map();
      for (const [table, list] of Object.entries(filtered)) {
        for (const record of list ?? []) {
          device.records.set(`${table}\u0000${record.sync_uid}`, record);
        }
      }
      return res;
    },

    get(table, sync_uid) {
      return device.records.get(`${table}\u0000${sync_uid}`);
    },

    list(table) {
      return [...device.records.values()].filter((r) => r.table === table);
    },
  };
  return device;
}

test("MERGE_RULES maps every synced table and dispatches", () => {
  assert.deepEqual(MERGE_RULES, {
    works: "lww",
    chapters: "lww",
    chapter_versions: "versions",
    bookmarks: "lww",
    reading_progress: "progress",
  });
  const older = bookmark("u1", T(1), { label: "old" });
  const newer = bookmark("u1", T(2), { label: "new" });
  assert.equal(mergeRecords("bookmarks", older, newer).label, "new");
  assert.equal(mergeRecords("chapter_versions", [], []).length, 0);
  assert.throws(() => mergeRecords("unknown", {}, {}), /no merge rule/);
});

test("journal entries serialize, deserialize, dedupe, and batch", () => {
  const record = bookmark("b-1", T(5), { label: "first" });
  const entry = entryForRecord(record);
  assert.deepEqual(Object.keys(entry).sort(), ["op", "sha", "table", "uid", "updated_at"]);
  assert.equal(entry.uid, "b-1");
  assert.equal(entry.table, "bookmarks");
  assert.equal(entry.op, "upsert");
  assert.equal(entry.sha.length, 64);

  // Local-only fields do not change the content digest.
  assert.equal(recordSha({ ...record, id: 1 }), recordSha({ ...record, id: 99 }));

  const entries = [
    createEntry({ uid: "b-1", table: "bookmarks", op: "upsert", updated_at: T(1), sha: "a" }),
    createEntry({ uid: "b-1", table: "bookmarks", op: "upsert", updated_at: T(3), sha: "b" }),
    createEntry({ uid: "b-2", table: "bookmarks", op: "delete", updated_at: T(2), sha: "" }),
    createEntry({ uid: "b-2", table: "bookmarks", op: "upsert", updated_at: T(2), sha: "c" }),
    createEntry({ uid: "b-2", table: "works", op: "upsert", updated_at: T(1), sha: "d" }),
  ];
  const deduped = dedupeEntries(entries);
  assert.equal(deduped.length, 3);
  const b1 = deduped.find((e) => e.table === "bookmarks" && e.uid === "b-1");
  assert.equal(b1.updated_at, T(3));
  assert.equal(b1.sha, "b");
  const b2 = deduped.find((e) => e.table === "bookmarks" && e.uid === "b-2");
  assert.equal(b2.op, "delete", "delete wins a same-timestamp tie");
  assert.ok(deduped.some((e) => e.table === "works" && e.uid === "b-2"));

  const batches = batchEntries(deduped, 2);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 2);
  assert.equal(batches[1].length, 1);
  assert.throws(() => batchEntries([], 0), RangeError);

  const text = serializeJournal(deduped);
  assert.deepEqual(deserializeJournal(text), deduped);
  assert.deepEqual(deserializeJournal(text).map((e) => e.uid), deduped.map((e) => e.uid));
  assert.deepEqual(deserializeJournal(JSON.stringify(deduped)), deduped);
  assert.deepEqual(deserializeJournal(""), []);
  assert.throws(() => createEntry({ uid: "x", table: "bookmarks", op: "merge", updated_at: T(1), sha: "" }), TypeError);
  for (const bad of ["not-a-time", "2026-12-24T10:00:00+02:00", "2026-02-30T10:00:00.000Z", 1700000000000]) {
    assert.throws(
      () => createEntry({ uid: "x", table: "bookmarks", op: "upsert", updated_at: bad, sha: "" }),
      TypeError,
    );
  }
});

test("mergeLww picks newer updated_at and breaks ties by greater sync_uid", () => {
  const older = bookmark("b-1", T(1), { label: "old" });
  const newer = bookmark("b-1", T(2), { label: "new" });
  assert.equal(mergeLww(older, newer).label, "new");
  assert.equal(mergeLww(newer, older).label, "new");

  const low = bookmark("a-uid", T(2), { label: "low" });
  const high = bookmark("z-uid", T(2), { label: "high" });
  assert.equal(compareLww(low, high) < 0, true);
  assert.equal(mergeLww(low, high).label, "high");
  assert.equal(mergeLww(high, low).label, "high", "tie-break is order-independent");

  const merged = mergeLww([older, low], [newer, high]);
  assert.equal(merged.length, 3);
  assert.equal(merged.find((r) => r.sync_uid === "b-1").label, "new");
  assert.equal(merged.find((r) => r.sync_uid === "a-uid")?.label, "low");
  assert.equal(merged.find((r) => r.sync_uid === "z-uid")?.label, "high");
  const sameUidTie = mergeLww([low], [{ ...high, sync_uid: "a-uid" }]);
  assert.equal(sameUidTie.length, 1);
  assert.equal(
    mergeLww(low, { ...high, sync_uid: "a-uid" }).label,
    mergeLww({ ...high, sync_uid: "a-uid" }, low).label,
    "same uid and timestamp is still deterministic",
  );
});

test("applyTombstones keeps a deleted bookmark deleted even against a late write", () => {
  const late = bookmark("b-dead", T(9), { label: "zombie" });
  const alive = bookmark("b-alive", T(9), { label: "alive" });
  const tomb = tombstone("bookmarks", "b-dead", T(4));

  const filtered = applyTombstones([late, alive], [tomb]);
  assert.deepEqual(filtered.map((r) => r.sync_uid), ["b-alive"]);

  // Same uid on another table is not affected by a table-qualified tombstone.
  assert.equal(
    applyTombstones([{ table: "works", sync_uid: "b-dead", updated_at: T(9) }], [tomb]).length,
    1,
  );

  // Object form (grouped by table), as returned by pull.
  const grouped = applyTombstones({ bookmarks: [late, alive], works: [] }, [tomb]);
  assert.deepEqual(grouped.bookmarks.map((r) => r.sync_uid), ["b-alive"]);
  // A malformed tombstone without table_name is ignored instead of deleting
  // matching uids from every table.
  const malformed = [{ uid: "b-dead", deleted_at: T(4) }];
  assert.equal(applyTombstones([late], malformed).length, 1);
  assert.equal(
    applyTombstones([{ table: "works", sync_uid: "b-dead", updated_at: T(9) }], malformed).length,
    1,
  );
});

test("mergeVersions unions by content hash and active takes max version_num", () => {
  const v1 = {
    table: "chapter_versions",
    sync_uid: "v-a1",
    content_hash: "hash-one",
    version_num: 1,
    updated_at: T(1),
  };
  const duplicateHash = {
    table: "chapter_versions",
    sync_uid: "v-b1",
    content_hash: "hash-one",
    version_num: 1,
    updated_at: T(2),
  };
  const v2 = {
    table: "chapter_versions",
    sync_uid: "v-a2",
    content_hash: "hash-two",
    version_num: 2,
    updated_at: T(3),
  };
  const v3 = {
    table: "chapter_versions",
    sync_uid: "v-b3",
    content_hash: "hash-three",
    version_num: 3,
    updated_at: T(4),
  };

  const merged = mergeVersions([v1, v2], [duplicateHash, v3]);
  assert.equal(merged.length, 3, "duplicate content hash is stored once");
  assert.deepEqual(merged.map((v) => v.version_num), [1, 2, 3]);
  const one = merged.find((v) => v.content_hash === "hash-one");
  assert.equal(one.sync_uid, "v-b1", "newer updated_at wins duplicate hash deterministically");
  assert.equal(activeVersion(merged).sync_uid, "v-b3");
  assert.equal(pickActiveVersion(merged).version_num, 3);

  const reversed = mergeVersions([duplicateHash, v3], [v1, v2]);
  assert.deepEqual(reversed.map((v) => v.content_hash), merged.map((v) => v.content_hash));
  assert.equal(activeVersion(reversed).version_num, 3);
});

test("mergeVersions and activeVersion are scoped by chapter identity", () => {
  const a1 = {
    table: "chapter_versions",
    sync_uid: "a-v1",
    chapter_id: 1,
    content_hash: "same-body",
    version_num: 1,
    updated_at: T(1),
  };
  const a2 = {
    table: "chapter_versions",
    sync_uid: "a-v2",
    chapter_id: 1,
    content_hash: "a-body",
    version_num: 2,
    updated_at: T(2),
  };
  const b5 = {
    table: "chapter_versions",
    sync_uid: "b-v5",
    chapter_id: 2,
    content_hash: "same-body",
    version_num: 5,
    updated_at: T(3),
  };

  const merged = mergeVersions([a1, a2], [b5]);
  assert.equal(merged.length, 3, "identical content hashes in different chapters stay separate");
  assert.equal(activeVersion(merged, 1).sync_uid, "a-v2");
  assert.equal(activeVersion(merged, 2).sync_uid, "b-v5");
  assert.equal(activeVersion(merged, { chapter_id: 1 }).sync_uid, "a-v2");
  assert.equal(activeVersion([a1, a2]).sync_uid, "a-v2");
  assert.throws(() => activeVersion(merged), /multi|chapter/i);

  const synth = mergeVersions([b5], [{ ...b5, chapter_id: 1 }]);
  assert.equal(synth.length, 2);
});

test("mergeProgress resolves one row per work by LWW", () => {
  const a = {
    table: "reading_progress",
    sync_uid: "p-a",
    work_sync_uid: "work-1",
    updated_at: T(5),
    paragraph_index: 4,
    scroll_ratio: 0.2,
  };
  const b = {
    table: "reading_progress",
    sync_uid: "p-b",
    work_sync_uid: "work-1",
    updated_at: T(6),
    paragraph_index: 9,
    scroll_ratio: 0.7,
  };
  assert.equal(mergeProgress(a, b).paragraph_index, 9);
  assert.equal(mergeProgress(b, a).paragraph_index, 9);

  const tieLow = { ...a, sync_uid: "p-a", updated_at: T(6), paragraph_index: 1 };
  const tieHigh = { ...b, sync_uid: "p-z", updated_at: T(6), paragraph_index: 2 };
  assert.equal(mergeProgress(tieLow, tieHigh).sync_uid, "p-z");

  const otherWork = {
    table: "reading_progress",
    sync_uid: "p-c",
    work_sync_uid: "work-2",
    updated_at: T(1),
    paragraph_index: 1,
  };
  const merged = mergeProgress([a, otherWork], [b]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((r) => r.work_sync_uid === "work-1").paragraph_index, 9);
  assert.equal(merged.find((r) => r.work_sync_uid === "work-2").paragraph_index, 1);
});

test("MemoryProvider reference contract: availability, tokens, incremental pull", async () => {
  const provider = new MemoryProvider();
  assert.equal(provider.id, "memory");
  assert.equal(await provider.available(), true);

  const base = await provider.pullSince(null);
  assert.deepEqual(base, { records: [], tombstones: [], token: "memory:0" });

  const pushed = await provider.push({ records: [bookmark("b-1", T(1))], tombstones: [] });
  assert.equal(typeof pushed.token, "string");
  assert.notEqual(pushed.token, base.token);

  const first = await provider.pullSince(base.token);
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0].sync_uid, "b-1");

  const second = await provider.pullSince(first.token);
  assert.deepEqual(second.records, []);
  assert.deepEqual(second.tombstones, []);
  assert.equal(second.token, first.token);

  // Returned records are clones, not provider internals.
  first.records[0].label = "mutated";
  const again = await provider.pullSince(base.token);
  assert.equal(again.records[0].label, "mark");

  const abstract = new SyncProvider("abstract");
  assert.equal(await abstract.available(), false);
  await assert.rejects(() => abstract.push({ records: [], tombstones: [] }));
  await assert.rejects(() => abstract.pullSince(null));
});

test("two devices: concurrent bookmark edits converge to the LWW winner", async () => {
  const provider = new MemoryProvider();
  const phone = createDevice(provider);
  const tablet = createDevice(provider);

  phone.upsert(bookmark("b-1", T(1), { label: "original" }));
  await phone.flush();
  await tablet.pull();
  assert.equal(tablet.get("bookmarks", "b-1").label, "original");

  // Concurrent offline edits; phone's edit has the newer updated_at.
  phone.upsert(bookmark("b-1", T(5), { label: "phone wins" }));
  tablet.upsert(bookmark("b-1", T(4), { label: "tablet loses" }));
  await phone.flush();
  await tablet.flush();

  await phone.pull();
  await tablet.pull();
  assert.equal(phone.get("bookmarks", "b-1").label, "phone wins");
  assert.equal(tablet.get("bookmarks", "b-1").label, "phone wins");
});

test("two devices: a deleted bookmark stays deleted against a late write", async () => {
  const provider = new MemoryProvider();
  const phone = createDevice(provider);
  const tablet = createDevice(provider);

  phone.upsert(bookmark("b-del", T(1), { label: "saved" }));
  await phone.flush();
  await tablet.pull();
  assert.ok(tablet.get("bookmarks", "b-del"));

  // Tablet edits offline before seeing the delete; phone deletes at T(5).
  tablet.upsert(bookmark("b-del", T(6), { label: "late edit" }));
  phone.remove("bookmarks", "b-del", T(5));
  await phone.flush();

  // Tablet's late write arrives after the tombstone and is rejected by the
  // reference provider; then the tablet pulls the tombstone.
  await tablet.flush();
  await tablet.pull();
  await phone.pull();

  assert.equal(phone.get("bookmarks", "b-del"), undefined);
  assert.equal(tablet.get("bookmarks", "b-del"), undefined, "tombstone beats the late write");
  assert.equal(tablet.tombstones.get("bookmarks\u0000b-del").deleted_at, T(5));
  assert.equal(phone.tombstones.get("bookmarks\u0000b-del").deleted_at, T(5));
});

test("two devices: chapter version union dedupes by sha and merges progress", async () => {
  const provider = new MemoryProvider();
  const phone = createDevice(provider);
  const tablet = createDevice(provider);

  const phoneV1 = {
    table: "chapter_versions",
    sync_uid: "ver-phone-1",
    content_hash: "sha-one",
    version_num: 1,
    updated_at: T(1),
    body_text: "same body",
  };
  const phoneV2 = {
    table: "chapter_versions",
    sync_uid: "ver-phone-2",
    content_hash: "sha-two",
    version_num: 2,
    updated_at: T(2),
    body_text: "newer body",
  };
  const tabletV1 = {
    table: "chapter_versions",
    sync_uid: "ver-tablet-1",
    content_hash: "sha-one",
    version_num: 1,
    updated_at: T(3),
    body_text: "same body",
  };

  phone.upsert(phoneV1);
  phone.upsert(phoneV2);
  tablet.upsert(tabletV1);
  await phone.flush();
  await tablet.flush();
  await phone.pull();
  await tablet.pull();

  for (const device of [phone, tablet]) {
    const versions = device.list("chapter_versions");
    assert.equal(versions.length, 2, "same content hash is unified");
    assert.deepEqual(versions.map((v) => v.content_hash).sort(), ["sha-one", "sha-two"]);
    assert.equal(activeVersion(versions).content_hash, "sha-two");
    assert.equal(activeVersion(versions).version_num, 2);
  }

  const phoneProgress = {
    table: "reading_progress",
    sync_uid: "prog-phone",
    work_sync_uid: "work-1",
    updated_at: T(4),
    paragraph_index: 12,
    scroll_ratio: 0.4,
  };
  const tabletProgress = {
    table: "reading_progress",
    sync_uid: "prog-tablet",
    work_sync_uid: "work-1",
    updated_at: T(7),
    paragraph_index: 25,
    scroll_ratio: 0.8,
  };
  phone.upsert(phoneProgress);
  tablet.upsert(tabletProgress);
  await phone.flush();
  await tablet.flush();
  await phone.pull();
  await tablet.pull();

  for (const device of [phone, tablet]) {
    const progress = device.list("reading_progress");
    assert.equal(progress.length, 1, "one progress row per work");
    assert.equal(progress[0].updated_at, T(7));
    assert.equal(progress[0].paragraph_index, 25);
    assert.equal(progress[0].scroll_ratio, 0.8);
  }
});
