import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  SYNC_UNLOCK_PRODUCT_ID,
  getStoreKitBridge,
  getSyncUnlockProduct,
  isStoreKitAvailable,
  isSyncUnlocked,
  purchaseSyncUnlock,
  restoreSyncUnlock,
  setStoreKitBridgeForTests,
} from "../../src/ui/lib/native/storekit.js";
import {
  CloudKitProvider,
  createCloudKitProvider,
  getCloudKitBridge,
} from "../../src/ui/lib/sync/cloudkit.js";
import { SyncProvider } from "../../src/ui/lib/sync/provider.js";

const T = (minute) => `2026-12-24T10:${String(minute).padStart(2, "0")}:00.000Z`;
const originalCapacitor = globalThis.Capacitor;

afterEach(() => {
  setStoreKitBridgeForTests(null);
  if (originalCapacitor === undefined) delete globalThis.Capacitor;
  else globalThis.Capacitor = originalCapacitor;
});

function setPlugins(plugins) {
  globalThis.Capacitor = { Plugins: plugins };
}

test("StoreKit facade is safe without a native bridge", async () => {
  delete globalThis.Capacitor;
  assert.equal(getStoreKitBridge(), null);
  assert.equal(await isStoreKitAvailable(), false);
  assert.equal(await getSyncUnlockProduct(), null);
  assert.equal(await purchaseSyncUnlock(), false);
  assert.equal(await restoreSyncUnlock(), false);
  assert.equal(await isSyncUnlocked(), false);

  setPlugins({});
  assert.equal(await isStoreKitAvailable(), false);
  assert.equal(await getSyncUnlockProduct(), null);
  assert.equal(await purchaseSyncUnlock(), false);
  assert.equal(await restoreSyncUnlock(), false);
  assert.equal(await isSyncUnlocked(), false);
});

test("StoreKit facade uses global Capacitor plugin and normalizes results", async () => {
  const calls = [];
  setPlugins({
    StoreKitBridge: {
      async isAvailable() {
        calls.push(["isAvailable"]);
        return { available: true };
      },
      async getProduct(options) {
        calls.push(["getProduct", options]);
        return {
          product: {
            id: "sync-unlock",
            displayName: "Sync Unlock",
            displayPrice: "$2.99",
            description: "Optional CloudKit sync",
          },
        };
      },
      async purchase(options) {
        calls.push(["purchase", options]);
        return { unlocked: true };
      },
      async restorePurchases() {
        calls.push(["restorePurchases"]);
        return { unlocked: true };
      },
      async isUnlocked() {
        calls.push(["isUnlocked"]);
        return true;
      },
    },
  });

  assert.equal(SYNC_UNLOCK_PRODUCT_ID, "sync-unlock");
  assert.notEqual(getStoreKitBridge(), null);
  assert.equal(await isStoreKitAvailable(), true);
  assert.deepEqual(await getSyncUnlockProduct(), {
    id: "sync-unlock",
    displayName: "Sync Unlock",
    displayPrice: "$2.99",
    description: "Optional CloudKit sync",
  });
  assert.equal(await purchaseSyncUnlock(), true);
  assert.equal(await restoreSyncUnlock(), true);
  assert.equal(await isSyncUnlocked(), true);
  assert.deepEqual(
    calls.map(([name]) => name),
    ["isAvailable", "getProduct", "purchase", "restorePurchases", "isUnlocked"],
  );
  assert.equal(calls[1][1].productId, "sync-unlock");
});

test("StoreKit facade injects test bridge and coerces cancelled/error/partial results", async () => {
  setStoreKitBridgeForTests({
    isAvailable: async () => false,
    getProduct: async () => ({ product: { id: "sync-unlock" } }),
    purchase: async () => ({ unlocked: false, cancelled: true }),
    restorePurchases: async () => {
      throw new Error("network");
    },
    isUnlocked: async () => {
      throw new Error("storekit");
    },
  });

  assert.equal(await isStoreKitAvailable(), false);
  assert.deepEqual(await getSyncUnlockProduct(), {
    id: "sync-unlock",
    displayName: "",
    displayPrice: "",
    description: "",
  });
  assert.equal(await purchaseSyncUnlock(), false);
  assert.equal(await restoreSyncUnlock(), false);
  assert.equal(await isSyncUnlocked(), false);

  setStoreKitBridgeForTests({
    isAvailable: async () => {
      throw new Error("boom");
    },
    getProduct: async () => {
      throw new Error("boom");
    },
    purchase: async () => {
      throw new Error("boom");
    },
    restorePurchases: async () => ({ unlocked: false }),
    isUnlocked: async () => ({ unlocked: false }),
  });
  assert.equal(await isStoreKitAvailable(), false);
  assert.equal(await getSyncUnlockProduct(), null);
  assert.equal(await purchaseSyncUnlock(), false);
  assert.equal(await restoreSyncUnlock(), false);
  assert.equal(await isSyncUnlocked(), false);
});

