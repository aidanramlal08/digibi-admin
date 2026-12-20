# CRM and email ingestion

Every email in the Hostinger mailbox (hello@digi-bi.com) is stored, threaded, linked to contacts,
labelled by Claude, and acted on by a few agents. Lives alongside the existing console in this repo.

```
crm/
  db/migrations/001_init.sql   contact graph, pipeline, email store, agent audit (Postgres / Supabase)
  mail/hostinger.ts            Hostinger Mail API client (token auth, 429 backoff)
  mail/sync.ts                 resumable per-folder UID cursor: full backfill and live top-up
  mail/ingest.ts               parse raw RFC 822, dedupe on Message-ID, thread, link contacts
  agents/classify.ts           Claude labels each email (structured output)
  agents/workers.ts            contact keeper, pipeline mover, 7-day follow-up watcher
  agents/actions.ts            every agent action: policy (auto / approve), audit, undo
  agents/policy.ts             which actions run unattended
api/crm.ts + crm/http/          webhook, daily sync, follow-ups, approvals, contacts, message (one function)
scripts/crm.ts                 CLI: migrate, backfill, classify, followups, webhook, status
```

## What runs unattended

Agents label email, create contacts and companies from real conversations, fill empty contact
fields, add notes, tasks and "no reply in 7 days" flags, create deals and move them forward.
These are logged in `agent_actions` and can be undone from **CRM → Agent Approvals**.

They wait for approval to: send email, archive or merge contacts, mark a deal won or lost, move a
deal backwards, or overwrite a field that already has a value. Override per tool with
`AGENT_POLICY_OVERRIDES="archive_contact=auto"`.

## Settings (.env locally, Vercel env vars in production)

| Variable | What |
|---|---|
| `DATABASE_URL` | Postgres connection string (Supabase: the pooler URL, port 6543) |
| `HOSTINGER_MAIL_TOKEN` | Hostinger Mail API token scoped to hello@digi-bi.com |
| `HOSTINGER_WEBHOOK_SECRET` | Printed once by `npm run crm webhook <url>` |
| `ANTHROPIC_API_KEY` | Optional. Without it, on Vercel the classifier goes through Vercel AI Gateway using the function's OIDC token (or `AI_GATEWAY_API_KEY`) |
| `CLASSIFIER_MODEL` | Optional. Default `claude-opus-5-5`; `claude-haiku-5-5` is far cheaper for a big backfill |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | Raw .eml + attachment storage (private bucket `mail`, created on first use). Without them, files go to `.data/blobs` |
| `OWN_ADDRESSES` | Optional. Other addresses that are "you", comma-separated |
| `INCLUDE_FOLDERS` | Optional. Only these folders (default: all except Junk, Trash, Drafts) |
| `FOLLOWUP_DAYS` / `FOLLOWUP_MAX_AGE_DAYS` | Default 7 / 30 |
| `CRON_SECRET`, `ADMIN_JWT_SECRET` | Already used by the console |

## First run

From the console: run `crm/db/migrations/001_init.sql` once in the Supabase SQL editor, then open
**CRM → Contacts** and press **Sync mailbox**. It works in ~45-second rounds until the whole
history is stored and labelled.

Or from a terminal:

```bash
npm install
npm run crm migrate
npm run crm backfill -- --since 30     # last 30 days only, to prove it end to end
npm run crm classify
npm run crm status
```

Then the full history (safe to stop and rerun; it resumes from each folder's cursor):

```bash
npm run crm backfill
npm run crm classify -- --limit 100000
npm run crm webhook https://digibi-admin.vercel.app/api/crm/webhook
```

## Tests

`npm test` runs the pipeline against an in-process Postgres (PGlite) and a fake Mail API:
threading across Inbox and Sent, resumable backfill, contact and deal creation, approval rules,
undo, and the 7-day watcher.
