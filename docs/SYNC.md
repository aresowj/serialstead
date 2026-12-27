# Sync design and provider contract

This repository is ready for a local-first iOS app whose data lives in an
on-device SQLite database and optionally syncs through a user-owned cloud
provider. The web Worker + D1 + R2 edition stays canonical for the web app; the
sync core in `src/ui/lib/sync/` is pure JavaScript shared by both builds.

## Identity and tombstones

The five synced tables carry a `sync_uid TEXT` column (`crypto.randomUUID()`,
nullable for CLI-imported rows that have not been backfilled yet):

- `works`
- `chapters`
- `chapter_versions`
- `bookmarks`
- `reading_progress`

Every mutable write refreshes `updated_at` as an ISO 8601 UTC timestamp.
`sync_uid` is the cross-device identity: local integer primary keys and
`work_id`/`chapter_id`/`version_id` foreign keys are **not** portable across
devices.

Deletes are recorded in `sync_tombstones(sync_uid, table_name, deleted_at)` before
the row is hard-deleted, for rows that have a `sync_uid`. A tombstone is final
for its `(table_name, sync_uid)` pair: a late or concurrent upsert carrying the
same `sync_uid` is dropped, regardless of its timestamp. Identities are never
reused.

## Record shapes

A synced record is a flat, row-shaped plain object:

```js
{
  table: "bookmarks",              // logical table name
  sync_uid: "5f0c...uuid",         // row identity (matches DB sync_uid)
  updated_at: "2026-12-24T10:00:00.000Z",
  // ...the row columns (snake_case, matching the SQLite schema)
}
```

A tombstone mirrors D1 exactly:

```js
{ sync_uid: "5f0c...uuid", table_name: "bookmarks", deleted_at: "2026-12-24T10:05:00.000Z" }
```

Rows keep local integer ids locally, but those ids are never the sync identity
and should be omitted from provider payloads. For relations, a future adapter
resolves local ids through `sync_uid` on both sides.

A provider push batch is:

```js
{
  records: [/* record objects */],
  tombstones: [/* tombstone objects */]
}
```

## Merge rules (`src/ui/lib/sync/merge.js`)

| table | rule | behaviour |
| --- | --- | --- |
| `works`, `chapters`, `bookmarks` | `lww` | Newer `updated_at` wins; an equal timestamp is broken by the lexicographically greater `sync_uid`. |
| `chapter_versions` | `versions` | Append-only union deduped by `(chapter identity, content_hash)` (one snapshot per hash per chapter); the active version is the record with the greatest `version_num` within its chapter. |
| `reading_progress` | `progress` | One row per work, resolved by LWW (same tie-break). |

Exports:

- `MERGE_RULES` — table name to rule name (`"lww" | "versions" | "progress"`),
  for an engine loop to dispatch.
- `mergeRecords(table, local, remote)` — dispatch helper using `MERGE_RULES`.
- `compareLww(a, b)`, `mergeLww(local, remote)` — pairwise or array LWW.
- `mergeVersions(local, remote)`, `activeVersion(versions, chapter)` — version
  union scoped by chapter identity (`chapter_sync_uid`, `chapter_uid`,
  `chapter_id`) and per-chapter active selection; pass a chapter selector when
  versions span multiple chapters.
- `mergeProgress(local, remote)` — progress merge keyed by work identity
  (`work_sync_uid`, then `work_slug`, then `work_id`, then `sync_uid`).
- `applyTombstones(records, tombstones)` — filters arrays or `{table: [...]}`
  objects against table-qualified tombstones; malformed tombstones without
  `table_name` are ignored.

All functions are pure and deterministic irrespective of argument order.

## Change journal (`src/ui/lib/sync/journal.js`)

Each local mutation appends a metadata entry:

```js
{ uid, table, op: "upsert" | "delete", updated_at, sha }
```

`uid` is the row's `sync_uid`, `updated_at` is the change timestamp (for deletes
the tombstone's `deleted_at`) and must be a valid ISO 8601 UTC string, and `sha`
is a content digest for dedupe and echo detection. The journal does not store
row bodies; the sync engine reads the current row from the local store before
pushing.

