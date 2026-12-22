-- TGB admin CRM: contact graph, pipeline, email store, agent audit.
-- Postgres 15+ (Supabase). Run in order; every statement is idempotent.

-- ───────────── CRM ─────────────
create table if not exists companies (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  domain       text,                       -- lower-cased, used for auto-matching
  website      text,
  notes        text,
  created_by   text not null default 'user', -- 'user' or 'agent:<name>'
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  archived_at  timestamptz
);
create unique index if not exists companies_domain_uq on companies (domain) where domain is not null and archived_at is null;

create table if not exists contacts (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid references companies(id) on delete set null,
  first_name        text,
  last_name         text,
  display_name      text,
  title             text,
  phone             text,
  lifecycle_stage   text not null default 'other'
                    check (lifecycle_stage in ('subscriber','lead','qualified','client','past_client','partner','vendor','other')),
  owner             text,
  source            text,                    -- 'email', 'manual', 'import', ...
  last_inbound_at   timestamptz,             -- last email FROM them
  last_outbound_at  timestamptz,             -- last email TO them
  user_locked_fields text[] not null default '{}', -- fields the owner edited; agents need approval to overwrite
  created_by        text not null default 'user',
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  archived_at       timestamptz
);
create index if not exists contacts_company_idx on contacts (company_id);
create index if not exists contacts_stage_idx on contacts (lifecycle_stage) where archived_at is null;

create table if not exists contact_emails (
  email       text primary key,              -- always lower-cased
  contact_id  uuid not null references contacts(id) on delete cascade,
  is_primary  boolean not null default false
);
create index if not exists contact_emails_contact_idx on contact_emails (contact_id);

create table if not exists pipelines (
  id    uuid primary key default gen_random_uuid(),
  name  text not null unique
);

create table if not exists pipeline_stages (
  id           uuid primary key default gen_random_uuid(),
  pipeline_id  uuid not null references pipelines(id) on delete cascade,
  name         text not null,
  position     int  not null,
  is_won       boolean not null default false,
  is_lost      boolean not null default false,
  unique (pipeline_id, position)
);

