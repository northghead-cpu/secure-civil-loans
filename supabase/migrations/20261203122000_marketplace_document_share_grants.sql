begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- A request ID is an idempotency key for one grant issuance, not a permanent
-- one-grant-per-handoff restriction. A handoff may be served via portal and API.
alter table private.marketplace_document_share_grants
  drop constraint if exists marketplace_document_share_grants_request_id_key;

alter table private.marketplace_document_share_events
  drop constraint if exists marketplace_document_share_events_event_type_check;
alter table private.marketplace_document_share_events
  add constraint marketplace_document_share_events_event_type_check
  check (event_type in (
    'grant_issued',
    'document_viewed',
    'document_downloaded',
    'access_denied',
    'grant_revoked',
    'grant_expired',
    'grant_consumed',
    'source_revalidation_failed'
  ));

create unique index marketplace_document_share_grants_request_uidx
  on private.marketplace_document_share_grants(request_id);

create or replace function private.issue_marketplace_document_share_grant(
  p_handoff_id uuid,
  p_lender_name text,
  p_access_channel text,
  p_request_id uuid,
  p_source_fingerprint text,
  p_items jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  source_context jsonb;
  handoff public.application_handoffs%rowtype;
  grant_id uuid;
  issued_at timestamptz := clock_timestamp();
  deadline timestamptz;
  item jsonb;
  inserted_count integer := 0;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_handoff_id is null or p_request_id is null
    or p_access_channel is null or p_access_channel not in ('portal','api')
    or p_lender_name is null or length(btrim(p_lender_name)) not between 2 and 160
    or p_source_fingerprint is null or p_source_fingerprint !~ '^[a-f0-9]{64}
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(item) is distinct from 'object'
      or coalesce(item->>'document_id','') !~ '^[0-9a-f-]{36}
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type is null then raise exception 'Invalid document-sharing event' using errcode='22023'; end if;
  if p_access_channel is null then raise exception 'Invalid document-sharing event' using errcode='22023'; end if;
  if p_actor_type is null then raise exception 'Invalid document-sharing event' using errcode='22023'; end if;
  if p_request_id is null then raise exception 'Invalid document-sharing event' using errcode='22023'; end if;
  if p_event_type not in ('document_viewed','document_downloaded','access_denied','grant_revoked','grant_expired','grant_consumed','source_revalidation_failed') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;
  if p_access_channel not in ('portal','api') then raise exception 'Invalid document-sharing channel' using errcode='22023'; end if;
  if p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system') then raise exception 'Invalid document-sharing actor' using errcode='22023'; end if;
  if p_actor_reference is not null then
    if p_actor_reference !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and p_actor_reference not in ('marketplace-document-share','system') then
      raise exception 'Invalid document-sharing actor reference' using errcode='22023';
    end if;
  end if;
  if jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object' then
    raise exception 'Invalid document-sharing metadata' using errcode='22023';
  end if;
  if exists (
    select 1 from jsonb_each(coalesce(p_metadata,'{}'::jsonb)) entry
    where entry.key not in ('result','reason_code','source_fingerprint','document_count','byte_count','duration_ms','correlation_id','http_status')
      or jsonb_typeof(entry.value) in ('object','array')
      or length(entry.value::text)>256
  ) then
    raise exception 'Invalid document-sharing metadata' using errcode='22023';
  end if;
  if p_event_type in ('document_viewed','document_downloaded') and p_item_id is null then
    raise exception 'Document item required' using errcode='22023';
  end if;
  if p_event_type not in ('document_viewed','document_downloaded') and p_item_id is not null then
    raise exception 'Unexpected document item' using errcode='22023';
  end if;
  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type in ('document_viewed','document_downloaded','grant_consumed')
    and (g.status <> 'active' or g.expires_at <= clock_timestamp()) then
    raise exception 'Document-sharing grant is not active' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      or coalesce(item->>'storage_object_id','') !~ '^[0-9a-f-]{36}
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      or coalesce(item->>'storage_object_version','') = ''
      or coalesce(item->>'sha256','') !~ '^[a-f0-9]{64}
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      or coalesce(item->>'size_bytes','') !~ '^[0-9]+
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;
 then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      and p_actor_reference not in ('marketplace-document-share','system'))
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or exists (
      select 1 from jsonb_each(coalesce(p_metadata,'{}'::jsonb)) entry
      where entry.key not in ('result','reason_code','source_fingerprint','document_count','byte_count','duration_ms','correlation_id','http_status')
        or jsonb_typeof(entry.value) in ('object','array')
        or length(entry.value::text)>256
    )
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type in ('document_viewed','document_downloaded','grant_consumed')
    and (g.status <> 'active' or g.expires_at <= clock_timestamp()) then
    raise exception 'Document-sharing grant is not active' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      or coalesce(item->>'storage_object_id','') !~ '^[0-9a-f-]{36}
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      or coalesce(item->>'storage_object_version','') = ''
      or coalesce(item->>'sha256','') !~ '^[a-f0-9]{64}
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

      or coalesce(item->>'size_bytes','') !~ '^[0-9]+
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;
 then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;

    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 6 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  -- Reuse the existing source-of-truth consent, handoff and KYC checks.
  -- The request ID is also the replay-protected source nonce.
  source_context := private.marketplace_kyc_release_context(
    p_handoff_id, p_lender_name, p_request_id
  );
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 6 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into handoff
    from public.application_handoffs
    where id = p_handoff_id and lender_name = p_lender_name
    for share;
  if not found or handoff.authorized_at is null
    or coalesce(handoff.authorization_version,'') = ''
    or coalesce(handoff.authorization_signature,'') = '' then
    raise exception 'Current signed handoff required' using errcode='42501';
  end if;

  -- Every supplied item must resolve to the exact current KYC row and Storage
  -- object version returned by the source-context check. The Edge Function
  -- supplies the SHA-256 it calculated from the bytes it actually read.
  for item in select value from jsonb_array_elements(p_items)
  loop
    if (item->>'document_id') !~ '^[0-9a-f-]{36}$'
      or (item->>'storage_object_id') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','') = ''
      or (item->>'sha256') !~ '^[a-f0-9]{64}$'
      or (item->>'size_bytes') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;

    if not exists (
      select 1
      from public.kyc_documents d
      join storage.objects o
        on o.bucket_id = 'kyc-documents' and o.name = d.storage_path
      where d.id = (item->>'document_id')::uuid
        and d.user_id = handoff.user_id
        and d.validation_status = 'VALID'
        and o.id = (item->>'storage_object_id')::uuid
        and o.version = item->>'storage_object_version'
        and d.document_type = item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0) = (item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then
      raise exception 'Document version no longer matches the approved source' using errcode='40001';
    end if;
    inserted_count := inserted_count + 1;
  end loop;

  if inserted_count <> 6
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 6
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 6 then
    raise exception 'Duplicate or incomplete document set' using errcode='22023';
  end if;

  deadline := issued_at + interval '5 minutes';
  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,
    handoff.authorization_version,handoff.authorized_at,
    p_source_fingerprint,'active',issued_at,deadline
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select
    grant_id,
    (value->>'document_id')::uuid,
    (value->>'storage_object_id')::uuid,
    value->>'storage_object_version',
    value->>'sha256',
    value->>'document_type',
    nullif(value->>'pay_period','')::date,
    (value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',6)
  );

  return jsonb_build_object(
    'grant_id',grant_id,
    'access_channel',p_access_channel,
    'issued_at',issued_at,
    'expires_at',deadline,
    'source_fingerprint',p_source_fingerprint
  );
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,
  p_access_channel text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  item_count integer;
  current_count integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for share;
  if not found or g.status <> 'active' or g.expires_at <= clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;

  source_context := private.marketplace_kyc_release_context(
    g.handoff_id, g.lender_name, null
  );
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select count(*) into item_count
    from private.marketplace_document_share_items
    where grant_id = g.id;

  select count(*) into current_count
    from private.marketplace_document_share_items i
    join public.kyc_documents d on d.id = i.document_id
    join storage.objects o
      on o.id = i.storage_object_id
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where i.grant_id = g.id
      and d.user_id = (select user_id from public.application_handoffs where id = g.handoff_id)
      and d.validation_status = 'VALID'
      and o.version = i.storage_object_version
      and coalesce((o.metadata->>'size')::bigint,0) = i.size_bytes;

  if item_count <> 6 or current_count <> item_count then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;

  return jsonb_build_object(
    'grant_id',g.id,
    'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,
    'access_channel',g.access_channel,
    'expires_at',g.expires_at,
    'source_fingerprint',g.source_fingerprint,
    'document_count',item_count
  );
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,
  p_event_type text,
  p_access_channel text,
  p_actor_type text,
  p_actor_reference text,
  p_request_id uuid,
  p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted document-sharing service required' using errcode='42501';
  end if;
  if p_event_type not in (
    'document_viewed','document_downloaded','access_denied',
    'grant_revoked','grant_expired','grant_consumed','source_revalidation_failed'
  ) or p_access_channel not in ('portal','api')
    or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system')
    or p_request_id is null
    or (p_actor_reference is not null and length(p_actor_reference)>160)
    or jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object'
    or (p_event_type in ('document_viewed','document_downloaded')) <> (p_item_id is not null)
    or p_event_type in ('grant_issued') then
    raise exception 'Invalid document-sharing event' using errcode='22023';
  end if;

  select * into g
    from private.marketplace_document_share_grants
    where id = p_grant_id
    for update;
  if not found or g.access_channel is distinct from p_access_channel
    or g.request_id is distinct from p_request_id then
    raise exception 'Document-sharing grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items
    where id = p_item_id and grant_id = g.id
  ) then
    raise exception 'Document does not belong to grant' using errcode='42501';
  end if;

  if p_event_type = 'grant_revoked' then
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type = 'grant_consumed' then
    update private.marketplace_document_share_grants
      set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;

  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,
    actor_reference,request_id,metadata
  ) values (
    g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,
    p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb)
  );
end
$$;

revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

create function public.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language sql security invoker set search_path=''
as $$ select private.issue_marketplace_document_share_grant($1,$2,$3,$4,$5,$6) $$;

create function public.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language sql security invoker set search_path=''
as $$ select private.validate_marketplace_document_share_grant($1,$2) $$;

create function public.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language sql security invoker set search_path=''
as $$ select private.record_marketplace_document_share_event($1,$2,$3,$4,$5,$6,$7,$8) $$;

revoke all on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  from public,anon,authenticated;
revoke all on function public.validate_marketplace_document_share_grant(uuid,text)
  from public,anon,authenticated;
revoke all on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  from public,anon,authenticated;

grant execute on function public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)
  to service_role;
grant execute on function public.validate_marketplace_document_share_grant(uuid,text)
  to service_role;
grant execute on function public.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb)
  to service_role;

commit;
