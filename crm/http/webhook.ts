// POST /api/crm/webhook — Hostinger Mail API "message.received" delivery.
// Authenticated with the webhook secret Hostinger sends as `Authorization: Bearer <secret>`.
// The payload is only a trigger: we pull from the per-folder UID cursors, so a missed or
// duplicated delivery is harmless. New mail is stored, classified and acted on in this call.
import { timingSafeEqual } from "node:crypto";
import { getDb, getMail, getStore, guarded, type Req, type Res } from "./shared.js";
import { runSync } from "../pipeline.js";

function authorised(req: Req) {
  const secret = process.env.HOSTINGER_WEBHOOK_SECRET || "";
  const got = Buffer.from(req.headers.authorization || "");
  const want = Buffer.from(`Bearer ${secret}`);
  return !!secret && got.length === want.length && timingSafeEqual(got, want);
}

export default async function handler(req: Req, res: Res) {
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  if (!authorised(req)) { res.status(401).json({ ok: false }); return; }
  await guarded(res, async () => ({ results: await runSync(await getDb(), getMail(), getStore(), { maxMessages: 12, deadline: Date.now() + 40_000 }) }));
}
