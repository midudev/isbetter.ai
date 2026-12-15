/**
 * In-memory fakes for the Cloudflare bindings, used by the server tests only.
 *
 * MemoryD1 runs every query against an in-memory SQLite database (node:sqlite)
 * with the real files in migrations/ applied, so the SQL under test is the SQL
 * that ships. It mirrors the D1 API shape and its binding rules (booleans are
 * stored as 0/1, `undefined` is rejected, batches are atomic).
 */

import type { D1AllResult, D1RunResult, D1Statement, Database } from "../db";
import type { RateLimitStore } from "../rate-limit";
import type { RecordingsBucket } from "../recordings";

const migrations = import.meta.glob<string>("../../../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

type Row = Record<string, unknown>;

interface SqliteStatement {
  all(...params: unknown[]): Row[];
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

function bindable(value: unknown): unknown {
  if (value === undefined)
    throw new TypeError("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

class MemoryStatement implements D1Statement {
  constructor(
    private readonly owner: MemoryD1,
    readonly query: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1Statement {
    return new MemoryStatement(this.owner, this.query, values.map(bindable));
  }

  rows(): Row[] {
    this.owner.log.push(this.query);
    return this.owner.sqlite
      .prepare(this.query)
      .all(...this.params)
      .map((row) => ({ ...row }));
  }

  execute(): D1RunResult {
    this.owner.log.push(this.query);
    const result = this.owner.sqlite.prepare(this.query).run(...this.params);
    return {
      success: true,
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid),
      },
    };
  }

  async first<T = Row>(): Promise<T | null> {
    this.owner.beforeQuery(this.query);
    return (this.rows()[0] as T | undefined) ?? null;
  }

  async all<T = Row>(): Promise<D1AllResult<T>> {
    this.owner.beforeQuery(this.query);
    return { success: true, results: this.rows() as T[], meta: {} };
  }

  async run(): Promise<D1RunResult> {
    this.owner.beforeQuery(this.query);
    return this.execute();
  }
}

export class MemoryD1 implements Database {
  /** Every query executed, in order — handy for asserting on side effects. */
  log: string[] = [];
  /** Set to make the next matching query/batch throw (simulates a D1 outage). */
  failWhen: ((query: string) => boolean) | null = null;

  constructor(readonly sqlite: SqliteDatabase) {}

  beforeQuery(query: string) {
    if (this.failWhen?.(query)) throw new Error(`D1 failure (simulated): ${query}`);
  }

  prepare(query: string): D1Statement {
    return new MemoryStatement(this, query);
  }

  async batch(statements: D1Statement[]): Promise<D1RunResult[]> {
    const memoryStatements = statements as MemoryStatement[];
    for (const statement of memoryStatements) this.beforeQuery(statement.query);
    this.sqlite.exec("BEGIN");
    try {
      const results = memoryStatements.map((statement) => statement.execute());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  /** Synchronous helper for test setup and assertions. */
  query<T = Row>(sql: string, ...params: unknown[]): T[] {
    return this.sqlite
      .prepare(sql)
      .all(...params.map(bindable))
      .map((row) => ({ ...row })) as T[];
  }
}

export async function createMemoryD1(): Promise<MemoryD1> {
  // Indirect specifier: node:sqlite has no bundled typings in this project.
  const specifier = "node:sqlite";
  const { DatabaseSync } = (await import(/* @vite-ignore */ specifier)) as {
    DatabaseSync: new (path: string) => SqliteDatabase;
  };
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const path of Object.keys(migrations).sort()) sqlite.exec(migrations[path]);
  return new MemoryD1(sqlite);
}

export class MemoryR2 implements RecordingsBucket {
  objects = new Map<string, { body: string; contentType?: string }>();
  failPuts = false;

  async put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ) {
    if (this.failPuts) throw new Error("R2 failure (simulated)");
    this.objects.set(key, { body: value, contentType: options?.httpMetadata?.contentType });
    return { key };
  }

  async get(key: string) {
    const object = this.objects.get(key);
    return object ? { text: async () => object.body } : null;
  }

  async delete(key: string) {
    this.objects.delete(key);
  }
}

export class MemoryKV implements RateLimitStore {
  store = new Map<string, string>();

  async get(key: string) {
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string) {
    this.store.set(key, value);
  }
}
