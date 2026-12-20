import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Minimal query interface. Satisfied by `pg.Pool`, `pg.Client` and PGlite (used in tests). */
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export async function createPgPool(connectionString = process.env.DATABASE_URL): Promise<Db> {
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const { default: pg } = await import("pg");
  return new pg.Pool({ connectionString, max: 5 });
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