function makeCloudKitBridge(overrides = {}) {
  return {
    available: async () => ({ available: true }),
    push: async () => ({ token: "token-1" }),
    pullSince: async () => ({ records: [], tombstones: [], token: "token-1" }),
    ...overrides,
  };
}

test("CloudKitProvider gates availability on bridge, unlock state, and errors", async () => {
  let availableCalls = 0;
  const bridge = makeCloudKitBridge({
    async available() {
      availableCalls += 1;
      return { available: true };
    },
  });

  // Default bridge comes from Capacitor.Plugins.CloudKitBridge.
  setPlugins({ CloudKitBridge: bridge });
  assert.equal(getCloudKitBridge(), bridge);
  assert.equal(await new CloudKitProvider({ unlocked: async () => false }).available(), false);
  assert.equal(availableCalls, 0, "locked provider does not touch CloudKit");

  assert.equal(await new CloudKitProvider({ unlocked: async () => true }).available(), true);
  assert.equal(availableCalls, 1);

  // Unlocked defaults to StoreKit isSyncUnlocked.
  setPlugins({
    StoreKitBridge: { isUnlocked: async () => ({ unlocked: true }) },
    CloudKitBridge: bridge,
  });
  assert.equal(await createCloudKitProvider().available(), true);

  setPlugins({
    StoreKitBridge: { isUnlocked: async () => ({ unlocked: false }) },
    CloudKitBridge: bridge,
  });
  assert.equal(await createCloudKitProvider().available(), false);

  // Missing bridge, explicit false bridge, unavailable status, and errors all fail closed.
  delete globalThis.Capacitor;
  assert.equal(await new CloudKitProvider({ unlocked: true }).available(), false);
  assert.equal(await new CloudKitProvider({ bridge: null, unlocked: true }).available(), false);
  assert.equal(
    await new CloudKitProvider({
      bridge: makeCloudKitBridge({ available: async () => ({ available: false }) }),
      unlocked: true,
    }).available(),
    false,
  );
  assert.equal(
    await new CloudKitProvider({
      bridge: makeCloudKitBridge({
        available: async () => {
          throw new Error("icloud down");
        },
      }),
      unlocked: true,
    }).available(),
    false,
  );
  assert.equal(
    await new CloudKitProvider({
      bridge: makeCloudKitBridge(),
      unlocked: async () => {
        throw new Error("storekit failed");
      },
    }).available(),
    false,
  );
});

test("CloudKitProvider push normalizes batches, forwards shapes, and validates token", async () => {
  const pushed = [];
  const bridge = makeCloudKitBridge({
    async push(batch) {
      pushed.push(batch);
      return { token: "token-1" };
    },
  });
  const provider = new CloudKitProvider({ bridge, unlocked: true });
  assert.equal(provider.id, "cloudkit");
  assert.ok(provider instanceof SyncProvider);

  const first = await provider.push({
    records: [
      { table: "bookmarks", sync_uid: "b-1", updated_at: T(1), label: "mark" },
      { record: { table_name: "works", sync_uid: "w-1", updated_at: T(2), title: "Book" } },
    ],
    tombstones: [{ table_name: "bookmarks", sync_uid: "b-2", deleted_at: T(3) }],
  });
  assert.deepEqual(first, { token: "token-1" });
  assert.equal(pushed[0].records.length, 2);
  assert.deepEqual(
    { table: pushed[0].records[1].table, sync_uid: pushed[0].records[1].sync_uid },
    { table: "works", sync_uid: "w-1" },
  );
  assert.deepEqual(pushed[0].tombstones, [
    { sync_uid: "b-2", table_name: "bookmarks", deleted_at: T(3) },
  ]);

  await provider.push([
    { table: "chapters", sync_uid: "c-1", created_at: T(4), title: "Chapter" },
    { table_name: "bookmarks", sync_uid: "b-3", deleted_at: T(5) },
    { op: "delete", table: "bookmarks", sync_uid: "b-4", deleted_at: T(6) },
    { kind: "tombstone", tombstone: { sync_uid: "b-5", table_name: "bookmarks", deleted_at: T(7) } },
  ]);
  assert.equal(pushed[1].records.length, 1);
  assert.equal(pushed[1].records[0].updated_at, T(4), "created_at fills missing updated_at");
  assert.deepEqual(pushed[1].tombstones, [
    { sync_uid: "b-3", table_name: "bookmarks", deleted_at: T(5) },
    { sync_uid: "b-4", table_name: "bookmarks", deleted_at: T(6) },
    { sync_uid: "b-5", table_name: "bookmarks", deleted_at: T(7) },
  ]);

  await assert.rejects(
    () => provider.push({ records: [{ table: "works", updated_at: T(1) }], tombstones: [] }),
    TypeError,
  );
  await assert.rejects(
    () => new CloudKitProvider({ bridge: null, unlocked: true }).push({ records: [], tombstones: [] }),
    /native bridge unavailable/,
  );

  for (const result of [{}, { token: 42 }, { token: "" }, null]) {
    const invalid = new CloudKitProvider({
      bridge: makeCloudKitBridge({ push: async () => result }),
      unlocked: true,
    });
    await assert.rejects(() => invalid.push({ records: [], tombstones: [] }), /invalid token/);
  }

  const failing = new CloudKitProvider({
    bridge: makeCloudKitBridge({
      push: async () => {
        throw new Error("quota exceeded");
      },
    }),
    unlocked: true,
  });
  await assert.rejects(
    () => failing.push({ records: [], tombstones: [] }),
    /push failed: quota exceeded/,
  );
});

