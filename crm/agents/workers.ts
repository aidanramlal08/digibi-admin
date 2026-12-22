import type { Db } from "../db/index.js";
import { one } from "../db/index.js";
import { ownAddresses } from "../mail/ingest.js";
import { propose, type ActionCtx } from "./actions.js";
import type { Classification } from "./classify.js";

/** Categories where the people involved belong in the CRM. */
const CRM_WORTHY = new Set(["lead_enquiry", "client_conversation", "quote_or_proposal", "invoice_or_payment", "supplier_or_vendor", "partner"]);
const STAGE_FOR_SIGNAL: Record<string, string> = {
  new_enquiry: "New enquiry", qualified: "Qualified", proposal_sent: "Proposal sent",
  negotiation: "Negotiation", won: "Won", lost: "Lost",
};
const LIFECYCLE_FOR_CATEGORY: Record<string, string> = {
  lead_enquiry: "lead", client_conversation: "client", invoice_or_payment: "client",
  supplier_or_vendor: "vendor", partner: "partner",
};
const MIN_CONFIDENCE = Number(process.env.PIPELINE_MIN_CONFIDENCE ?? 0.7);

/**
 * Contact keeper + pipeline mover. Turns one classified email into CRM actions, each routed
 * through the approval policy. Runs right after classification.
 */
export async function actOnEmail(ctx: ActionCtx, messageId: string, c: Classification) {
  const { db } = ctx;
  const m = (await one<any>(db,
    `select m.*, mb.address mailbox_address, mb.hostinger_resource_id from email_messages m join mailboxes mb on mb.id = m.mailbox_id where m.id = $1`,
    [messageId]))!;
  const src = { sourceMessageId: messageId };
  const done: string[] = [];

  await propose(ctx, { agent: "classifier", tool: "label_thread", params: { thread_id: m.thread_id, labels: [c.category] },
    reason: c.summary, ...src });

  // The newest message decides who owes a reply: cold pitches and spam don't need one.
  const NO_REPLY = new Set(["spam", "newsletter_or_marketing", "notification_or_automated"]);
  await db.query(
    `update email_threads set awaiting_reply_from = $2
      where id = $1 and not exists (select 1 from email_messages x where x.thread_id = $1 and x.sent_at > $3)`,
    [m.thread_id, NO_REPLY.has(c.category) ? "nobody" : c.needs_reply_from, m.sent_at]);

  if (!CRM_WORTHY.has(c.category)) return done;

  // Two-way = you have written to this thread and they have written to it.
  const dirs = await one<{ ins: number; outs: number }>(db,
    `select count(*) filter (where direction='in')::int ins, count(*) filter (where direction='out')::int outs
       from email_messages where thread_id = $1`, [m.thread_id]);
  const twoWay = (dirs?.ins ?? 0) > 0 && (dirs?.outs ?? 0) > 0;

  const own = ownAddresses({ id: m.mailbox_id, address: m.mailbox_address, hostinger_resource_id: m.hostinger_resource_id });
  const contactIds: string[] = [];
  for (const p of c.people) {
    const email = p.email.toLowerCase();
    if (own.has(email) || !p.is_real_person) continue;
    // Only people actually on the email (guards against the model inventing addresses).
    const onEmail = await one(db, `select 1 from email_participants where message_id = $1 and email = $2`, [messageId, email]);
    if (!onEmail) continue;

    const existing = await one<any>(db,
      `select c.* from contact_emails ce join contacts c on c.id = ce.contact_id where ce.email = $1`, [email]);
    if (!existing) {
      if (!twoWay && c.category !== "lead_enquiry") continue; // cold one-way mail doesn't make a contact
      const r = await propose(ctx, { agent: "contact_keeper", tool: "create_contact", ...src,
        reason: `${p.first_name ?? email} emailed about: ${c.summary}`.slice(0, 200),
        params: { email, first_name: p.first_name, last_name: p.last_name, title: p.title, phone: p.phone,
          company_name: p.company_name, lifecycle_stage: LIFECYCLE_FOR_CATEGORY[c.category] ?? "other", source: "email" } });
      if (r.result?.id) { contactIds.push(r.result.id); done.push(`created contact ${email}`); }
    } else {
      contactIds.push(existing.id);
      // Fill only what is empty; anything else is an overwrite and the policy sends it for approval.
      const fields: Record<string, unknown> = {};
      for (const k of ["first_name", "last_name", "title", "phone"] as const) if (!existing[k] && p[k]) fields[k] = p[k];
      const stage = LIFECYCLE_FOR_CATEGORY[c.category];
      if (stage && existing.lifecycle_stage === "other") fields.lifecycle_stage = stage;
      if (Object.keys(fields).length) {
        await propose(ctx, { agent: "contact_keeper", tool: "update_contact", ...src,
          reason: `Filled from ${c.category.replace(/_/g, " ")} email`, params: { contact_id: existing.id, fields } });
      }
    }
  }

  // Pipeline mover: one deal per primary contact.
  const sig = c.deal_signal;
  const primary = contactIds[0];
  if (primary && sig.kind !== "none" && sig.confidence >= MIN_CONFIDENCE) {
    const deal = await one<any>(db,
      `select d.id, s.name stage from deals d join pipeline_stages s on s.id = d.stage_id
        where d.primary_contact_id = $1 and d.status = 'open' order by d.created_at desc limit 1`, [primary]);
    const target = STAGE_FOR_SIGNAL[sig.kind]!;
    if (!deal) {
      if (sig.kind === "new_enquiry" || sig.kind === "qualified" || sig.kind === "proposal_sent") {
        await propose(ctx, { agent: "pipeline_mover", tool: "create_deal", ...src,
          reason: sig.evidence || c.summary,
          params: { contact_id: primary, title: (m.subject || "New enquiry").slice(0, 120), stage_name: target } });
        done.push(`created deal in ${target}`);
      }
    } else if (deal.stage !== target) {
      const r = await propose(ctx, { agent: "pipeline_mover", tool: "move_deal_stage", ...src,
        reason: sig.evidence || c.summary, params: { deal_id: deal.id, stage_name: target } });
      done.push(`${r.policy === "auto" ? "moved" : "asked to move"} deal to ${target}`);
    }
  }
  return done;
}

