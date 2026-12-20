// GET /api/crm/contacts?q=       → contact list (most recently in touch first)
// GET /api/crm/contacts?id=<id>  → one contact with company, deals and a merged timeline
import { getDb, guarded, isAdmin, q, type Req, type Res } from "./_shared.js";

export default async function handler(req: Req, res: Res) {
  if (!isAdmin(req)) { res.status(401).json({ ok: false, error: "Not signed in." }); return; }
  const db = await getDb();
  const id = q(req, "id");
  if (!id) {
    const term = `%${(q(req, "q") ?? "").toLowerCase()}%`;
    await guarded(res, async () => ({
      items: (await db.query(
        `select c.id, coalesce(c.display_name, nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), ce.email) name,
                ce.email, c.lifecycle_stage, co.name company, greatest(c.last_inbound_at, c.last_outbound_at) last_contact_at,
                c.created_by
           from contacts c
           left join contact_emails ce on ce.contact_id = c.id and ce.is_primary
           left join companies co on co.id = c.company_id
          where c.archived_at is null
            and (lower(concat_ws(' ', c.first_name, c.last_name, c.display_name, ce.email, co.name)) like $1)
          order by last_contact_at desc nulls last limit 200`, [term])).rows,
    }));
    return;
  }
  await guarded(res, async () => {
    const contact = (await db.query(
      `select c.*, co.name company_name, co.domain company_domain,
              (select array_agg(email) from contact_emails where contact_id = c.id) emails
         from contacts c left join companies co on co.id = c.company_id where c.id = $1`, [id])).rows[0];
    if (!contact) throw new Error("Contact not found");
    const deals = (await db.query(
      `select d.id, d.title, d.value, d.status, s.name stage from deals d join pipeline_stages s on s.id = d.stage_id
        where d.primary_contact_id = $1 or d.id in (select deal_id from deal_contacts where contact_id = $1)
        order by d.created_at desc`, [id])).rows;
    const timeline = (await db.query(
      `select * from (
         select 'email' kind, m.id, m.sent_at at, m.direction, m.subject title, m.snippet body,
                m.classification->>'category' label, m.thread_id, null::text actor
           from email_messages m
          where m.id in (select message_id from email_participants where contact_id = $1)
         union all
         select a.type, a.id, a.created_at, null, a.title, a.body, null, a.thread_id, a.actor
           from activities a where a.contact_id = $1
       ) t order by at desc nulls last limit 300`, [id])).rows;
    return { contact, deals, timeline };
  });
}
