import type { Db } from "../db/index.js";
import { one } from "../db/index.js";
import type { HostingerMail, HFolder } from "./hostinger.js";
import { ingestRaw, type IngestResult, type MailboxRow } from "./ingest.js";
import type { BlobStore } from "./storage.js";

/** Folders skipped unless INCLUDE_FOLDERS says otherwise. */
const SKIP_SPECIAL = new Set(["\\Junk", "\\Trash", "\\Drafts"]);

export function shouldInclude(f: HFolder): boolean {
  const only = (process.env.INCLUDE_FOLDERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (only.length) return only.includes(f.path);
  if (f.specialUse && SKIP_SPECIAL.has(f.specialUse)) return false;
  return !/^(INBOX[./])?(spam|junk|trash|deleted( items)?|drafts)$/i.test(f.path);
}

/** Registers every mailbox the token can see. */
export async function registerMailboxes(db: Db, api: HostingerMail): Promise<MailboxRow[]> {
  const me = await api.me();
  for (const m of me.mailboxes) {
    await db.query(
      `insert into mailboxes (address, hostinger_resource_id) values (lower($1), $2)
       on conflict (hostinger_resource_id) do update set address = excluded.address`, [m.address, m.resourceId]);
  }
  return (await db.query<MailboxRow>(`select id, address, hostinger_resource_id from mailboxes order by address`)).rows;
}

export interface SyncOptions {
  /** YYYY-MM-DD. Only messages on/after this date (used for the first 30-day slice). */
  since?: string;
  /** Stop after this many new messages. */
  maxMessages?: number;
  /** Stop starting new messages after this time (ms since epoch), to fit a serverless time limit. */
  deadline?: number;
  /** Called for each newly stored message, e.g. to classify it. */
  onMessage?: (r: IngestResult) => Promise<void>;
  log?: (msg: string) => void;
}

/**
 * Incremental, resumable sync of one mailbox. Each folder keeps a UID cursor, so the same
 * function does the full historical backfill (run repeatedly until done) and the live top-up.
 */
export async function syncMailbox(db: Db, api: HostingerMail, store: BlobStore, mailbox: MailboxRow, opts: SyncOptions = {}) {
  const log = opts.log ?? (() => {});
  const folders = await api.listFolders(mailbox.hostinger_resource_id);
  let budget = opts.maxMessages ?? Infinity;
  let stored = 0, skipped = 0, failed = 0;

  for (const f of folders) {
    const include = shouldInclude(f);
    await db.query(
      `insert into mailbox_folders (mailbox_id, path, special_use, include, message_count) values ($1,$2,$3,$4,$5)
       on conflict (mailbox_id, path) do update set special_use = excluded.special_use, message_count = excluded.message_count, updated_at = now()`,
      [mailbox.id, f.path, f.specialUse, include, f.messageCount]);
    const row = (await one<{ include: boolean; last_uid: string }>(db,
      `select include, last_uid from mailbox_folders where mailbox_id = $1 and path = $2`, [mailbox.id, f.path]))!;
    if (!row.include || f.messageCount === 0) continue;

    // A dated slice (the first 30-day test) never moves the saved cursor, so the full
    // backfill later still starts from the oldest message; dedupe makes the overlap free.
    const persist = !opts.since;
    let lastUid = persist ? Number(row.last_uid) : 0;
    const startUid = lastUid + 1;
    let page = 1, complete = false;
    while (budget > 0) {
      // Oldest first from the cursor. IMAP's "N:*" always returns the newest message, so filter.
      const res = await api.searchMessages(mailbox.hostinger_resource_id, f.path,
        { uid: `${startUid}:*`, ...(opts.since ? { since: opts.since } : {}) }, page, 100, "uid");
      const batch = res.data.filter((m) => m.uid > lastUid).sort((a, b) => a.uid - b.uid);
      for (const m of batch) {
        if (opts.deadline && Date.now() > opts.deadline) budget = 0;
        if (budget <= 0) break;
        try {
          const raw = await api.getMessageSource(mailbox.hostinger_resource_id, f.path, m.uid);
          const r = await ingestRaw(db, store, mailbox, f.path, m.uid, raw, { folderSpecialUse: f.specialUse });
          if (r.created) { stored++; budget--; if (opts.onMessage) await opts.onMessage(r); } else skipped++;
        } catch (e) {
          failed++;
          await db.query(`insert into agent_events (agent, level, msg, detail) values ('sync','error',$1,$2)`,
            [`Failed ${mailbox.address} ${f.path} uid ${m.uid}`, { error: String(e) }]);
          throw e; // cursor stays before this message, so the next run retries it
        }
        lastUid = m.uid;
        if (persist) await db.query(
          `update mailbox_folders set last_uid = $3, updated_at = now() where mailbox_id = $1 and path = $2`,
          [mailbox.id, f.path, lastUid]);
      }
      if (page >= (res.pagination?.totalPages ?? 1) || res.data.length === 0) { complete = budget > 0; break; }
      page++;
    }
    if (complete && persist) {
      await db.query(`update mailbox_folders set backfill_done = true where mailbox_id = $1 and path = $2`, [mailbox.id, f.path]);
    }
    log(`${mailbox.address} ${f.path}: cursor uid ${lastUid}`);
    if (budget <= 0) break;
  }

  const pending = await one<{ n: number }>(db,
    `select count(*)::int n from mailbox_folders where mailbox_id = $1 and include and not backfill_done`, [mailbox.id]);
  await db.query(`update mailboxes set last_synced_at = now(), backfill_status = $2 where id = $1`,
    [mailbox.id, opts.since ? "running" : pending!.n === 0 ? "done" : "running"]);
  return { stored, skipped, failed, backfillDone: !opts.since && pending!.n === 0 };
}
