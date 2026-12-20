import type { Db } from "../db/index.js";
import { one } from "../db/index.js";
import type { HostingerMail } from "../mail/hostinger.js";
import { override, TOOL_POLICY, type Policy } from "./policy.js";

export interface ActionCtx { db: Db; mail?: HostingerMail }
export interface Proposal {
  agent: string;
  tool: keyof typeof TOOL_POLICY;
  params: Record<string, any>;
  reason?: string;
  sourceMessageId?: string;
}
type Exec = { before: unknown; after: unknown; result?: unknown };

const CONTACT_FIELDS = ["first_name", "last_name", "display_name", "title", "phone", "company_id", "lifecycle_stage", "owner"] as const;
const EMPTY_STAGE = "other"; // the default stage counts as "not set" for the owner-edit rule

async function resolvePolicy(db: Db, p: Proposal): Promise<Policy> {
  const forced = override(p.tool);
  if (forced) return forced;
  const base = TOOL_POLICY[p.tool];
  if (base !== "depends") return base ?? "approve";

  if (p.tool === "update_contact") {
    const c = await one<any>(db, `select * from contacts where id = $1`, [p.params.contact_id]);
    if (!c) return "approve";
    for (const [k, v] of Object.entries(p.params.fields ?? {})) {
      if (!(CONTACT_FIELDS as readonly string[]).includes(k)) return "approve";
      if (c.user_locked_fields?.includes(k)) return "approve";
      const cur = c[k];
      const isEmpty = cur == null || cur === "" || (k === "lifecycle_stage" && cur === EMPTY_STAGE);
      if (!isEmpty && cur !== v) return "approve";
    }
    return "auto";
  }
  if (p.tool === "move_deal_stage") {
    const r = await one<any>(db,
      `select cur.position cur_pos, nxt.position nxt_pos, nxt.is_won, nxt.is_lost
         from deals d join pipeline_stages cur on cur.id = d.stage_id
         join pipeline_stages nxt on nxt.pipeline_id = d.pipeline_id and nxt.name = $2
        where d.id = $1`, [p.params.deal_id, p.params.stage_name]);
    if (!r) return "approve";
    return r.nxt_pos > r.cur_pos && !r.is_won && !r.is_lost ? "auto" : "approve";
  }
  return "approve";
}

