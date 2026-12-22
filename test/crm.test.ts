import { test, before } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { migrate, one, type Db } from "../crm/db/index.js";
import { HostingerMail } from "../crm/mail/hostinger.js";
import { MemoryStore } from "../crm/mail/storage.js";
import { registerMailboxes, syncMailbox } from "../crm/mail/sync.js";
import { normaliseSubject, newContent, parseRaw } from "../crm/mail/parse.js";
import { actOnEmail, flagNoReplies } from "../crm/agents/workers.js";
import { approve, propose, undo } from "../crm/agents/actions.js";
import type { Classification } from "../crm/agents/classify.js";

const ME = "hello@digi-bi.com";
const day = 86_400_000;
const now = Date.now();
const d = (daysAgo: number) => new Date(now - daysAgo * day).toUTCString();

function eml(o: { id: string; from: string; to: string; subject: string; date: string; body: string; inReplyTo?: string; refs?: string; extra?: string }) {
  return Buffer.from([
    `Message-ID: <${o.id}>`, `From: ${o.from}`, `To: ${o.to}`, `Subject: ${o.subject}`, `Date: ${o.date}`,
    o.inReplyTo ? `In-Reply-To: <${o.inReplyTo}>` : "", o.refs ? `References: ${o.refs}` : "", o.extra ?? "",
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", o.body,
  ].filter((l, i, a) => l !== "" || i === a.length - 2).join("\r\n"));
}

// Inbox: a lead enquiry, the lead's reply, a newsletter. Sent: our answer, plus an unanswered quote to someone else.
const INBOX = [
  { uid: 10, raw: eml({ id: "a1@acme.co.za", from: "Thandi Mokoena <thandi@acme.co.za>", to: ME, subject: "Website redesign quote?", date: d(20),
      body: "Hi, we're looking to redesign our site and add booking. Can you send pricing?\n\nThandi Mokoena\nMarketing Manager, Acme\n082 555 0101" }) },
  { uid: 11, raw: eml({ id: "a3@acme.co.za", from: "Thandi Mokoena <thandi@acme.co.za>", to: ME, subject: "RE: Website redesign quote?", date: d(15),
      inReplyTo: "a2@digi-bi.com", refs: "<a1@acme.co.za> <a2@digi-bi.com>",
      body: "Thanks, budget is approved for R45k, we want to launch in March.\n\nOn Mon, someone wrote:\n> Hi Thandi, here are options" }) },
  { uid: 12, raw: eml({ id: "n1@news.example", from: "News <noreply@news.example>", to: ME, subject: "Weekly digest", date: d(3),
      extra: "List-Unsubscribe: <mailto:unsub@news.example>", body: "Top stories" }) },
];
const SENT = [
  // Arrives in Sent after the reply above was stored: threading must still join it.
  { uid: 5, raw: eml({ id: "a2@digi-bi.com", from: `Digi-Bi <${ME}>`, to: "thandi@acme.co.za", subject: "Re: Website redesign quote?", date: d(18),
      inReplyTo: "a1@acme.co.za", refs: "<a1@acme.co.za>", body: "Hi Thandi, here are options and a proposal attached." }) },
  { uid: 6, raw: eml({ id: "q1@digi-bi.com", from: `Digi-Bi <${ME}>`, to: "sipho@buildit.co.za", subject: "Proposal for SEO retainer", date: d(9),
      body: "Hi Sipho, please find our SEO proposal. Let me know." }) },
];

