// GET /api/crm/sync — daily cron safety net, and the console's "Sync mailbox" button.
// Each call works for up to ~45s: first it pulls new mail (every folder, Sent included, which
// has no webhook), then it labels unlabelled mail oldest first. The console calls it again
// until `done`, which is how the full history backfill runs without a terminal.
import { getDb, getMail, getStore, guarded, isAdmin, isCron, type Req, type Res } from "./shared.js";
import { backlogCount, classifyBacklog, runSync } from "../pipeline.js";
import { classifierRoute } from "../agents/classify.js";

const BUDGET_MS = 45_000;

export default async function handler(req: Req, res: Res) {
  if (!isCron(req) && !isAdmin(req)) { res.status(401).json({ ok: false }); return; }
  await guarded(res, async () => {
    const started = Date.now();
    const db = await getDb(), mail = getMail();
    // Ingest gets the first two thirds of the budget; labelling uses what is left.
    const results = await runSync(db, mail, getStore(), { deadline: started + BUDGET_MS * 0.66, classify: false });
    const backfillDone = results.every((r) => r.backfillDone);
    const classified = classifierRoute() ? await classifyBacklog(db, mail, 200, started + BUDGET_MS) : 0;
    const unlabelled = await backlogCount(db);
    const stored = results.reduce((a, r) => a + r.stored, 0);
    return { results, stored, classified, unlabelled, done: backfillDone && (unlabelled === 0 || !classifierRoute()) };
  });
}
