import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

/**
 * A local D1Database adapter backed by Node's built-in `node:sqlite`.
 *
 * It implements the slice of the D1 contract used by `src/worker/`:
 * `prepare(sql)`, immutable `.bind(...)`, `.first()`, `.all()`, `.run()`, and
 * `batch(stmts)`. Values are normalized to SQLite's input types so Worker code
 * can keep binding `undefined` and booleans the way it does against D1.
 */

export type LocalSqlValue = null | number | bigint | string | Uint8Array;

export interface D1ExecResult {
  results: unknown[];
  success: boolean;
  meta: Record<string, unknown>;
}

export interface D1QueryResult<T = Record<string, unknown>> extends D1ExecResult {
  results: T[];
  meta: {
    changes?: number;
    last_row_id?: number;
    [key: string]: unknown;
  };
}

export interface D1AdapterOptions {
  /** SQLite busy timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

function normalizeValue(value: unknown): LocalSqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof Date) return value.toISOString();
  throw new TypeError(`Unsupported D1 bind value: ${Object.prototype.toString.call(value)}`);
}

function cloneRow(row: Record<string, unknown>): Record<string, unknown> {
  const plain: Record<string, unknown> = {};
  for (const key of Object.keys(row)) plain[key] = row[key];
  return plain;
}

const ROW_RETURNING = /\bRETURNING\b/i;

function leadingKeyword(sql: string): string {
  let rest = sql;
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest.startsWith("--")) {
      const newline = rest.indexOf("\n");
      rest = newline === -1 ? "" : rest.slice(newline + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      rest = end === -1 ? "" : rest.slice(end + 2);
      continue;
    }
    break;
  }
  const match = /^([A-Za-z]+)/.exec(rest);
  return match ? match[1].toUpperCase() : "";
}

function statementReturnsRows(sql: string): boolean {
  const keyword = leadingKeyword(sql);
  if (keyword === "SELECT" || keyword === "WITH" || keyword === "PRAGMA" || keyword === "EXPLAIN" || keyword === "VALUES") {
    return true;
  }
  return ROW_RETURNING.test(sql);
}

export class D1Statement {
  readonly db: DatabaseSync;
  readonly sql: string;
  readonly params: LocalSqlValue[];

  constructor(db: DatabaseSync, sql: string, params: LocalSqlValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1Statement {
    return new D1Statement(this.db, this.sql, values.map(normalizeValue));
  }

  private statement(): StatementSync {
    return this.db.prepare(this.sql);
  }

  firstSync(colName?: string): unknown {
    const row = this.statement().get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) return row[colName] ?? null;
    return cloneRow(row);
  }

  allSync(): D1QueryResult {
    const rows = this.statement().all(...this.params) as Record<string, unknown>[];
    return { results: rows.map(cloneRow), success: true, meta: {} };
  }

  runSync(): D1QueryResult {
    const info = this.statement().run(...this.params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    return this.firstSync(colName) as T | null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1QueryResult<T>> {
    return this.allSync() as D1QueryResult<T>;
  }

  async run(): Promise<D1QueryResult<never>> {
    return this.runSync() as D1QueryResult<never>;
  }

  /** True when the statement yields rows (SELECT, PRAGMA, or RETURNING). */
  returnsRows(): boolean {
    return statementReturnsRows(this.sql);
  }
}

export class D1Adapter {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string, options: D1AdapterOptions = {}) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(path.resolve(dbPath));
      mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    const timeout = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
    this.db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }

  prepare(sql: string): D1Statement {
    return new D1Statement(this.db, sql, []);
  }

  async batch(statements: D1Statement[]): Promise<D1QueryResult[]> {
    const results: D1QueryResult[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of statements) {
        if (!(statement instanceof D1Statement)) {
          throw new TypeError("batch() expects statements created by D1Adapter.prepare()");
        }
        results.push(statement.returnsRows() ? statement.allSync() : statement.runSync());
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already be gone after a fatal SQLite error.
      }
      throw err;
    }
    return results;
  }

  checkpointAndClose(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      this.db.close();
    }
  }
}
