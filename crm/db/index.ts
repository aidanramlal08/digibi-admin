import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Minimal query interface. Satisfied by `pg.Pool`, `pg.Client` and PGlite (used in tests). */
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * DATABASE_URL may hold several comma-separated candidates (e.g. Supabase poolers on two clusters);
 * the first that accepts a connection is used for the life of the process.
 */
export async function createPgPool(urls = process.env.DATABASE_URL): Promise<Db> {
  if (!urls) throw new Error("DATABASE_URL is not set");
  const { default: pg } = await import("pg");
  const candidates = urls.split(",").map((s) => s.trim()).filter(Boolean);
  let lastErr: unknown;
  for (const connectionString of candidates) {
    const pool = new pg.Pool({ connectionString, max: 5, ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(connectionString) ? undefined : { rejectUnauthorized: false } });
    try {
      await pool.query("select 1");
      return pool;
    } catch (e) {
      lastErr = e;
      await pool.end().catch(() => {});
    }
  }
  throw lastErr;
}

/** Applies every db/migrations/*.sql file in name order. Each file is idempotent. */
export async function migrate(db: Db & { exec?: (sql: string) => Promise<unknown> }, dir = join(dirname(fileURLToPath(import.meta.url)), "migrations")) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    const sql = await readFile(join(dir, f), "utf8");
    // PGlite needs exec() for multi-statement scripts; pg accepts them via query().
    if (db.exec) await db.exec(sql);
    else await db.query(sql);
  }
  return files;
}

export async function one<T = any>(db: Db, sql: string, params?: unknown[]): Promise<T | undefined> {
  const { rows } = await db.query<T>(sql, params);
  return rows[0];
}
