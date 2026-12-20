import type { Db } from "./db/index.js";
import type { HostingerMail } from "./mail/hostinger.js";
import type { BlobStore } from "./mail/storage.js";
import { syncMailbox, registerMailboxes, type SyncOptions } from "./mail/sync.js";
import { classifyStored } from "./agents/classify.js";
import { actOnEmail } from "./agents/workers.js";

/**
 * End to end: pull new mail, store it, classify it, and let the agents act on it.
 * Classification failures are logged and retried by `classifyBacklog`, never block ingestion.
 */
export async function runSync(db: Db, mail: HostingerMail, store: BlobStore, opts: SyncOptions & { classify?: boolean } = {}) {
  const mailboxes = await registerMailboxes(db, mail);
  const results = [];
  for (const mb of mailboxes) {
    results.push({ mailbox: mb.address, ...(await syncMailbox(db, mail, store, mb, {
      ...opts,
      onMessage: opts.classify === false ? undefined : async (r) => {
        if (!r.created) return;
        await classifyAndAct(db, mail, r.id);
      },
    })) });
  }
  return results;
}

export async function classifyAndAct(db: Db, mail: HostingerMail | undefined, messageId: string) {
  try {
    const c = await classifyStored(db, messageId);
    if (c) await actOnEmail({ db, mail }, messageId, c);
  } catch (e) {
    await db.query(`insert into agent_events (agent, level, msg, detail) values ('classifier','error',$1,$2)`,
      [`Classification failed for ${messageId}`, { error: String(e) }]);
  }
}

/** Classifies stored messages that have no label yet, oldest first (backfill, or retries). */
export async function classifyBacklog(db: Db, mail: HostingerMail | undefined, limit = 50, deadline?: number) {
  const { rows } = await db.query<{ id: string }>(
    `select id from email_messages where classified_at is null order by sent_at asc nulls first limit $1`, [limit]);
  let n = 0;
  for (const r of rows) {
    if (deadline && Date.now() > deadline) break;
    await classifyAndAct(db, mail, r.id);
    n++;
  }
  return n;
}

export async function backlogCount(db: Db) {
  const r = await db.query<{ n: number }>(`select count(*)::int n from email_messages where classified_at is null`);
  return r.rows[0]!.n;
}
