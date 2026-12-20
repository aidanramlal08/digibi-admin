// GET /api/crm/followups — daily cron: flag threads with no reply in 7 days.
import { getDb, guarded, isAdmin, isCron, type Req, type Res } from "./_shared.js";
import { flagNoReplies } from "../../crm/agents/workers.js";

export default async function handler(req: Req, res: Res) {
  if (!isCron(req) && !isAdmin(req)) { res.status(401).json({ ok: false }); return; }
  await guarded(res, async () => ({ flagged: await flagNoReplies({ db: await getDb() }) }));
}
