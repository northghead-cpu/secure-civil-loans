create table if not exists public.incidents (
  id uuid primary key default gen_random_uuid(),
  operation text not null check (char_length(operation) between 1 and 80),
  severity text not null check (severity in ('critical','high','medium','low')),
  status text not null default 'detected' check (status in ('detected','acknowledged','investigating','resolved')),
  summary text not null check (char_length(summary) between 1 and 240),
  correlation_id text check (correlation_id is null or char_length(correlation_id) <= 128),
  source text not null default 'application',
  external_url text check (external_url is null or (char_length(external_url) <= 500 and external_url like 'https://%')),
  audit_log_id uuid references public.audit_logs(id) on delete set null,
  occurred_at timestamptz not null default now(),
  acknowledged_at timestamptz, acknowledged_by uuid,
  investigating_at timestamptz, investigating_by uuid,
  resolved_at timestamptz, resolved_by uuid,
  resolution_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists incidents_status_severity_idx on public.incidents (status, severity, occurred_at desc);
create index if not exists incidents_source_idx on public.incidents (source, occurred_at desc);
alter table public.incidents enable row level security;
drop policy if exists incidents_admin_select on public.incidents;
create policy incidents_admin_select on public.incidents for select to authenticated
  using (public.has_role(auth.uid(),'admin') or public.has_role(auth.uid(),'super_admin'));
drop policy if exists incidents_admin_update on public.incidents;
create policy incidents_admin_update on public.incidents for update to authenticated
  using (public.has_role(auth.uid(),'admin') or public.has_role(auth.uid(),'super_admin'))
  with check (public.has_role(auth.uid(),'admin') or public.has_role(auth.uid(),'super_admin'));
revoke all on public.incidents from anon;
revoke insert, delete on public.incidents from authenticated;
grant select, update on public.incidents to authenticated;
grant all on public.incidents to service_role;

create table if not exists public.incident_ingestion_events (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('sentry','aikido','github')),
  external_event_id text not null,
  event_type text not null,
  incident_id uuid references public.incidents(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (source, external_event_id)
);
create index if not exists incident_ingestion_events_incident_idx on public.incident_ingestion_events (incident_id);
alter table public.incident_ingestion_events enable row level security;
revoke all on public.incident_ingestion_events from anon, authenticated;
grant all on public.incident_ingestion_events to service_role;

create table if not exists public.incident_source_syncs (
  source text primary key check (source in ('sentry','aikido','github')),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error_code text,
  last_imported int not null default 0
);
alter table public.incident_source_syncs enable row level security;
create policy incident_source_syncs_admin_select on public.incident_source_syncs for select to authenticated
  using (public.has_role(auth.uid(),'admin') or public.has_role(auth.uid(),'super_admin'));
revoke all on public.incident_source_syncs from anon;
grant select on public.incident_source_syncs to authenticated;
grant all on public.incident_source_syncs to service_role;

create or replace function public.record_external_incident(
  p_source text, p_external_event_id text, p_event_type text, p_operation text,
  p_severity text, p_summary text, p_correlation_id text default null,
  p_external_url text default null, p_occurred_at timestamptz default null)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if p_source not in ('sentry','aikido','github') then raise exception 'invalid source'; end if;
  if p_external_event_id is null or char_length(trim(p_external_event_id)) not between 1 and 256 then raise exception 'invalid external id'; end if;
  select incident_id into v_id from public.incident_ingestion_events where source = p_source and external_event_id = trim(p_external_event_id);
  if v_id is not null then return v_id; end if;
  insert into public.incidents (operation, severity, summary, correlation_id, source, external_url, occurred_at)
  values (left(coalesce(nullif(trim(p_operation),''), p_source||'_alert'),80),
          case when p_severity in ('critical','high','medium','low') then p_severity else 'low' end,
          left(coalesce(nullif(regexp_replace(trim(p_summary),'\s+',' ','g'),''),'External alert'),240),
          left(p_correlation_id,128), p_source,
          case when p_external_url like 'https://%' then left(p_external_url,500) end,
          coalesce(p_occurred_at, now()))
  returning id into v_id;
  insert into public.incident_ingestion_events (source, external_event_id, event_type, incident_id)
  values (p_source, trim(p_external_event_id), left(coalesce(p_event_type,'pull'),120), v_id);
  return v_id;
exception when unique_violation then
  select incident_id into v_id from public.incident_ingestion_events where source = p_source and external_event_id = trim(p_external_event_id);
  if v_id is null then raise; end if;
  return v_id;
end $$;
revoke execute on function public.record_external_incident(text,text,text,text,text,text,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.record_external_incident(text,text,text,text,text,text,text,text,timestamptz) to service_role;

alter publication supabase_realtime add table public.incidents;