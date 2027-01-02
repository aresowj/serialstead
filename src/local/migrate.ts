import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

/**
 * Startup migrations for the local SQLite database.
 *
 * Applies `migrations/*.sql` in lexicographic order, recording each full file
 * name in Wrangler's `d1_migrations` table so an externally migrated database
 * stays interoperable. Each migration runs in its own transaction. When an
 * existing database has pending migrations, a WAL-safe snapshot named
 * `<dbPath>.pre-migration-<timestamp>.bak` is written first.
 */

const MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  applied_at TEXT NOT NULL
)`;

export interface MigrateOptions {
  /** Directory containing numbered `.sql` files (default `./migrations`). */
  migrationsDir?: string;
}

export interface MigrateResult {
  /** Full migration file names applied during this call, in order. */
  applied: string[];
  /** Path to the pre-migration backup, when one was made. */
  backupPath: string | null;
}

export function listMigrationFiles(migrationsDir: string): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

function stripForeignKeysPragma(sql: string): string {
  return sql.replace(/^\s*PRAGMA\s+foreign_keys\s*=\s*(?:ON|OFF|TRUE|FALSE|1|0)\s*;\s*$/gim, "");
}

export async function migrateDatabase(dbPath: string, options: MigrateOptions = {}): Promise<MigrateResult> {
  const migrationsDir = path.resolve(options.migrationsDir ?? path.resolve(process.cwd(), "migrations"));
  const files = listMigrationFiles(migrationsDir);
  const existedBefore = existsSync(dbPath);
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  let backupPath: string | null = null;
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");

    const migrationTableExists = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'").get(),
    );
    const alreadyApplied = new Set<string>();
    if (migrationTableExists) {
      const rows = db.prepare("SELECT name FROM d1_migrations").all() as { name: unknown }[];
      for (const row of rows) alreadyApplied.add(String(row.name));
    }
    const pending = files.filter((name) => !alreadyApplied.has(name));

    // Snapshot an existing database before changing anything, including the
    // d1_migrations table itself. The backup API reads through WAL safely; the
    // checkpoint keeps the file self-contained for anyone inspecting it.
    if (pending.length > 0 && existedBefore) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      let candidate = `${dbPath}.pre-migration-${stamp}.bak`;
      let suffix = 1;
      while (existsSync(candidate)) {
        candidate = `${dbPath}.pre-migration-${stamp}-${suffix++}.bak`;
      }
      backupPath = candidate;
      await backup(db, backupPath);
    }

    db.exec(MIGRATIONS_TABLE_SQL);

    const applied: string[] = [];
    for (const name of pending) {
      const sql = stripForeignKeysPragma(readFileSync(path.join(migrationsDir, name), "utf8"));
      db.exec("BEGIN IMMEDIATE");
      try {
        // Another process may have applied this migration while we waited for
        // the write lock (or between backups); re-check inside the transaction.
        const already = db.prepare("SELECT 1 AS applied FROM d1_migrations WHERE name = ?").get(name);
        if (already) {
          db.exec("COMMIT");
          continue;
        }
        db.exec(sql);
        db.prepare("INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)").run(
          name,
          new Date().toISOString(),
        );
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // The transaction is already rolled back after a fatal SQLite error.
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Migration ${name} failed: ${message}`, { cause: err });
      }
      applied.push(name);
    }

    return { applied, backupPath };
  } finally {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // The database may already be unusable after a failed migration.
    }
    db.close();
  }
}