/**
 * Follow-up watcher: threads where you sent the last email to a person and they have not replied
 * in FOLLOWUP_DAYS (default 7). Looks back FOLLOWUP_MAX_AGE_DAYS (default 30) so the historical
 * backfill doesn't flag years-old conversations.
 */
export async function flagNoReplies(ctx: ActionCtx, now = new Date()) {
  const days = Number(process.env.FOLLOWUP_DAYS ?? 7);
  const maxAge = Number(process.env.FOLLOWUP_MAX_AGE_DAYS ?? 30);
  const { rows } = await ctx.db.query<any>(
    `select t.id thread_id, t.last_at, m.subject, m.id message_id,
            (select ep.contact_id from email_participants ep
               where ep.message_id = m.id and ep.role in ('to','cc') and ep.contact_id is not null limit 1) contact_id,
            (select ep.email from email_participants ep where ep.message_id = m.id and ep.role = 'to' limit 1) to_email
       from email_threads t
       join lateral (select * from email_messages where thread_id = t.id order by sent_at desc limit 1) m on true
      where t.awaiting_reply_from = 'them' and t.last_direction = 'out'
        and t.last_at < $1::timestamptz - make_interval(days => $2)
        and t.last_at > $1::timestamptz - make_interval(days => $3)
        and not ('automated' = any(t.labels)) and not ('newsletter_or_marketing' = any(t.labels)) and not ('spam' = any(t.labels))
        and not exists (select 1 from activities a where a.thread_id = t.id and a.type = 'flag')`,
    [now.toISOString(), days, maxAge]);
  for (const r of rows) {
    const waited = Math.floor((now.getTime() - new Date(r.last_at).getTime()) / 86_400_000);
    await propose(ctx, { agent: "followup_watcher", tool: "flag_followup", sourceMessageId: r.message_id,
      reason: `No reply from ${r.to_email ?? "them"} in ${waited} days`,
      params: { thread_id: r.thread_id, contact_id: r.contact_id, title: `Follow up: ${r.subject ?? "(no subject)"}`,
        body: `You emailed ${r.to_email ?? "them"} ${waited} days ago and haven't had a reply.` } });
  }
  return rows.length;
}
