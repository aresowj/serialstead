import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

/**
 * Startup migrations for the local SQLite database.
 *
 * Applies `migrations/*.sql` in lexicographic order, recording each full file
 * name in Wrangler's `d1_migrations` table so an externally migrated database
 * stays interoperable. Each migration runs in its own transaction. When an
 * existing database has pending migrations, a WAL-safe snapshot named
 * `<dbPath>.pre-migration-<timestamp>-<pid>-<nonce>.bak` is written first.
 * A lock file serializes concurrent process startups so only the process that
 * applies migrations writes a backup.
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

async function rescueStaleLock(lockPath: string): Promise<void> {
  const stalePath = `${lockPath}.stale-${randomUUID()}`;
  try {
    await rename(lockPath, stalePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  await unlink(stalePath).catch(() => {});
}

async function acquireMigrationLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 120_000;
  const nonce = randomUUID();
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), nonce }));
        await handle.close();
      } catch (err) {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
        throw err;
      }
      return async () => {
        try {
          const info = JSON.parse(await readFile(lockPath, "utf8")) as { nonce?: unknown };
          if (info.nonce !== nonce) return;
        } catch {
          // Missing, corrupt, or unreadable lockfiles are not provably ours.
          return;
        }
        await unlink(lockPath).catch(() => {});
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for migration lock: ${lockPath}`);
      }
      let info: { pid?: unknown } | null = null;
      try {
        const raw = await readFile(lockPath, "utf8");
        try {
          info = JSON.parse(raw) as { pid?: unknown };
        } catch {
          info = null;
        }
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") continue;
        info = null;
      }
      if (info === null) {
        try {
          const st = await stat(lockPath);
          if (Date.now() - st.mtimeMs > 5000) {
            await rescueStaleLock(lockPath);
            continue;
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw statErr;
        }
      } else {
        const pid = typeof info.pid === "number" && info.pid > 0 ? info.pid : null;
        let alive = false;
        if (pid !== null) {
          if (pid === process.pid) {
            alive = true;
          } else {
            try {
              process.kill(pid, 0);
              alive = true;
            } catch (killErr) {
              alive = (killErr as NodeJS.ErrnoException).code !== "ESRCH";
            }
          }
        }
        if (!alive) {
          await rescueStaleLock(lockPath);
          continue;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

export async function migrateDatabase(dbPath: string, options: MigrateOptions = {}): Promise<MigrateResult> {
  const migrationsDir = path.resolve(options.migrationsDir ?? path.resolve(process.cwd(), "migrations"));
  const files = listMigrationFiles(migrationsDir);
  const isMemory = dbPath === ":memory:";
  const resolvedDbPath = isMemory ? dbPath : path.resolve(dbPath);
  if (!isMemory) {
    mkdirSync(path.dirname(resolvedDbPath), { recursive: true });
  }
  const releaseLock = isMemory
    ? async () => {}
    : await acquireMigrationLock(`${resolvedDbPath}.migration.lock`);
  let db: DatabaseSync | null = null;
  let backupPath: string | null = null;
  try {
    const existedBefore = !isMemory && existsSync(resolvedDbPath);
    db = new DatabaseSync(resolvedDbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");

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
    // d1_migrations table itself. The lock serializes concurrent startups, so
    // only the process applying pending migrations creates a backup.
    if (pending.length > 0 && existedBefore) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupPath = `${resolvedDbPath}.pre-migration-${stamp}-${process.pid}-${randomUUID().slice(0, 8)}.bak`;
      await backup(db, backupPath);
    }

    db.exec(MIGRATIONS_TABLE_SQL);

    const applied: string[] = [];
    for (const name of pending) {
      const sql = stripForeignKeysPragma(readFileSync(path.join(migrationsDir, name), "utf8"));
      db.exec("BEGIN IMMEDIATE");
      try {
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
      if (db) {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // The database may already be unusable after a failed migration.
        }
        db.close();
      }
    } finally {
      await releaseLock();
    }
  }
}
