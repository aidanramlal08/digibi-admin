// CRM command line. Reads settings from .env (see crm/README.md).
//   npx tsx --env-file=.env scripts/crm.ts migrate
//   npx tsx --env-file=.env scripts/crm.ts backfill --since 30      # first slice: last 30 days
//   npx tsx --env-file=.env scripts/crm.ts backfill                 # full history, resumable
//   npx tsx --env-file=.env scripts/crm.ts classify [--limit 500]   # label stored mail, oldest first
//   npx tsx --env-file=.env scripts/crm.ts followups
//   npx tsx --env-file=.env scripts/crm.ts webhook https://<app>/api/crm/webhook
//   npx tsx --env-file=.env scripts/crm.ts status
import { createPgPool, migrate } from "../crm/db/index.js";
import { HostingerMail } from "../crm/mail/hostinger.js";
import { defaultStore } from "../crm/mail/storage.js";
import { registerMailboxes, syncMailbox } from "../crm/mail/sync.js";
import { classifyBacklog } from "../crm/pipeline.js";
import { flagNoReplies } from "../crm/agents/workers.js";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };

const db = await createPgPool();
switch (cmd) {
  case "migrate":
    console.log("applied", await migrate(db as any));
    break;
  case "backfill": {
    const mail = new HostingerMail(), store = defaultStore();
    const days = flag("since");
    const since = days ? new Date(Date.now() - Number(days) * 86_400_000).toISOString().slice(0, 10) : undefined;
    for (const mb of await registerMailboxes(db, mail)) {
      const r = await syncMailbox(db, mail, store, mb, { since, log: console.log });
      console.log(mb.address, r);
    }
    console.log("Stored. Now run: classify");
    break;
  }
  case "classify": {
    const limit = Number(flag("limit") ?? 200);
    let total = 0, n: number;
    do { n = await classifyBacklog(db, undefined, Math.min(50, limit - total)); total += n; console.log(`classified ${total}`); }
    while (n > 0 && total < limit);
    break;
  }
  case "followups":
    console.log("flagged", await flagNoReplies({ db }));
    break;
  case "webhook": {
    const url = rest[0];
    if (!url) throw new Error("usage: webhook <https url>");
    const mail = new HostingerMail();
    for (const mb of (await mail.me()).mailboxes) {
      const w = await mail.createWebhook(mb.resourceId, url);
      console.log(`${mb.address}: webhook ${w.id}. Set HOSTINGER_WEBHOOK_SECRET=${w.secret} in Vercel (shown once).`);
    }
    break;
  }
  case "status": {
    const r = await db.query(`select mb.address, mb.backfill_status, f.path, f.include, f.message_count, f.last_uid, f.backfill_done
                                from mailboxes mb join mailbox_folders f on f.mailbox_id = mb.id order by 1, 3`);
    console.table(r.rows);
    console.table((await db.query(`select count(*) total, count(classified_at) classified, count(*) filter (where auto_generated) automated from email_messages`)).rows);
    break;
  }
  default:
    console.log("commands: migrate | backfill [--since DAYS] | classify [--limit N] | followups | webhook <url> | status");
}
await (db as any).end?.();
