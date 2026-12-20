// GET /api/crm/sync — daily cron safety net (and manual "sync now" from the admin).
// Tops up every folder (Sent included, which has no webhook), then labels any backlog.
import { getDb, getMail, getStore, guarded, isAdmin, isCron, type Req, type Res } from "./_shared.js";
import { classifyBacklog, runSync } from "../../crm/pipeline.js";

export default async function handler(req: Req, res: Res) {
  if (!isCron(req) && !isAdmin(req)) { res.status(401).json({ ok: false }); return; }
  await guarded(res, async () => {
    const db = await getDb(), mail = getMail();
    const results = await runSync(db, mail, getStore(), { maxMessages: 40 });
    const classified = await classifyBacklog(db, mail, 20);
    return { results, classified };
  });
}