create table if not exists deals (
  id                  uuid primary key default gen_random_uuid(),
  pipeline_id         uuid not null references pipelines(id),
  stage_id            uuid not null references pipeline_stages(id),
  company_id          uuid references companies(id) on delete set null,
  primary_contact_id  uuid references contacts(id) on delete set null,
  title               text not null,
  value               numeric(14,2),
  currency            text default 'ZAR',
  expected_close      date,
  status              text not null default 'open' check (status in ('open','won','lost')),
  stage_entered_at    timestamptz not null default now(),
  created_by          text not null default 'user',
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists deals_open_idx on deals (pipeline_id, stage_id) where status = 'open';

create table if not exists deal_contacts (
  deal_id     uuid not null references deals(id) on delete cascade,
  contact_id  uuid not null references contacts(id) on delete cascade,
  role        text,
  primary key (deal_id, contact_id)
);

create table if not exists tags (
  id    uuid primary key default gen_random_uuid(),
  name  text not null unique
);
create table if not exists contact_tags (
  contact_id  uuid not null references contacts(id) on delete cascade,
  tag_id      uuid not null references tags(id) on delete cascade,
  primary key (contact_id, tag_id)
);

-- ───────────── Email ─────────────
create table if not exists mailboxes (
  id                     uuid primary key default gen_random_uuid(),
  address                text not null unique,   -- lower-cased
  hostinger_resource_id  text not null unique,
  backfill_status        text not null default 'pending' check (backfill_status in ('pending','running','done','failed')),
  last_synced_at         timestamptz,
  created_at             timestamptz not null default now()
);

-- Resumable sync cursor per mailbox+folder.
create table if not exists mailbox_folders (
  mailbox_id    uuid not null references mailboxes(id) on delete cascade,
  path          text not null,
  special_use   text,                  -- \Sent, \Inbox, \Junk, \Trash ...
  include       boolean not null default true,
  last_uid      bigint not null default 0, -- highest UID ingested
  message_count int,
  backfill_done boolean not null default false,
  updated_at    timestamptz not null default now(),
  primary key (mailbox_id, path)
);

create table if not exists email_threads (
  id                   uuid primary key default gen_random_uuid(),
  subject_normalised   text,
  first_at             timestamptz,
  last_at              timestamptz,
  last_direction       text check (last_direction in ('in','out')),
  awaiting_reply_from  text not null default 'nobody' check (awaiting_reply_from in ('you','them','nobody')),
  message_count        int not null default 0,
  labels               text[] not null default '{}',
  created_at           timestamptz not null default now()
);
create index if not exists email_threads_last_idx on email_threads (last_at desc);

create table if not exists email_messages (
  id                 uuid primary key default gen_random_uuid(),
  mailbox_id         uuid not null references mailboxes(id) on delete cascade,
  thread_id          uuid references email_threads(id) on delete set null,
  folder             text not null,
  uid                bigint not null,
  message_id_header  text not null,      -- RFC 5322 Message-ID (synthesised if missing)
  in_reply_to        text,
  "references"       text[] not null default '{}',
  from_address       text,
  from_name          text,
  to_addresses       text[] not null default '{}',
  cc_addresses       text[] not null default '{}',
  subject            text,
  sent_at            timestamptz,
  direction          text not null check (direction in ('in','out')),
  snippet            text,
  body_text          text,
  body_html          text,
  raw_storage_key    text,               -- where the .eml lives in object storage
  raw_size           int,
  has_attachments    boolean not null default false,
  auto_generated     boolean not null default false, -- newsletters, notifications, bounces
  classification     jsonb,
  classified_at      timestamptz,
  created_at         timestamptz not null default now(),
  unique (mailbox_id, message_id_header),
  unique (mailbox_id, folder, uid)
);
create index if not exists email_messages_thread_idx on email_messages (thread_id, sent_at);
create index if not exists email_messages_unclassified_idx on email_messages (created_at) where classified_at is null;
create index if not exists email_messages_msgid_idx on email_messages (message_id_header);

create table if not exists email_participants (
  message_id  uuid not null references email_messages(id) on delete cascade,
  email       text not null,
  name        text,
  role        text not null check (role in ('from','to','cc','bcc')),
  contact_id  uuid references contacts(id) on delete set null,
  primary key (message_id, email, role)
);
create index if not exists email_participants_contact_idx on email_participants (contact_id);
create index if not exists email_participants_email_idx on email_participants (email);

create table if not exists email_attachments (
  id           uuid primary key default gen_random_uuid(),
  message_id   uuid not null references email_messages(id) on delete cascade,
  filename     text,
  mime_type    text,
  size         int,
  storage_key  text
);

-- ───────────── Timeline ─────────────
create table if not exists activities (
  id                uuid primary key default gen_random_uuid(),
  type              text not null check (type in ('email','call','meeting','note','task','stage_change','flag','system')),
  contact_id        uuid references contacts(id) on delete cascade,
  company_id        uuid references companies(id) on delete cascade,
  deal_id           uuid references deals(id) on delete cascade,
  email_message_id  uuid references email_messages(id) on delete cascade,
  thread_id         uuid references email_threads(id) on delete cascade,
  title             text,
  body              text,
  due_at            timestamptz,
  done_at           timestamptz,
  actor             text not null default 'user', -- 'user' or 'agent:<name>'
  created_at        timestamptz not null default now()
);
create index if not exists activities_contact_idx on activities (contact_id, created_at desc);
create index if not exists activities_deal_idx on activities (deal_id, created_at desc);
create index if not exists activities_open_tasks_idx on activities (due_at) where type in ('task','flag') and done_at is null;
-- one open follow-up flag per thread
create unique index if not exists activities_open_flag_uq on activities (thread_id) where type = 'flag' and done_at is null;

-- ───────────── Agents (pattern from digibi-admin) ─────────────
create table if not exists agent_actions (
  id            uuid primary key default gen_random_uuid(),
  agent         text not null,             -- 'classifier', 'contact_keeper', 'pipeline_mover', 'followup_watcher'
  tool          text not null,             -- 'create_contact', 'move_deal_stage', ...
  params        jsonb not null,
  reason        text,                      -- one line, shown in the approvals inbox
  policy        text not null check (policy in ('auto','approve')),
  status        text not null default 'pending'
                check (status in ('pending','approved','rejected','done','failed','undone')),
  before_state  jsonb,                     -- for one-click undo
  after_state   jsonb,
  result        jsonb,
  source_message_id uuid references email_messages(id) on delete set null,
  created_at    timestamptz not null default now(),
  decided_at    timestamptz,
  executed_at   timestamptz
);
create index if not exists agent_actions_pending_idx on agent_actions (created_at desc) where status = 'pending';

create table if not exists crm_events (
  id      uuid primary key default gen_random_uuid(),
  agent   text not null,
  ts      timestamptz not null default now(),
  level   text not null default 'info' check (level in ('info','warn','error')),
  msg     text not null,
  detail  jsonb
);
create index if not exists crm_events_recent_idx on crm_events (ts desc);

-- ───────────── Seed: default sales pipeline ─────────────
insert into pipelines (name) values ('Sales') on conflict (name) do nothing;
insert into pipeline_stages (pipeline_id, name, position, is_won, is_lost)
select p.id, s.name, s.position, s.is_won, s.is_lost
from pipelines p,
  (values ('New enquiry',1,false,false), ('Qualified',2,false,false), ('Proposal sent',3,false,false),
          ('Negotiation',4,false,false), ('Won',5,true,false), ('Lost',6,false,true))
  as s(name, position, is_won, is_lost)
where p.name = 'Sales'
on conflict (pipeline_id, position) do nothing;

-- ───────────── Lock down the Supabase REST API ─────────────
-- These tables live in `public`, which Supabase exposes over its REST API. RLS blocks the
-- anon/authenticated keys entirely; 002 lets only the app's own `crm_app` login through.
do $$
declare t text;
begin
  foreach t in array array['companies','contacts','contact_emails','pipelines','pipeline_stages','deals','deal_contacts',
    'tags','contact_tags','mailboxes','mailbox_folders','email_threads','email_messages','email_participants',
    'email_attachments','activities','agent_actions','crm_events']
  loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;
