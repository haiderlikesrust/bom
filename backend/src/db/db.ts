import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { SCHEMA_SQL } from "./schema";

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  /** Runs fn inside a single transaction; rolls back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** Production driver: node-postgres pool. */
export function pgDb(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // An idle connection that drops (the database restarting, a network blip) is reported here. Without a listener
  // Node treats it as fatal and the process exits; with one, the pool just opens a new connection on the next query.
  pool.on("error", (e) => console.error(`[db] idle connection lost: ${e.message}`));
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await pool.query(sql, params as unknown[]);
      return { rows: r.rows as T[] };
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({
          async query<U>(sql: string, params: unknown[] = []) {
            const r = await client.query(sql, params as unknown[]);
            return { rows: r.rows as U[] };
          },
        });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * Embedded Postgres (PGlite, real Postgres compiled to WASM). Used by the test
 * suite and the local demo so neither needs a database server. `dataDir`
 * undefined keeps everything in memory.
 */
export async function pgliteDb(dataDir?: string): Promise<Db> {
  const lite = dataDir ? new PGlite(dataDir) : new PGlite();
  await lite.waitReady;
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await lite.query(sql, params as unknown[]);
      return { rows: r.rows as T[] };
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      return lite.transaction(async (t) =>
        fn({
          async query<U>(sql: string, params: unknown[] = []) {
            const r = await t.query(sql, params as unknown[]);
            return { rows: r.rows as U[] };
          },
        }),
      ) as Promise<T>;
    },
    async exec(sql: string) {
      await lite.exec(sql);
    },
    async close() {
      await lite.close();
    },
  };
}

export async function migrate(db: Db): Promise<void> {
  await db.exec(SCHEMA_SQL);
}

/** DATABASE_URL=postgres://... for production, pglite://<dir> or pglite:memory for local. */
export async function openDb(url: string): Promise<Db> {
  if (url.startsWith("pglite:")) {
    const rest = url.slice("pglite:".length).replace(/^\/\//, "");
    return pgliteDb(rest === "memory" || rest === "" ? undefined : rest);
  }
  return pgDb(url);
}

export const big = (v: unknown): bigint => (v === null || v === undefined ? 0n : BigInt(String(v)));
