import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { D1Adapter } from "../../src/local/d1.ts";

function openDb(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "serialstead-d1-"));
  const adapter = new D1Adapter(path.join(dir, "test.sqlite3"));
  t.after(() => {
    try {
      adapter.checkpointAndClose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { adapter, dir };
}

test("opens with WAL, NORMAL sync, foreign keys, and a busy timeout", async (t) => {
  const { adapter } = openDb(t);
  assert.equal(await adapter.prepare("PRAGMA journal_mode").first("journal_mode"), "wal");
  assert.equal(await adapter.prepare("PRAGMA synchronous").first("synchronous"), 1);
  assert.equal(await adapter.prepare("PRAGMA foreign_keys").first("foreign_keys"), 1);
  assert.equal(await adapter.prepare("PRAGMA busy_timeout").first("timeout"), 5000);
});

test("prepare/bind/first/all/run cover the Worker subset with D1 value normalization", async (t) => {
  const { adapter } = openDb(t);
  await adapter
    .prepare(
      `CREATE TABLE items (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT NOT NULL UNIQUE,
         active INTEGER,
         note TEXT,
         payload BLOB
       )`,
    )
    .run();

  const inserted = await adapter
    .prepare("INSERT INTO items (name, active, note, payload) VALUES (?, ?, ?, ?)")
    .bind("alpha", true, undefined, Uint8Array.from([1, 2, 3]).buffer)
    .run();
  assert.deepEqual(inserted.results, []);
  assert.equal(inserted.success, true);
  assert.equal(inserted.meta.changes, 1);
  assert.equal(inserted.meta.last_row_id, 1);

  const row = await adapter.prepare("SELECT * FROM items WHERE id = ?").bind(1).first();
  assert.equal(Object.getPrototypeOf(row), Object.prototype, "rows are cloned plain objects");
  assert.equal(row.name, "alpha");
  assert.equal(row.active, 1);
  assert.equal(row.note, null);
  assert.deepEqual(Array.from(row.payload), [1, 2, 3]);

  assert.equal(await adapter.prepare("SELECT name FROM items WHERE id = ?").bind(1).first("name"), "alpha");
  assert.equal(await adapter.prepare("SELECT note FROM items WHERE id = ?").bind(1).first("note"), null);
  assert.equal(await adapter.prepare("SELECT * FROM items WHERE id = ?").bind(99).first(), null);
  assert.equal(await adapter.prepare("SELECT name FROM items WHERE id = ?").bind(99).first("name"), null);

  // bind() returns an immutable copy; the earlier statement keeps its values.
  const query = adapter.prepare("SELECT name FROM items WHERE name = ?");
  const alphaQuery = query.bind("alpha");
  const betaQuery = alphaQuery.bind("beta");
  assert.equal(await alphaQuery.first("name"), "alpha");
  assert.equal(await betaQuery.first("name"), null);

  const second = await adapter
    .prepare("INSERT INTO items (name, active, note) VALUES (?, ?, ?)")
    .bind("beta", false, "hello")
    .run();
  assert.equal(second.meta.last_row_id, 2);
  assert.equal(await betaQuery.first("name"), "beta");

  const all = await adapter.prepare("SELECT id, name FROM items ORDER BY id").all();
  assert.equal(all.success, true);
  assert.equal(all.results.length, 2);
  assert.equal(Object.getPrototypeOf(all.results[0]), Object.prototype);
  assert.deepEqual(all.results.map((r) => r.name), ["alpha", "beta"]);

  const updated = await adapter.prepare("UPDATE items SET note = ? WHERE name = ?").bind("changed", "alpha").run();
  assert.equal(updated.meta.changes, 1);
  assert.equal(await adapter.prepare("SELECT note FROM items WHERE name = ?").bind("alpha").first("note"), "changed");

  const returning = await adapter
    .prepare("INSERT INTO items (name) VALUES (?) RETURNING id, name")
    .bind("gamma")
    .first();
  assert.deepEqual(returning, { id: 3, name: "gamma" });
});

test("batch() runs in one transaction, distinguishes rows, and rolls back on error", async (t) => {
  const { adapter } = openDb(t);
  await adapter.prepare("CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL UNIQUE, n INTEGER)").run();
  await adapter.prepare("CREATE TABLE uniq (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL)").run();

  const results = await adapter.batch([
    adapter.prepare("INSERT INTO pairs (label, n) VALUES (?, ?)").bind("one", 1),
    adapter.prepare("SELECT label, n FROM pairs ORDER BY id"),
    adapter.prepare("INSERT INTO pairs (label, n) VALUES (?, ?) RETURNING id, label").bind("two", 2),
    adapter.prepare("UPDATE pairs SET n = n + 10 WHERE label = ?").bind("one"),
    adapter.prepare("SELECT SUM(n) AS total FROM pairs"),
  ]);
  assert.equal(results.length, 5);
  assert.equal(results[0].meta.changes, 1);
  assert.equal(results[0].meta.last_row_id, 1);
  assert.deepEqual(results[1].results, [{ label: "one", n: 1 }]);
  assert.deepEqual(results[2].results, [{ id: 2, label: "two" }]);
  assert.equal(results[3].meta.changes, 1);
  assert.equal(results[4].results[0].total, 13);

  await assert.rejects(
    adapter.batch([
      adapter.prepare("INSERT INTO uniq (name) VALUES (?)").bind("dup"),
      adapter.prepare("INSERT INTO uniq (name) VALUES (?)").bind("dup"),
    ]),
    /UNIQUE|constraint/i,
  );
  assert.equal(await adapter.prepare("SELECT COUNT(*) AS n FROM uniq").first("n"), 0, "failed batch rolls back");
});

test("FTS5 trigram search works for CJK and ASCII substrings", async (t) => {
  const { adapter } = openDb(t);
  await adapter.prepare("CREATE VIRTUAL TABLE docs_fts USING fts5(content, tokenize='trigram')").run();
  await adapter
    .prepare("INSERT INTO docs_fts (content) VALUES (?)")
    .bind("他推开门，屋子里的光线很暗，只有窗外的路灯把影子投在地板上。")
    .run();
  await adapter
    .prepare("INSERT INTO docs_fts (content) VALUES (?)")
    .bind("The distinctive phrase lives in paragraph one.")
    .run();

  const cjk = await adapter.prepare("SELECT content FROM docs_fts WHERE docs_fts MATCH ?").bind('"屋子里"').all();
  assert.equal(cjk.results.length, 1);
  assert.match(cjk.results[0].content, /光线很暗/);

  const ascii = await adapter.prepare("SELECT content FROM docs_fts WHERE docs_fts MATCH ?").bind('"distinctive"').all();
  assert.equal(ascii.results.length, 1);
  assert.match(ascii.results[0].content, /paragraph one/);
});

test("checkpointAndClose is idempotent and checkpoints WAL", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "serialstead-d1-close-"));
  const dbPath = path.join(dir, "close.sqlite3");
  try {
    const adapter = new D1Adapter(dbPath);
    await adapter.prepare("CREATE TABLE t (x INTEGER)").run();
    await adapter.prepare("INSERT INTO t (x) VALUES (1)").run();
    adapter.checkpointAndClose();
    adapter.checkpointAndClose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("batch rejects statements from another adapter and uses prepared column metadata", async (t) => {
  const { adapter } = openDb(t);
  const other = new D1Adapter(":memory:");
  t.after(() => other.checkpointAndClose());
  await adapter.prepare("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)").run();
  await adapter.prepare("INSERT INTO notes (body) VALUES ('one')").run();
  await other.prepare("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)").run();

  await assert.rejects(
    adapter.batch([other.prepare("INSERT INTO notes (body) VALUES ('foreign')")]),
    /this D1Adapter/,
  );
  assert.equal(await adapter.prepare("SELECT COUNT(*) AS n FROM notes").first("n"), 1);

  const results = await adapter.batch([
    adapter.prepare("WITH c AS (SELECT 'two' AS body) UPDATE notes SET body = (SELECT body FROM c)"),
    adapter.prepare("-- RETURNING is only a comment here\nUPDATE notes SET body = 'three'"),
    adapter.prepare("WITH c AS (SELECT 42 AS answer) SELECT answer FROM c"),
  ]);
  assert.equal(results[0].meta.changes, 1);
  assert.deepEqual(results[0].results, []);
  assert.equal(results[1].meta.changes, 1);
  assert.deepEqual(results[1].results, []);
  assert.deepEqual(results[2].results, [{ answer: 42 }]);
  assert.equal(await adapter.prepare("SELECT body FROM notes").first("body"), "three");
});
