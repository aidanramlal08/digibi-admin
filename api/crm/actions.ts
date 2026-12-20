// GET  /api/crm/actions?status=pending|recent  → approvals inbox / agent activity log
// POST /api/crm/actions { id, action: "approve" | "reject" | "undo" }
import { getDb, getMail, guarded, isAdmin, q, type Req, type Res } from "./_shared.js";
import { approve, reject, undo } from "../../crm/agents/actions.js";

export default async function handler(req: Req, res: Res) {
  if (!isAdmin(req)) { res.status(401).json({ ok: false, error: "Not signed in." }); return; }
  const db = await getDb();
  if (req.method === "GET") {
    const pending = q(req, "status") !== "recent";
    await guarded(res, async () => ({
      items: (await db.query(
        `select id, agent, tool, params, reason, policy, status, created_at, executed_at, result, source_message_id
           from agent_actions ${pending ? "where status = 'pending'" : ""} order by created_at desc limit 100`)).rows,
    }));
    return;
  }
  if (req.method === "POST") {
    const { id, action } = req.body || {};
    const fn = ({ approve, reject, undo } as const)[action as "approve" | "reject" | "undo"];
    if (!id || !fn) { res.status(400).json({ ok: false, error: "Need id and action." }); return; }
    await guarded(res, async () => ({ result: await fn({ db, mail: action === "approve" ? getMail() : undefined }, id) }));
    return;
  }
  res.status(405).json({ ok: false });
}