test("CloudKitProvider pullSince forwards token, normalizes output, and propagates errors", async () => {
  const calls = [];
  const bridge = makeCloudKitBridge({
    async pullSince(options) {
      calls.push(options);
      return {
        records: [
          { table: "bookmarks", sync_uid: "b-1", updated_at: T(1), label: "mark" },
          { record: { table_name: "works", sync_uid: "w-1", updated_at: T(2), title: "Book" } },
        ],
        tombstones: [{ uid: "b-2", table: "bookmarks", deleted_at: T(3) }],
        token: "token-next",
      };
    },
  });
  const provider = new CloudKitProvider({ bridge, unlocked: true });

  const first = await provider.pullSince(undefined);
  assert.deepEqual(calls[0], { token: null });
  assert.equal(first.token, "token-next");
  assert.equal(first.records.length, 2);
  assert.equal(first.records[0].table, "bookmarks");
  assert.equal(first.records[1].table, "works");
  assert.equal(first.records[1].sync_uid, "w-1");
  assert.deepEqual(first.tombstones, [
    { sync_uid: "b-2", table_name: "bookmarks", deleted_at: T(3) },
  ]);

  await provider.pullSince("token-next");
  assert.deepEqual(calls[1], { token: "token-next" });

  const empty = new CloudKitProvider({
    bridge: makeCloudKitBridge({
      pullSince: async (options) => {
        calls.push(options);
        return { token: "token-empty" };
      },
    }),
    unlocked: true,
  });
  const emptyResult = await empty.pullSince(null);
  assert.deepEqual(calls[2], { token: null });
  assert.deepEqual(emptyResult, { records: [], tombstones: [], token: "token-empty" });

  await assert.rejects(
    () => provider.pullSince(42),
    /invalid token/,
  );
  await assert.rejects(
    () => new CloudKitProvider({ bridge: null, unlocked: true }).pullSince(null),
    /native bridge unavailable/,
  );

  for (const result of [{ records: [], tombstones: [] }, { records: [], tombstones: [], token: 1 }]) {
    const invalid = new CloudKitProvider({
      bridge: makeCloudKitBridge({ pullSince: async () => result }),
      unlocked: true,
    });
    await assert.rejects(() => invalid.pullSince(null), /invalid token/);
  }

  const badRecords = new CloudKitProvider({
    bridge: makeCloudKitBridge({
      pullSince: async () => ({ records: "nope", tombstones: [], token: "tok" }),
    }),
    unlocked: true,
  });
  await assert.rejects(() => badRecords.pullSince(null), /invalid records/);

  const badTombstones = new CloudKitProvider({
    bridge: makeCloudKitBridge({
      pullSince: async () => ({ records: [], tombstones: {}, token: "tok" }),
    }),
    unlocked: true,
  });
  await assert.rejects(() => badTombstones.pullSince(null), /invalid tombstones/);

  const failing = new CloudKitProvider({
    bridge: makeCloudKitBridge({
      pullSince: async () => {
        throw new Error("zone missing");
      },
    }),
    unlocked: true,
  });
  await assert.rejects(() => failing.pullSince(null), /pullSince failed: zone missing/);
});