// ───────────── executors ─────────────
const executors: Record<string, (ctx: ActionCtx, p: Record<string, any>, actor: string) => Promise<Exec>> = {
  async label_thread({ db }, p) {
    const before = await one<any>(db, `select labels from email_threads where id = $1`, [p.thread_id]);
    const after = await one<any>(db,
      `update email_threads set labels = (select array(select distinct unnest(labels || $2::text[]))) where id = $1 returning labels`,
      [p.thread_id, p.labels]);
    return { before, after };
  },

  async create_company({ db }, p, actor) {
    const domain = p.domain?.toLowerCase() ?? null;
    if (domain) {
      const ex = await one<any>(db, `select * from companies where domain = $1 and archived_at is null`, [domain]);
      if (ex) return { before: null, after: ex, result: { id: ex.id, existed: true } };
    }
    const c = await one<any>(db, `insert into companies (name, domain, created_by) values ($1,$2,$3) returning *`,
      [p.name ?? domain, domain, actor]);
    return { before: null, after: c, result: { id: c.id } };
  },

  async create_contact(ctx, p, actor) {
    const { db } = ctx;
    const email = String(p.email).toLowerCase();
    const ex = await one<any>(db, `select contact_id from contact_emails where email = $1`, [email]);
    if (ex) return { before: null, after: null, result: { id: ex.contact_id, existed: true } };
    let companyId: string | null = p.company_id ?? null;
    const domain = email.split("@")[1];
    if (!companyId && p.company_name && domain && !FREEMAIL.has(domain)) {
      companyId = ((await executors.create_company!(ctx, { name: p.company_name, domain }, actor)).result as any).id;
    }
    const c = await one<any>(db,
      `insert into contacts (company_id, first_name, last_name, display_name, title, phone, lifecycle_stage, source, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [companyId, p.first_name ?? null, p.last_name ?? null, p.display_name ?? null, p.title ?? null, p.phone ?? null,
       p.lifecycle_stage ?? "other", p.source ?? "email", actor]);
    await db.query(`insert into contact_emails (email, contact_id, is_primary) values ($1,$2,true)`, [email, c.id]);
    // Back-link every stored email from/to this address, and set recency from them.
    await db.query(`update email_participants set contact_id = $2 where email = $1`, [email, c.id]);
    await db.query(
      `update contacts set
         last_inbound_at  = (select max(m.sent_at) from email_messages m join email_participants ep on ep.message_id = m.id
                              where ep.email = $1 and ep.role = 'from' and m.direction = 'in' and not m.auto_generated),
         last_outbound_at = (select max(m.sent_at) from email_messages m join email_participants ep on ep.message_id = m.id
                              where ep.email = $1 and ep.role in ('to','cc','bcc') and m.direction = 'out')
       where id = $2`, [email, c.id]);
    return { before: null, after: c, result: { id: c.id } };
  },

  async update_contact({ db }, p) {
    const fields = Object.entries(p.fields ?? {}).filter(([k]) => (CONTACT_FIELDS as readonly string[]).includes(k));
    if (!fields.length) return { before: null, after: null };
    const before = await one<any>(db, `select ${fields.map(([k]) => k).join(",")} from contacts where id = $1`, [p.contact_id]);
    const sets = fields.map(([k], i) => `${k} = $${i + 2}`).join(", ");
    const after = await one<any>(db, `update contacts set ${sets}, updated_at = now() where id = $1 returning *`,
      [p.contact_id, ...fields.map(([, v]) => v)]);
    return { before, after };
  },

  async archive_contact({ db }, p) {
    const after = await one<any>(db, `update contacts set archived_at = now() where id = $1 returning *`, [p.contact_id]);
    return { before: { archived_at: null }, after };
  },

  async merge_contacts({ db }, p) {
    // keep_id absorbs merge_id: addresses, emails, deals, activities. Not undoable in one click.
    const { keep_id, merge_id } = p;
    await db.query(`update contact_emails set contact_id = $1, is_primary = false where contact_id = $2`, [keep_id, merge_id]);
    await db.query(`update email_participants set contact_id = $1 where contact_id = $2`, [keep_id, merge_id]);
    await db.query(`update activities set contact_id = $1 where contact_id = $2`, [keep_id, merge_id]);
    await db.query(`update deals set primary_contact_id = $1 where primary_contact_id = $2`, [keep_id, merge_id]);
    await db.query(`insert into deal_contacts (deal_id, contact_id, role) select deal_id, $1, role from deal_contacts where contact_id = $2 on conflict do nothing`, [keep_id, merge_id]);
    const after = await one<any>(db, `update contacts set archived_at = now() where id = $1 returning *`, [merge_id]);
    return { before: { merged_into: keep_id }, after };
  },

  async create_deal({ db }, p, actor) {
    const stage = await one<any>(db,
      `select s.id, s.pipeline_id from pipeline_stages s join pipelines pl on pl.id = s.pipeline_id
        where pl.name = $1 and s.name = $2`, [p.pipeline ?? "Sales", p.stage_name ?? "New enquiry"]);
    if (!stage) throw new Error(`unknown stage ${p.pipeline}/${p.stage_name}`);
    const contact = await one<any>(db, `select company_id from contacts where id = $1`, [p.contact_id]);
    const d = await one<any>(db,
      `insert into deals (pipeline_id, stage_id, company_id, primary_contact_id, title, value, created_by)
       values ($1,$2,$3,$4,$5,$6,$7) returning *`,
      [stage.pipeline_id, stage.id, contact?.company_id ?? null, p.contact_id, p.title, p.value ?? null, actor]);
    await db.query(`insert into deal_contacts (deal_id, contact_id, role) values ($1,$2,'primary') on conflict do nothing`, [d.id, p.contact_id]);
    await db.query(`insert into activities (type, contact_id, deal_id, title, actor) values ('stage_change',$1,$2,$3,$4)`,
      [p.contact_id, d.id, `Deal created in ${p.stage_name ?? "New enquiry"}`, actor]);
    return { before: null, after: d, result: { id: d.id } };
  },

  async move_deal_stage({ db }, p, actor) {
    const before = await one<any>(db, `select stage_id, status, stage_entered_at from deals where id = $1`, [p.deal_id]);
    const st = await one<any>(db,
      `select s.* from pipeline_stages s join deals d on d.pipeline_id = s.pipeline_id where d.id = $1 and s.name = $2`,
      [p.deal_id, p.stage_name]);
    if (!st) throw new Error(`unknown stage ${p.stage_name}`);
    const after = await one<any>(db,
      `update deals set stage_id = $2, stage_entered_at = now(), updated_at = now(),
              status = case when $3 then 'won' when $4 then 'lost' else 'open' end
        where id = $1 returning *`, [p.deal_id, st.id, st.is_won, st.is_lost]);
    await db.query(`insert into activities (type, contact_id, deal_id, title, actor) values ('stage_change',$1,$2,$3,$4)`,
      [after.primary_contact_id, p.deal_id, `Moved to ${p.stage_name}`, actor]);
    return { before, after };
  },

  async add_note({ db }, p, actor) {
    const a = await one<any>(db,
      `insert into activities (type, contact_id, deal_id, thread_id, email_message_id, body, actor)
       values ('note',$1,$2,$3,$4,$5,$6) returning *`,
      [p.contact_id ?? null, p.deal_id ?? null, p.thread_id ?? null, p.email_message_id ?? null, p.body, actor]);
    return { before: null, after: a, result: { id: a.id } };
  },

  async create_task({ db }, p, actor) {
    const a = await one<any>(db,
      `insert into activities (type, contact_id, deal_id, thread_id, title, body, due_at, actor)
       values ('task',$1,$2,$3,$4,$5,$6,$7) returning *`,
      [p.contact_id ?? null, p.deal_id ?? null, p.thread_id ?? null, p.title, p.body ?? null, p.due_at ?? null, actor]);
    return { before: null, after: a, result: { id: a.id } };
  },

  async flag_followup({ db }, p, actor) {
    const a = await one<any>(db,
      `insert into activities (type, contact_id, thread_id, title, body, due_at, actor)
       values ('flag',$1,$2,$3,$4,now(),$5) on conflict do nothing returning *`,
      [p.contact_id ?? null, p.thread_id, p.title, p.body ?? null, actor]);
    return { before: null, after: a ?? null, result: { id: a?.id, existed: !a } };
  },

  async send_email({ db, mail }, p) {
    if (!mail) throw new Error("mail client not configured");
    const mb = await one<any>(db, `select hostinger_resource_id from mailboxes where id = $1`, [p.mailbox_id]);
    let inReplyTo: { folder: string; uid: number } | undefined;
    if (p.reply_to_message_id) {
      const m = await one<any>(db, `select folder, uid from email_messages where id = $1`, [p.reply_to_message_id]);
      if (m) inReplyTo = { folder: m.folder, uid: Number(m.uid) };
    }
    const res = await mail.send(mb.hostinger_resource_id, { to: p.to, cc: p.cc, subject: p.subject, text: p.text, inReplyTo });
    return { before: null, after: null, result: res };
  },
};

const undoers: Record<string, (db: Db, params: any, before: any, after: any) => Promise<void>> = {
  async label_thread(db, p, before) { await db.query(`update email_threads set labels = $2 where id = $1`, [p.thread_id, before?.labels ?? []]); },
  async create_company(db, _p, _b, after) { if (after?.id) await db.query(`update companies set archived_at = now() where id = $1`, [after.id]); },
  async create_contact(db, _p, _b, after) {
    if (!after?.id) return;
    await db.query(`update email_participants set contact_id = null where contact_id = $1`, [after.id]);
    await db.query(`delete from contacts where id = $1`, [after.id]);
  },
  async update_contact(db, p, before) {
    if (!before) return;
    const ks = Object.keys(before);
    await db.query(`update contacts set ${ks.map((k, i) => `${k} = $${i + 2}`).join(", ")} where id = $1`, [p.contact_id, ...ks.map((k) => before[k])]);
  },
  async archive_contact(db, p) { await db.query(`update contacts set archived_at = null where id = $1`, [p.contact_id]); },
  async create_deal(db, _p, _b, after) { if (after?.id) await db.query(`delete from deals where id = $1`, [after.id]); },
  async move_deal_stage(db, p, before) {
    await db.query(`update deals set stage_id = $2, status = $3, stage_entered_at = $4 where id = $1`,
      [p.deal_id, before.stage_id, before.status, before.stage_entered_at]);
  },
  async add_note(db, _p, _b, after) { if (after?.id) await db.query(`delete from activities where id = $1`, [after.id]); },
  async create_task(db, _p, _b, after) { if (after?.id) await db.query(`delete from activities where id = $1`, [after.id]); },
  async flag_followup(db, _p, _b, after) { if (after?.id) await db.query(`delete from activities where id = $1`, [after.id]); },
};

async function run(ctx: ActionCtx, actionId: string) {
  const a = (await one<any>(ctx.db, `select * from agent_actions where id = $1`, [actionId]))!;
  try {
    const ex = await executors[a.tool]!(ctx, a.params, `agent:${a.agent}`);
    await ctx.db.query(
      `update agent_actions set status = 'done', executed_at = now(), before_state = $2, after_state = $3, result = $4 where id = $1`,
      [actionId, ex.before ?? null, ex.after ?? null, ex.result ?? null]);
    return ex.result;
  } catch (e) {
    await ctx.db.query(`update agent_actions set status = 'failed', executed_at = now(), result = $2 where id = $1`,
      [actionId, { error: String(e) }]);
    throw e;
  }
}

/** Records an agent's intended action and, if policy allows, runs it now. */
export async function propose(ctx: ActionCtx, p: Proposal): Promise<{ id: string; policy: Policy; result?: any }> {
  if (!executors[p.tool]) throw new Error(`unknown tool ${p.tool}`);
  const policy = await resolvePolicy(ctx.db, p);
  const row = (await one<{ id: string }>(ctx.db,
    `insert into agent_actions (agent, tool, params, reason, policy, status, source_message_id)
     values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [p.agent, p.tool, p.params, p.reason ?? null, policy, policy === "auto" ? "approved" : "pending", p.sourceMessageId ?? null]))!;
  if (policy === "auto") return { id: row.id, policy, result: await run(ctx, row.id) };
  return { id: row.id, policy };
}

export async function approve(ctx: ActionCtx, actionId: string) {
  const r = await ctx.db.query(`update agent_actions set status = 'approved', decided_at = now() where id = $1 and status = 'pending' returning id`, [actionId]);
  if (!r.rows.length) throw new Error("action is not pending");
  return run(ctx, actionId);
}

export async function reject(ctx: ActionCtx, actionId: string) {
  await ctx.db.query(`update agent_actions set status = 'rejected', decided_at = now() where id = $1 and status = 'pending'`, [actionId]);
}

export async function undo(ctx: ActionCtx, actionId: string) {
  const a = await one<any>(ctx.db, `select * from agent_actions where id = $1 and status = 'done'`, [actionId]);
  if (!a) throw new Error("only completed actions can be undone");
  const u = undoers[a.tool];
  if (!u) throw new Error(`${a.tool} cannot be undone automatically`);
  await u(ctx.db, a.params, a.before_state, a.after_state);
  await ctx.db.query(`update agent_actions set status = 'undone' where id = $1`, [actionId]);
}

export const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
  "aol.com", "proton.me", "protonmail.com", "gmx.com", "mweb.co.za", "telkomsa.net", "vodamail.co.za", "webmail.co.za",
]);