function fakeApi() {
  const folders = { INBOX: { specialUse: "\\Inbox", msgs: INBOX }, "INBOX.Sent": { specialUse: "\\Sent", msgs: SENT },
    "INBOX.Trash": { specialUse: "\\Trash", msgs: [] as typeof INBOX } } as const;
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const p = decodeURIComponent(url.pathname);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (p === "/api/v1/me") return json({ data: { orderResourceId: "o1", mailboxes: [{ resourceId: "AC1", address: ME }] } });
    if (p.endsWith("/folders")) return json({ data: Object.entries(folders).map(([path, f]) => ({ path, name: path, delimiter: ".", specialUse: f.specialUse, messageCount: f.msgs.length, unreadCount: 0 })), pagination: { page: 1, perPage: 100, total: 3, totalPages: 1 } });
    const m = p.match(/\/folders\/(.+)\/messages\/(search|(\d+)\/source)$/);
    if (m) {
      const f = folders[m[1] as keyof typeof folders];
      if (m[2] === "search") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const from = Number(String(body.uid ?? "1:*").split(":")[0]);
        let data = f.msgs.filter((x) => x.uid >= from);
        if (!data.length && f.msgs.length) data = [f.msgs[f.msgs.length - 1]]; // IMAP N:* quirk
        return json({ data: data.map((x) => ({ uid: x.uid, path: m[1] })), pagination: { page: 1, perPage: 100, total: data.length, totalPages: 1 } });
      }
      const msg = f.msgs.find((x) => x.uid === Number(m[3]))!;
      return new Response(new Uint8Array(msg.raw), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return new HostingerMail("test-token", "https://api.mail.test", fetchImpl, 0);
}

let db: Db & PGlite;
const store = new MemoryStore();
const api = fakeApi();

before(async () => {
  db = new PGlite() as any;
  await migrate(db);
});

test("parse helpers", async () => {
  assert.equal(normaliseSubject("RE: Fwd:  Website  Redesign"), "website redesign");
  assert.equal(newContent("Great, thanks\n\nOn Tue, 3 Dec 2026, Bob wrote:\n> old"), "Great, thanks");
  const p = await parseRaw(INBOX[2].raw);
  assert.equal(p.autoGenerated, true);
  assert.equal((await parseRaw(INBOX[0].raw)).autoGenerated, false);
});

test("backfill stores, threads and is resumable", async () => {
  const [mb] = await registerMailboxes(db, api);
  const r1 = await syncMailbox(db, api, store, mb, {});
  assert.equal(r1.stored, 5);
  assert.equal(r1.backfillDone, true);
  const again = await syncMailbox(db, api, store, mb, {});
  assert.equal(again.stored, 0, "second run adds nothing");

  const t = await db.query<any>(`select t.*, (select count(*)::int from email_messages where thread_id = t.id) n from email_threads t order by n desc`);
  assert.equal(t.rows[0].n, 3, "lead conversation is one thread of 3 even though Sent was synced last");
  assert.equal(t.rows[0].awaiting_reply_from, "you", "Thandi wrote last");
  const trash = await one<any>(db, `select include from mailbox_folders where path = 'INBOX.Trash'`);
  assert.equal(trash.include, false);
  const sent = await one<any>(db, `select direction from email_messages where message_id_header = '<q1@digi-bi.com>'`);
  assert.equal(sent.direction, "out");
  assert.equal(store.files.size, 5, "raw source kept for every message");
});

const lead = (over: Partial<Classification> = {}): Classification => ({
  category: "lead_enquiry", summary: "Wants a redesign with booking", needs_reply_from: "you", sentiment: "positive",
  people: [{ email: "thandi@acme.co.za", is_real_person: true, first_name: "Thandi", last_name: "Mokoena", title: "Marketing Manager", phone: "082 555 0101", company_name: "Acme" }],
  deal_signal: { kind: "new_enquiry", confidence: 0.9, evidence: "Can you send pricing?" }, ...over,
});
const msgId = async (h: string) => (await one<any>(db, `select id from email_messages where message_id_header = $1`, [h])).id;

test("agents create the contact and deal from a lead enquiry, linking history", async () => {
  await actOnEmail({ db }, await msgId("<a1@acme.co.za>"), lead());
  const c = await one<any>(db, `select c.*, co.name company from contacts c join contact_emails ce on ce.contact_id = c.id left join companies co on co.id = c.company_id where ce.email = 'thandi@acme.co.za'`);
  assert.equal(c.first_name, "Thandi");
  assert.equal(c.lifecycle_stage, "lead");
  assert.equal(c.company, "Acme");
  assert.ok(c.last_inbound_at && c.last_outbound_at, "recency back-filled from stored mail");
  const linked = await one<any>(db, `select count(distinct message_id)::int n from email_participants where contact_id = $1`, [c.id]);
  assert.equal(linked.n, 3, "all three emails in the conversation are on her timeline");
  const deal = await one<any>(db, `select d.*, s.name stage from deals d join pipeline_stages s on s.id = d.stage_id where primary_contact_id = $1`, [c.id]);
  assert.equal(deal.stage, "New enquiry");
});

test("forward moves run on their own; won waits for approval; undo restores", async () => {
  await actOnEmail({ db }, await msgId("<a3@acme.co.za>"), lead({ category: "client_conversation",
    deal_signal: { kind: "qualified", confidence: 0.85, evidence: "budget is approved for R45k" } }));
  let deal = await one<any>(db, `select d.id, s.name stage from deals d join pipeline_stages s on s.id = d.stage_id`);
  assert.equal(deal.stage, "Qualified");

  const won = await propose({ db }, { agent: "pipeline_mover", tool: "move_deal_stage", params: { deal_id: deal.id, stage_name: "Won" } });
  assert.equal(won.policy, "approve");
  deal = await one<any>(db, `select s.name stage from deals d join pipeline_stages s on s.id = d.stage_id`);
  assert.equal(deal.stage, "Qualified", "not moved until approved");
  await approve({ db }, won.id);
  deal = await one<any>(db, `select d.status, s.name stage from deals d join pipeline_stages s on s.id = d.stage_id`);
  assert.deepEqual([deal.stage, deal.status], ["Won", "won"]);
  await undo({ db }, won.id);
  deal = await one<any>(db, `select d.status, s.name stage from deals d join pipeline_stages s on s.id = d.stage_id`);
  assert.deepEqual([deal.stage, deal.status], ["Qualified", "open"]);
});

test("overwriting a filled field and archiving need approval", async () => {
  const c = await one<any>(db, `select contact_id id from contact_emails where email = 'thandi@acme.co.za'`);
  const r = await propose({ db }, { agent: "contact_keeper", tool: "update_contact", params: { contact_id: c.id, fields: { title: "CMO" } } });
  assert.equal(r.policy, "approve");
  const a = await propose({ db }, { agent: "contact_keeper", tool: "archive_contact", params: { contact_id: c.id } });
  assert.equal(a.policy, "approve");
  assert.equal((await one<any>(db, `select archived_at from contacts where id = $1`, [c.id])).archived_at, null);
});

test("self-sent mail is internal, and notifications aren't merged by subject", async () => {
  const [mb] = (await db.query<any>(`select * from mailboxes`)).rows;
  const { ingestRaw } = await import("../crm/mail/ingest.js");
  const brief = await ingestRaw(db, store, mb, "INBOX", 20, eml({ id: "b1@digi-bi.com", from: ME, to: ME, subject: "Daily brief", date: d(1), body: "x" }));
  assert.equal(brief.autoGenerated, true);
  const n1 = await ingestRaw(db, store, mb, "INBOX", 21, eml({ id: "x1@fb", from: "reminders@facebookmail.com", to: ME, subject: "1 new notification", date: d(2), body: "a", extra: "List-Unsubscribe: <mailto:u@fb>" }));
  const n2 = await ingestRaw(db, store, mb, "INBOX", 22, eml({ id: "x2@fb", from: "reminders@facebookmail.com", to: ME, subject: "1 new notification", date: d(1), body: "b", extra: "List-Unsubscribe: <mailto:u@fb>" }));
  assert.notEqual(n1.threadId, n2.threadId);
});

test("a spam classification means nobody owes a reply", async () => {
  const [mb] = (await db.query<any>(`select * from mailboxes`)).rows;
  const { ingestRaw } = await import("../crm/mail/ingest.js");
  const r = await ingestRaw(db, store, mb, "INBOX", 23, eml({ id: "p1@pitch.co", from: "growth@pitch.co", to: ME, subject: "10x your leads", date: d(1), body: "Book a call" }));
  assert.equal((await one<any>(db, `select awaiting_reply_from a from email_threads where id = $1`, [r.threadId])).a, "you");
  await actOnEmail({ db }, r.id, lead({ category: "spam", needs_reply_from: "you", people: [], deal_signal: { kind: "none", confidence: 0, evidence: "" } }));
  assert.equal((await one<any>(db, `select awaiting_reply_from a from email_threads where id = $1`, [r.threadId])).a, "nobody");
});

test("cold one-way and automated mail make no contacts", async () => {
  await actOnEmail({ db }, await msgId("<n1@news.example>"), lead({ category: "newsletter_or_marketing", people: [] }));
  const n = await one<any>(db, `select count(*)::int n from contacts`);
  assert.equal(n.n, 1);
});

test("follow-up watcher flags 7+ day silences once, and a reply clears it", async () => {
  // Sipho got a proposal 9 days ago and never answered. Make him a contact first.
  await propose({ db }, { agent: "contact_keeper", tool: "create_contact", params: { email: "sipho@buildit.co.za", first_name: "Sipho" } });
  const flagged = await flagNoReplies({ db });
  assert.equal(flagged, 1, "only Sipho's thread (Thandi wrote last; newsletter is automated)");
  assert.equal(await flagNoReplies({ db }), 0, "not flagged twice");
  const f = await one<any>(db, `select * from activities where type = 'flag'`);
  assert.match(f.title, /SEO retainer/);
  assert.ok(f.contact_id);

  const [mb] = (await db.query<any>(`select * from mailboxes`)).rows;
  const { ingestRaw } = await import("../crm/mail/ingest.js");
  await ingestRaw(db, store, mb, "INBOX", 13, eml({ id: "s2@buildit.co.za", from: "sipho@buildit.co.za", to: ME, subject: "Re: Proposal for SEO retainer",
    date: d(0), inReplyTo: "q1@digi-bi.com", body: "Sorry for the delay, looks good." }));
  const open = await one<any>(db, `select count(*)::int n from activities where type = 'flag' and done_at is null`);
  assert.equal(open.n, 0);
});
