import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { migrateDatabase } from "../../src/local/migrate.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS_DIR = path.join(ROOT, "migrations");
const MIGRATION_NAMES = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "serialstead-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function schemaSnapshot(db) {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
          AND name != 'd1_migrations'
          AND name NOT LIKE 'chapters_fts_%'
        ORDER BY name`,
    )
    .all()
    .map((row) => String(row.name));
  const columns = {};
  for (const table of tables) {
    // ALTER TABLE appends columns, so compare per column name rather than order.
    columns[table] = db
      .prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`)
      .all()
      .map((row) => [String(row.name), row.type, row.notnull, row.dflt_value, row.pk])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  const indexes = db
    .prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((row) => [row.name, row.tbl_name]);
  return { tables, columns, indexes };
}

test("fresh database applies every migration and matches schema.sql", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "library.sqlite3");
  const result = await migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR });
  assert.deepEqual(result.applied, MIGRATION_NAMES);
  assert.equal(result.backupPath, null);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".bak")),
    [],
  );

  const db = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch {}
  });
  const rows = db.prepare("SELECT name, applied_at FROM d1_migrations ORDER BY id").all();
  assert.deepEqual(
    rows.map((row) => row.name),
    MIGRATION_NAMES,
  );
  for (const row of rows) assert.ok(typeof row.applied_at === "string" && row.applied_at.length > 0);

  const schemaDb = new DatabaseSync(":memory:");
  schemaDb.exec(readFileSync(path.join(ROOT, "schema.sql"), "utf8"));
  assert.deepEqual(schemaSnapshot(db), schemaSnapshot(schemaDb));
  schemaDb.close();
});

test("re-running migrations is idempotent and preserves data", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "library.sqlite3");
  await migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR });

  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO works (slug, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "kept",
    "Kept",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.close();

  const rerun = await migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR });
  assert.deepEqual(rerun.applied, []);
  assert.equal(rerun.backupPath, null);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".bak")),
    [],
  );

  const check = new DatabaseSync(dbPath);
  assert.equal(check.prepare("SELECT title FROM works WHERE slug = ?").get("kept").title, "Kept");
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n, MIGRATION_NAMES.length);
  check.close();
});

test("upgrading an existing database writes a WAL-safe pre-migration backup", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "library.sqlite3");
  const partial = new DatabaseSync(dbPath);
  partial.exec("PRAGMA journal_mode = WAL");
  partial.exec(readFileSync(path.join(MIGRATIONS_DIR, "0001_schema.sql"), "utf8"));
  partial.exec(
    `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, applied_at TEXT NOT NULL)`,
  );
  partial.prepare("INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)").run(
    "0001_schema.sql",
    "2026-01-01T00:00:00.000Z",
  );
  partial
    .prepare("INSERT INTO works (slug, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("existing", "Existing Work", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  partial.close();

  const result = await migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR });
  assert.deepEqual(result.applied, MIGRATION_NAMES.slice(1));
  assert.ok(result.backupPath);
  assert.equal(path.dirname(result.backupPath), dir);
  assert.match(path.basename(result.backupPath), /^library\.sqlite3\.pre-migration-.+\.bak$/);
  assert.ok(existsSync(result.backupPath));

  const backup = new DatabaseSync(result.backupPath, { readOnly: true });
  assert.equal(backup.prepare("SELECT title FROM works WHERE slug = ?").get("existing").title, "Existing Work");
  assert.equal(
    backup.prepare("PRAGMA table_info(works)").all().some((col) => col.name === "lang"),
    false,
    "backup predates pending migrations",
  );
  backup.close();

  const upgraded = new DatabaseSync(dbPath);
  assert.equal(upgraded.prepare("SELECT title FROM works WHERE slug = ?").get("existing").title, "Existing Work");
  assert.equal(
    upgraded.prepare("PRAGMA table_info(works)").all().some((col) => col.name === "lang"),
    true,
  );
  assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n, MIGRATION_NAMES.length);
  upgraded.close();
});

test("a failing migration rolls back its transaction and is not recorded", async (t) => {
  const dir = tempDir(t);
  const migrations = path.join(dir, "migrations");
  mkdirSync(migrations);
  writeFileSync(path.join(migrations, "0001_ok.sql"), "CREATE TABLE ok (id INTEGER PRIMARY KEY);");
  writeFileSync(
    path.join(migrations, "0002_bad.sql"),
    "CREATE TABLE should_rollback (id INTEGER);\nINSERT INTO missing_table (x) VALUES (1);",
  );
  const dbPath = path.join(dir, "library.sqlite3");
  await assert.rejects(migrateDatabase(dbPath, { migrationsDir: migrations }), /0002_bad\.sql/);

  const db = new DatabaseSync(dbPath);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.ok(tables.includes("ok"));
  assert.equal(tables.includes("should_rollback"), false);
  assert.deepEqual(
    db.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((row) => row.name),
    ["0001_ok.sql"],
  );
  db.close();
});

test("concurrent startup migration does not apply a pending migration twice", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "library.sqlite3");
  const partial = new DatabaseSync(dbPath);
  partial.exec("PRAGMA journal_mode = WAL");
  partial.exec(readFileSync(path.join(MIGRATIONS_DIR, "0001_schema.sql"), "utf8"));
  partial.exec(
    `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, applied_at TEXT NOT NULL)`,
  );
  partial.prepare("INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)").run(
    "0001_schema.sql",
    "2026-01-01T00:00:00.000Z",
  );
  partial.close();

  const results = await Promise.all([
    migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR }),
    migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR }),
  ]);
  const appliers = results.filter((result) => result.applied.length > 0);
  const waiters = results.filter((result) => result.applied.length === 0);
  assert.equal(appliers.length, 1, "exactly one process applies pending migrations");
  assert.deepEqual(appliers[0].applied, MIGRATION_NAMES.slice(1));
  assert.ok(appliers[0].backupPath, "the applying process takes the backup");
  assert.equal(waiters[0].backupPath, null, "the waiting process takes no spurious backup");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".bak")),
    [path.basename(appliers[0].backupPath)],
  );

  const check = new DatabaseSync(dbPath);
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n, MIGRATION_NAMES.length);
  check.close();
});

test("recovers from a corrupt stale migration lockfile", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "library.sqlite3");
  const lockPath = `${dbPath}.migration.lock`;
  writeFileSync(lockPath, '{"pid":');
  const old = new Date(Date.now() - 10_000);
  utimesSync(lockPath, old, old);

  const result = await migrateDatabase(dbPath, { migrationsDir: MIGRATIONS_DIR });
  assert.deepEqual(result.applied, MIGRATION_NAMES);
  assert.equal(existsSync(lockPath), false, "stale lock rescued and released");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes(".stale-")),
    [],
    "rescued lock copy is removed",
  );
});
