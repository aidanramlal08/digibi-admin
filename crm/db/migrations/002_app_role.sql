-- The app's own database login. Create the role once by hand, with a generated password:
--   create role crm_app login password '<generated>';
-- DATABASE_URL then uses the Supabase pooler as user crm_app.<project-ref>.
do $$
declare t text;
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_app') then
    raise notice 'crm_app role missing: create it first (see comment above)';
    return;
  end if;
  grant usage on schema public to crm_app;
  foreach t in array array['companies','contacts','contact_emails','pipelines','pipeline_stages','deals','deal_contacts',
    'tags','contact_tags','mailboxes','mailbox_folders','email_threads','email_messages','email_participants',
    'email_attachments','activities','agent_actions','crm_events']
  loop
    execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    execute format('drop policy if exists crm_app_all on public.%I', t);
    execute format('create policy crm_app_all on public.%I for all to crm_app using (true) with check (true)', t);
  end loop;
end $$;
