import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

type RunResult = {
  success: true;
  meta: { changes: number; last_row_id: number | bigint; duration: number };
};
type AllResult<T> = { success: true; results: T[]; meta: { duration: number } };

const databasePath = String(process.env.NEO_DB_PATH ?? "").trim();
if (!databasePath || !path.isAbsolute(databasePath)) {
  throw new Error("NAS Node runtime requires an absolute NEO_DB_PATH");
}
if (!fs.existsSync(databasePath) && process.env.NEO_DB_ALLOW_INIT !== "1") {
  throw new Error("NAS SQLite file is missing; refusing to create a possibly empty replacement");
}
fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
process.umask(0o077);

const sqlite = new Database(databasePath, { timeout: 5000 });
fs.chmodSync(databasePath, 0o600);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("synchronous = NORMAL");
sqlite.pragma("foreign_keys = ON");
sqlite.pragma("busy_timeout = 5000");

class NodeD1Statement {
  constructor(
    private readonly sql: string,
    private readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]) {
    return new NodeD1Statement(this.sql, values);
  }

  private prepared() {
    return sqlite.prepare(this.sql);
  }

  all<T = Record<string, unknown>>(): AllResult<T> {
    const start = performance.now();
    const statement = this.prepared();
    const results = (statement.reader ? statement.all(...this.values) : []) as T[];
    return { success: true, results, meta: { duration: performance.now() - start } };
  }

  first<T = Record<string, unknown>>(column?: string): T | null {
    const row = this.prepared().get(...this.values) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  raw<T = unknown[]>(): T[] {
    const stmt = this.prepared();
    const rows = stmt.raw(true).all(...this.values) as T[];
    return rows;
  }

  run(): RunResult {
    const start = performance.now();
    const result = this.prepared().run(...this.values);
    return {
      success: true,
      meta: {
        changes: result.changes,
        last_row_id: result.lastInsertRowid,
        duration: performance.now() - start,
      },
    };
  }

  allSync() {
    return this.prepared().all(...this.values);
  }

  runSync() {
    return this.prepared().run(...this.values);
  }
}

export const nodeD1 = {
  prepare(sql: string) {
    return new NodeD1Statement(sql);
  },
  batch<T extends NodeD1Statement[]>(statements: T) {
    const runBatch = sqlite.transaction(() =>
      statements.map((statement) => {
        const prepared = sqlite.prepare(statement["sql"]);
        // D1 batch returns selected rows as results and mutation metadata for writes.
        if (prepared.reader) {
          return { success: true, results: statement.allSync(), meta: { duration: 0 } };
        }
        const result = statement.runSync();
        return {
          success: true,
          results: [],
          meta: { changes: result.changes, last_row_id: result.lastInsertRowid, duration: 0 },
        };
      }),
    );
    return Promise.resolve(runBatch());
  },
  exec(sql: string) {
    const start = performance.now();
    sqlite.exec(sql);
    return { count: 0, duration: performance.now() - start };
  },
  close() {
    sqlite.close();
  },
};

export type NodeD1Binding = typeof nodeD1;
