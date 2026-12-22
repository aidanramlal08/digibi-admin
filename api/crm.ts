// One Vercel function for every CRM route (the Hobby plan allows 12 functions per deployment).
// vercel.json rewrites /api/crm/<op> to /api/crm?op=<op>; handlers live in crm/http/.
import type { Req, Res } from "../crm/http/shared.js";
import webhook from "../crm/http/webhook.js";
import sync from "../crm/http/sync.js";
import followups from "../crm/http/followups.js";
import actions from "../crm/http/actions.js";
import contacts from "../crm/http/contacts.js";
import message from "../crm/http/message.js";

const ROUTES: Record<string, (req: Req, res: Res) => Promise<void>> = { webhook, sync, followups, actions, contacts, message };

export default async function handler(req: Req, res: Res) {
  const op = req.query?.op;
  const route = ROUTES[Array.isArray(op) ? op[0]! : op ?? ""];
  if (!route) { res.status(404).json({ ok: false, error: "Unknown CRM route." }); return; }
  await route(req, res);
}