Exports: `createEntry`, `entryForRecord`, `recordSha`, `dedupeEntries`,
`batchEntries` (alias `batchJournal`), `serializeJournal`, `deserializeJournal`.
`dedupeEntries` keeps the newest entry per `(table, uid)` (delete wins a
same-timestamp tie). Serialized journals are a versioned JSON document
(`{version: 1, entries: [...]}`); deserialization also accepts a bare array.

## Provider contract (`src/ui/lib/sync/provider.js`)

```js
{
  id: string,
  available(): Promise<boolean>,
  push(batch): Promise<{ token }>,
  pullSince(token): Promise<{ records, tombstones, token }>,
}
```

- `token` is an opaque provider cursor. `pullSince(null)` / `pullSince(undefined)`
  requests the full initial snapshot.
- `push(batch)` accepts `{records, tombstones}` (or a flat array of record and
  tombstone objects) and returns the provider's latest token.
- `pullSince(token)` returns only records/tombstones after that cursor plus the
  new token.

`SyncProvider` is the base interface (available fails/false, push/pull throw).
`MemoryProvider` is the reference implementation used by
`tests/worker/sync-core.test.js` and the template future adapters copy. It
behaves like a tiny sync server: accepted writes append to a revision log, LWW
suppresses stale record pushes, and a tombstone permanently blocks its
`(table, sync_uid)`.

Future providers also need to expose the same `id`, `available()`, `push()`,
and `pullSince()` names so the engine never branches on provider identity.

## iCloud / CloudKit mapping (native adapter)

The native iOS bridge (`native/serialstead-native/ios/Plugin/CloudKitBridgePlugin.swift`)
and its JS provider (`src/ui/lib/sync/cloudkit.js`) map the provider contract
onto CloudKit:

- **Container/zone**: one custom zone named `LibraryZone` in the app's private
  CloudKit database.
- **Record types**: one CKRecord type per synced table — `Work`, `Chapter`,
  `ChapterVersion`, `Bookmark`, `ReadingProgress`. Each CKRecord's record name
  is the row's `sync_uid` (stable across edits), and its fields mirror the
  row columns in snake_case. Store `updated_at` as a date/string field and keep
  `table_name`/`sync_uid` in the provider's returned record shape.
- **Assets**: chapter bodies and work covers larger than the 1 MB `CKRecord`
  size cap are stored as `CKAsset` fields (`body_text`/`cover`) instead of
  inline string fields. Small values stay inline. Binary content hashes
  (`content_hash`) identify immutable `ChapterVersion` records.
- **Tombstones**: deletes become tombstone records (or the provider's delete
  log entries) carrying `sync_uid`, `table_name`, and `deleted_at`; pulling
  them produces the `tombstones` array passed to `applyTombstones`.
- **Change tokens**: the opaque provider token is the serialized
  `CKServerChangeToken` returned by the zone-change fetch; passing it back to
  `pullSince` resumes from the last server change token.
- **Availability**: `available()` is false when the iCloud account is
  unavailable or the sync entitlement is locked. `src/ui/lib/native/storekit.js`
  checks the `sync-unlock` non-consumable product through the `StoreKitBridge`
  plugin.

The native shell exposes these bridges on `window.Capacitor.Plugins`
(`LibrarySQLite`, `StoreKitBridge`, `CloudKitBridge`); the JS sync core remains
UI-agnostic and only defines the shapes the adapters satisfy.

## Google Drive (future provider, same interface)

Google Drive is **designed for, not implemented** in this wave. It plugs in as
another `SyncProvider` with the same contract:

- One JSON file per record under the hidden `appDataFolder` (for example
  `<table>/<sync_uid>.json`), with tombstones stored as files carrying
  `deleted_at` (or in a dedicated tombstones folder). Large chapter bodies and
  covers use separate binary files referenced by id, mirroring the CKAsset
  split.
- The push/pull cursor token comes from Drive's `changes.list` page token
  (`startPageToken` / `nextPageToken`) scoped to `appDataFolder`.
- LWW merge and tombstone filtering remain in the shared sync core
  (`merge.js`); the Drive adapter only translates records/files and cursors.
