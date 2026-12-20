// GET /api/crm/message?id=<id> → one stored email (text body) with its thread.
import { getDb, guarded, isAdmin, q, type Req, type Res } from "./_shared.js";

export default async function handler(req: Req, res: Res) {
  if (!isAdmin(req)) { res.status(401).json({ ok: false, error: "Not signed in." }); return; }
  const db = await getDb();
  await guarded(res, async () => {
    const m = (await db.query(`select * from email_messages where id = $1`, [q(req, "id")])).rows[0];
    if (!m) throw new Error("Message not found");
    const thread = (await db.query(
      `select id, direction, from_address, from_name, to_addresses, subject, sent_at, snippet, classification->>'category' label
         from email_messages where thread_id = $1 order by sent_at`, [m.thread_id])).rows;
    const { body_html: _html, ...message } = m;
    return { message, thread };
  });
}
