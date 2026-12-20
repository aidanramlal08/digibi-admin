// Shared wiring for the CRM routes. Underscore prefix keeps Vercel from making it a route.
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAuthed } from "../_auth.js";
import { createPgPool, type Db } from "../../crm/db/index.js";
import { HostingerMail } from "../../crm/mail/hostinger.js";
import { defaultStore, type BlobStore } from "../../crm/mail/storage.js";

export type Req = IncomingMessage & { body?: any; query?: Record<string, string | string[]> };
export type Res = ServerResponse & { status(code: number): Res; json(body: unknown): void };

let db: Promise<Db> | undefined;
export const getDb = () => (db ??= createPgPool());
export const getMail = () => new HostingerMail();
let store: BlobStore | undefined;
export const getStore = () => (store ??= defaultStore());

export function isCron(req: Req): boolean {
  const s = process.env.CRON_SECRET || "";
  return !!s && req.headers.authorization === `Bearer ${s}`;
}
export function isAdmin(req: Req): boolean { return isAuthed(req); }

export function q(req: Req, key: string): string | undefined {
  const v = req.query?.[key];
  return Array.isArray(v) ? v[0] : v;
}

export async function guarded(res: Res, fn: () => Promise<unknown>) {
  try {
    res.status(200).json({ ok: true, ...(await fn() as object) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e) });
  }
}
