-- Marketplace KYC records: EU R2 object registry, provider-aware access and scanning.
-- This migration is additive. Supabase source objects and KYC validation states remain intact.

create table if not exists private.marketplace_kyc_r2_upload_objects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  object_key text not null,
  document_type text not null check (document_type in ('NRC','GOV_ID','PAYSLIP','INTRODUCTORY_LETTER','BANK_STATEMENT')),
  document_side text check (document_side is null or document_side in ('FRONT','BACK')),
  pay_period date,
  content_type text not null check (content_type in ('application/pdf','image/jpeg','image/png')),
  byte_length bigint not null check (byte_length between 1 and 5242880),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  etag text,
  status text not null default 'reserved' check (status in ('reserved','uploaded','linked')),
  document_id uuid,
  created_at timestamptz not null default now(),
  uploaded_at timestamptz,
  linked_at timestamptz,
  unique(user_id,object_key),
  check ((document_type='NRC' and (document_side is null or document_side in ('FRONT','BACK'))) or (document_type<>'NRC' and document_side is null)),
  check ((document_type='PAYSLIP' and (pay_period is null or pay_period=date_trunc('month',pay_period)::date)) or (document_type<>'PAYSLIP' and pay_period is null))
);

alter table private.marketplace_kyc_r2_upload_objects enable row level security;
revoke all on table private.marketplace_kyc_r2_upload_objects from public,anon,authenticated;
grant all on table private.marketplace_kyc_r2_upload_objects to service_role;
grant usage on schema private to service_role;

create index if not exists marketplace_kyc_r2_upload_objects_status_created_idx
  on private.marketplace_kyc_r2_upload_objects(status,created_at);
create index if not exists marketplace_kyc_r2_upload_objects_document_idx
  on private.marketplace_kyc_r2_upload_objects(document_id) where document_id is not null;

comment on table private.marketplace_kyc_r2_upload_objects is
  'Server-only ownership and integrity registry for marketplace KYC objects in the private EU R2 bucket. Does not replace public.kyc_documents.';

create or replace function private.marketplace_kyc_r2_path_valid(
  p_user_id uuid,p_document_type text,p_document_side text,p_object_key text
) returns boolean
language sql immutable set search_path=''
as $function$
  select case p_document_type
    when 'NRC' then
      (p_document_side='FRONT' and p_object_key ~ ('^'||p_user_id::text||'/nrc-front-[0-9]{13}\.(pdf|png|jpe?g)$'))
      or (p_document_side='BACK' and p_object_key ~ ('^'||p_user_id::text||'/nrc-back-[0-9]{13}\.(pdf|png|jpe?g)$'))
      or (p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/nrc-[0-9]{13}\.(pdf|png|jpe?g)$'))
    when 'GOV_ID' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/gov-id-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'PAYSLIP' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/payslip-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'INTRODUCTORY_LETTER' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/introductory-letter-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'BANK_STATEMENT' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    else false
  end;
$function$;

create or replace function private.kyc_document_storage_object_exists(p_user_id uuid,p_object_key text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select exists(
    select 1 from storage.objects o
    where o.bucket_id='kyc-documents' and o.name=p_object_key
  ) or exists(
    select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_object_key
      and r.status in ('uploaded','linked') and r.etag is not null
  );
$function$;
revoke all on function private.kyc_document_storage_object_exists(uuid,text) from public,anon,authenticated;

create or replace function public.marketplace_kyc_r2_reserve_upload(
  p_user_id uuid,p_object_key text,p_document_type text,p_document_side text,
  p_pay_period date,p_content_type text,p_byte_length bigint,p_sha256 text,
  p_document_id uuid default null,p_migration boolean default false
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_user_id is null or p_object_key is null
    or not private.marketplace_kyc_r2_path_valid(p_user_id,p_document_type,p_document_side,p_object_key)
    or p_content_type not in ('application/pdf','image/jpeg','image/png')
    or p_byte_length is null or p_byte_length not between 1 and 5242880
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
    or (p_document_type='PAYSLIP' and p_pay_period is not null and p_pay_period<>date_trunc('month',p_pay_period)::date)
    or (p_document_type<>'PAYSLIP' and p_pay_period is not null) then
    raise exception 'Invalid marketplace KYC upload metadata' using errcode='22023';
  end if;
  if not exists(select 1 from auth.users u where u.id=p_user_id) then
    raise exception 'KYC document owner does not exist' using errcode='23503';
  end if;
  if p_migration then
    if p_document_id is null then raise exception 'Migration document identity required' using errcode='22023'; end if;
    select * into v_doc from public.kyc_documents d
      where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_object_key
        and d.document_type=p_document_type and d.storage_provider='supabase'
        and (d.pay_period is not distinct from p_pay_period)
      for update;
    if not found then raise exception 'Migration source no longer matches the registered KYC document' using errcode='40001'; end if;
  else
    if p_document_id is not null then raise exception 'Document IDs are accepted only for controlled migration' using errcode='22023'; end if;
    if exists(select 1 from public.kyc_documents d where d.storage_path=p_object_key) then
      raise exception 'KYC storage path is already registered' using errcode='23505';
    end if;
  end if;
  insert into private.marketplace_kyc_r2_upload_objects(
    user_id,object_key,document_type,document_side,pay_period,content_type,byte_length,sha256,
    status,document_id
  ) values (
    p_user_id,p_object_key,p_document_type,p_document_side,p_pay_period,p_content_type,p_byte_length,p_sha256,
    'reserved',p_document_id
  )
  on conflict(user_id,object_key) do update set
    document_type=excluded.document_type,document_side=excluded.document_side,
    pay_period=excluded.pay_period,content_type=excluded.content_type,
    byte_length=excluded.byte_length,sha256=excluded.sha256,
    status='reserved',document_id=coalesce(private.marketplace_kyc_r2_upload_objects.document_id,excluded.document_id),
    etag=null,uploaded_at=null
  where private.marketplace_kyc_r2_upload_objects.status<>'linked'
    and private.marketplace_kyc_r2_upload_objects.sha256=excluded.sha256
    and private.marketplace_kyc_r2_upload_objects.byte_length=excluded.byte_length
    and private.marketplace_kyc_r2_upload_objects.document_id is not distinct from excluded.document_id;
  if not found then raise exception 'KYC R2 path is already reserved for different content' using errcode='23505'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_register_upload(
  p_user_id uuid,p_object_key text,p_content_type text,p_byte_length bigint,p_sha256 text,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_etag is null or length(p_etag)<1 or length(p_etag)>128 then
    raise exception 'Invalid R2 object version' using errcode='22023';
  end if;
  update private.marketplace_kyc_r2_upload_objects
  set etag=p_etag,status='uploaded',uploaded_at=coalesce(uploaded_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_object_key
    and content_type=p_content_type and byte_length=p_byte_length and sha256=p_sha256
    and status in ('reserved','uploaded')
    and (etag is null or etag=p_etag);
  if not found then raise exception 'KYC R2 upload reservation mismatch' using errcode='40001'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_authorize_read(
  p_document_id uuid,p_user_id uuid,p_object_key text,p_version text
) returns jsonb
language sql stable security definer set search_path=''
as $function$
  select coalesce((
    select jsonb_build_object('authorized',true,'sha256',r.sha256,'byte_length',r.byte_length)
    from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    join private.marketplace_storage_scans s on s.object_id=d.id
    where (auth.jwt()->>'role')='service_role'
      and d.id=p_document_id and d.user_id=p_user_id
      and d.storage_provider='cloudflare_r2'
      and d.storage_bucket='riverbanc-marketplace-documents-primary'
      and d.storage_path=p_object_key
      and d.storage_version=p_version and d.storage_etag=p_version
      and r.status='linked' and r.etag=p_version
      and s.object_version=p_version and s.sha256=r.sha256 and s.verdict='clean'
      and s.definitions_at>=clock_timestamp()-interval '48 hours'
      and s.definitions_at<=clock_timestamp()+interval '5 minutes'
  ),jsonb_build_object('authorized',false));
$function$;

create or replace function public.marketplace_kyc_r2_authorize_scan_read(
  p_document_id uuid,p_user_id uuid,p_object_key text,p_version text
) returns jsonb
language sql stable security definer set search_path=''
as $function$
  select coalesce((
    select jsonb_build_object('authorized',true,'sha256',r.sha256,'byte_length',r.byte_length)
    from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    where (auth.jwt()->>'role')='service_role'
      and d.id=p_document_id and d.user_id=p_user_id
      and d.storage_path=p_object_key and r.etag=p_version
      and (
        (coalesce(d.storage_provider,'supabase')='supabase' and r.status='uploaded')
        or (d.storage_provider='cloudflare_r2'
          and d.storage_bucket='riverbanc-marketplace-documents-primary'
          and d.storage_version=p_version and d.storage_etag=p_version
          and r.status='linked')
      )
      and r.sha256 is not null and r.byte_length between 1 and 5242880
  ),jsonb_build_object('authorized',false));
$function$;

revoke all on function public.marketplace_kyc_r2_authorize_scan_read(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_authorize_scan_read(uuid,uuid,text,text) to service_role;

create or replace function public.marketplace_kyc_r2_authorize_verify(
  p_document_id uuid,p_user_id uuid,p_object_key text,p_version text
) returns jsonb
language sql stable security definer set search_path=''
as $function$
  select coalesce((
    select jsonb_build_object(
      'authorized',true,'sha256',r.sha256,'byte_length',r.byte_length
    )
    from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    where (auth.jwt()->>'role')='service_role'
      and d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_object_key
      and r.etag=p_version
      and (
        (d.storage_provider='supabase' and r.status='uploaded')
        or (d.storage_provider='cloudflare_r2'
          and d.storage_bucket='riverbanc-marketplace-documents-primary'
          and d.storage_version=p_version and d.storage_etag=p_version and r.status='linked')
      )
  ),jsonb_build_object('authorized',false));
$function$;

create or replace function public.marketplace_kyc_r2_authorize_orphan_delete(
  p_user_id uuid,p_object_key text
) returns table(authorized boolean,is_linked boolean)
language sql stable security definer set search_path=''
as $function$
  select
    (auth.jwt()->>'role')='service_role'
      and r.status='uploaded' and r.document_id is null
      and not exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key),
    exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key)
  from private.marketplace_kyc_r2_upload_objects r
  where r.user_id=p_user_id and r.object_key=p_object_key;
$function$;

create or replace function public.marketplace_kyc_r2_cancel_upload(p_user_id uuid,p_object_key text)
returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key) then
    raise exception 'Registered KYC objects cannot be cancelled' using errcode='42501';
  end if;
  delete from private.marketplace_kyc_r2_upload_objects
    where user_id=p_user_id and object_key=p_object_key and status in ('reserved','uploaded') and document_id is null;
  return found;
end;
$function$;

create or replace function public.marketplace_kyc_r2_commit_migration(
  p_document_id uuid,p_user_id uuid,p_storage_path text,p_sha256 text,p_byte_length bigint,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC migration service required' using errcode='42501';
  end if;
  perform set_config('riverbanc.marketplace_kyc_r2_migration','on',true);
  select * into v_doc from public.kyc_documents d
    where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_storage_path
      and d.storage_provider='supabase'
    for update;
  if not found then
    return exists(
      select 1 from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.id=p_document_id and d.user_id=p_user_id
        and d.storage_provider='cloudflare_r2' and d.storage_version=p_etag
        and d.storage_etag=p_etag and r.status='linked' and r.etag=p_etag
        and r.sha256=p_sha256 and r.byte_length=p_byte_length
    );
  end if;
  if not exists(select 1 from private.marketplace_kyc_r2_upload_objects r
    join private.marketplace_storage_scans s on s.object_id=p_document_id
    where r.user_id=p_user_id and r.object_key=p_storage_path and r.document_id=p_document_id
      and r.status='uploaded' and r.etag=p_etag and r.sha256=p_sha256 and r.byte_length=p_byte_length
      and s.object_version=p_etag and s.sha256=p_sha256 and s.verdict='clean'
      and s.definitions_at>=clock_timestamp()-interval '48 hours') then
    raise exception 'R2 readback and current clean malware scan evidence required' using errcode='40001';
  end if;
  update public.kyc_documents
  set storage_provider='cloudflare_r2',
      storage_bucket='riverbanc-marketplace-documents-primary',
      storage_version=p_etag,
      storage_etag=p_etag,
      updated_at=now()
  where id=p_document_id and storage_provider='supabase';
  update private.marketplace_kyc_r2_upload_objects
  set status='linked',linked_at=coalesce(linked_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_storage_path and document_id=p_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(null,'system','marketplace_kyc_r2_migrated',p_document_id::text,'kyc_documents',
    jsonb_build_object('storage_provider','cloudflare_r2','storage_bucket','riverbanc-marketplace-documents-primary',
      'storage_version',p_etag,'sha256',p_sha256,'byte_length',p_byte_length));
  return true;
end;
$function$;

create or replace function private.attach_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
declare r private.marketplace_kyc_r2_upload_objects;
begin
  select * into r from private.marketplace_kyc_r2_upload_objects
  where user_id=new.user_id and object_key=new.storage_path and status='uploaded'
    and etag is not null and document_id is null
    and document_type=new.document_type
    and document_side is not distinct from new.document_side
    and (pay_period is null or pay_period is not distinct from new.pay_period)
  for update;
  if found then
    new.storage_provider:='cloudflare_r2';
    new.storage_bucket:='riverbanc-marketplace-documents-primary';
    new.storage_version:=r.etag;
    new.storage_etag:=r.etag;
  elsif new.storage_provider='cloudflare_r2' then
    raise exception 'R2 KYC document has no verified upload registration' using errcode='42501';
  end if;
  return new;
end;
$function$;

create or replace function private.link_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if new.storage_provider='cloudflare_r2' then
    update private.marketplace_kyc_r2_upload_objects
      set status='linked',document_id=new.id,pay_period=new.pay_period,linked_at=clock_timestamp()
    where user_id=new.user_id and object_key=new.storage_path
      and status='uploaded' and etag=new.storage_version and document_id is null;
    if not found then raise exception 'R2 KYC registry link failed' using errcode='40001'; end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_attach_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_attach_marketplace_kyc_r2_metadata
before insert on public.kyc_documents
for each row execute function private.attach_marketplace_kyc_r2_metadata();

drop trigger if exists trg_link_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_link_marketplace_kyc_r2_metadata
after insert on public.kyc_documents
for each row execute function private.link_marketplace_kyc_r2_metadata();

create or replace function private.enqueue_financial_analysis()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if current_setting('riverbanc.marketplace_kyc_r2_migration',true)='on' then return new; end if;
  insert into private.financial_analysis_jobs(user_id) values(new.user_id)
  on conflict(user_id) do update set generation=financial_analysis_jobs.generation+1,state='pending',
    requested_at=now(),next_attempt_at=now(),last_error=null,lease_token=null;
  return new;
end;
$function$;

-- KYC submit/upload RPCs now accept either a real Supabase object or a completed
-- owner-scoped R2 upload registration. The exact existing workflow logic remains.
create or replace function public.record_manual_bank_statement(_user_id uuid,_storage_path text)
returns void
language plpgsql security definer set search_path=''
as $function$
declare v_document_id uuid;
begin
  perform public.require_manual_bank_statement_target(_user_id);
  if _storage_path is null
    or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    or not private.kyc_document_storage_object_exists(_user_id,_storage_path)
    or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
    raise exception 'Bank statement is missing or assigned to the wrong customer';
  end if;
  update public.kyc_documents
    set validation_status='REJECTED',rejection_reason='Superseded by a newer admin upload',updated_at=now()
    where user_id=_user_id and document_type in ('BANK_STATEMENT','GOV_ID') and validation_status<>'REJECTED';
  insert into public.kyc_documents(user_id,document_type,storage_path,validation_status,uploaded_by,intake_source)
    values(_user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'manual_admin_upload')
    returning id into v_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(auth.uid(),case when private.has_role('super_admin') then 'super_admin' else 'admin' end,
      'manual_bank_statement_uploaded',v_document_id::text,'kyc_documents',
      jsonb_build_object('document_type','BANK_STATEMENT','target_user_id',_user_id,'source','admin_manual'));
end;
$function$;

-- Patch exact live function bodies rather than copying/redefining their complete
-- business rules. Refuse to apply if the expected source checks drift.
do $migration$
declare v_oid oid; v_old text; v_new text; v_definition text; v_updated text;
begin
  v_oid:=to_regprocedure('private.submit_kyc_verification(jsonb,jsonb)');
  if v_oid is null then raise exception 'Borrower KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='and exists(select 1 from storage.objects o where o.bucket_id=''kyc-documents'' and o.name=d.storage_path)';
  v_new:='and private.kyc_document_storage_object_exists(d.user_id,d.storage_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower bank statement storage check drifted'; end if;
  v_definition:=v_updated;
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(v_user,v_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower document storage check drifted'; end if;
  execute v_updated;

  v_oid:=to_regprocedure('public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb)');
  if v_oid is null then raise exception 'Assisted KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(_user_id,v_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Assisted KYC storage check drifted'; end if;
  execute v_updated;
end;
$migration$;

create or replace function private.marketplace_security_source_page(p_after uuid,p_before timestamptz)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_before is null or p_before>clock_timestamp()+interval '5 minutes' then raise exception 'Invalid snapshot time' using errcode='22023'; end if;
  select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) into result
  from (
    select id,bucket_id,name,version,updated_at,metadata from (
      select o.id,o.bucket_id,o.name,o.version,o.updated_at,o.metadata,o.created_at
      from storage.objects o
      where o.bucket_id in ('kyc-documents','payslips','payment-receipts')
        and o.created_at<=p_before and (p_after is null or o.id>p_after)
      union all
      select d.id,'riverbanc-marketplace-documents-primary'::text as bucket_id,
        d.storage_path as name,r.etag as version,
        d.updated_at,jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id,
          'document_id',d.id,'document_type',d.document_type,'storage_provider','cloudflare_r2') as metadata,d.created_at
      from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where r.etag is not null
        and r.status in ('uploaded','linked')
        and r.document_id=d.id
        and (
          (d.storage_provider='supabase' and r.status='uploaded')
          or (d.storage_provider='cloudflare_r2' and r.status='linked'
            and d.storage_bucket='riverbanc-marketplace-documents-primary'
            and r.etag=d.storage_version)
        )
        and d.created_at<=p_before and (p_after is null or d.id>p_after)
    ) sources order by id limit 100
  ) q;
  return result;
end;
$function$;

create or replace function private.marketplace_security_source_object(p_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  select jsonb_build_object('id',o.id,'bucket_id',o.bucket_id,'name',o.name,'version',o.version,'metadata',o.metadata)
    into result from storage.objects o where o.id=p_id and o.bucket_id in ('kyc-documents','payslips','payment-receipts');
  if result is not null then return result; end if;
  select jsonb_build_object('id',d.id,'bucket_id','riverbanc-marketplace-documents-primary','name',d.storage_path,'version',r.etag,
    'metadata',jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id,
      'document_id',d.id,'document_type',d.document_type,'storage_provider','cloudflare_r2'))
    into result
  from public.kyc_documents d
  join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
  where d.id=p_id and r.document_id=d.id and r.status in ('uploaded','linked')
    and r.etag is not null
    and (
      (d.storage_provider='supabase' and r.status='uploaded')
      or (d.storage_provider='cloudflare_r2' and r.status='linked'
        and d.storage_bucket='riverbanc-marketplace-documents-primary'
        and r.etag=d.storage_version)
    );
  return result;
end;
$function$;

create or replace function private.record_marketplace_storage_scan(
 p_id uuid,p_version text,p_sha256 text,p_verdict text,p_engine text,p_definitions_at timestamptz
) returns void
language plpgsql security definer set search_path=''
as $function$
declare applied_verdict text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_verdict is null or p_verdict not in ('clean','infected','error') or p_engine is null or length(p_engine) not between 5 and 160
    or (p_verdict<>'error' and (p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'))
    or p_definitions_at is null or p_definitions_at<clock_timestamp()-interval '48 hours' or p_definitions_at>clock_timestamp()+interval '5 minutes' then
    raise exception 'Invalid or stale scan evidence' using errcode='22023';
  end if;
  perform 1 from storage.objects where id=p_id and version=p_version
    and bucket_id in ('kyc-documents','payslips','payment-receipts') for share;
  if not found then
    perform 1 from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.id=p_id and r.etag=p_version
        and (
          (d.storage_provider='supabase' and r.status='uploaded')
          or (d.storage_provider='cloudflare_r2'
            and d.storage_bucket='riverbanc-marketplace-documents-primary'
            and d.storage_version=p_version and r.status='linked')
        )
        and (p_verdict='error' or r.sha256=p_sha256)
        for share of d,r;
    if not found then raise exception 'Source version changed' using errcode='40001'; end if;
  end if;
  insert into private.marketplace_storage_scans as current_scan(object_id,object_version,sha256,verdict,engine_version,definitions_at)
    values(p_id,p_version,p_sha256,p_verdict,p_engine,p_definitions_at)
    on conflict(object_id) do update set object_version=excluded.object_version,sha256=excluded.sha256,
      verdict=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 then 'infected' else excluded.verdict end,
      engine_version=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.engine_version else excluded.engine_version end,
      definitions_at=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.definitions_at else excluded.definitions_at end,
      scanned_at=clock_timestamp()
    where (current_scan.object_version is distinct from excluded.object_version or current_scan.sha256 is null or current_scan.sha256=excluded.sha256)
      and (current_scan.object_version is distinct from excluded.object_version or excluded.definitions_at>=current_scan.definitions_at)
    returning verdict into applied_verdict;
  if not found then raise exception 'Out-of-order or inconsistent scan evidence' using errcode='40001'; end if;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(null,'system','storage_scan_recorded',p_id::text,'marketplace_documents',
      jsonb_build_object('verdict',applied_verdict,'reported_verdict',p_verdict,'sha256',p_sha256,'version',p_version));
end;
$function$;

create or replace function public.marketplace_kyc_document_scan_allows_read(p_document_id uuid,p_version text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role'
    and exists(select 1 from public.kyc_documents d
      where d.id=p_document_id and d.storage_version=p_version
        and private.marketplace_storage_scan_allows_read(p_document_id,p_version));
$function$;

create or replace function public.finish_financial_analysis(
  p_user_id uuid,p_generation bigint,p_lease uuid,p_result jsonb,p_error text default null
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare
  v_job private.financial_analysis_jobs;
  v_item jsonb;
  v_evidence jsonb;
  v_summary jsonb;
  v_kind text;
  v_handoff_id uuid;
  v_status text;
  v_parser_version text;
  v_calculation_version text;
  v_is_preliminary boolean;
  v_fingerprint text;
  v_fingerprint_payload jsonb;
  v_result_hash text;
  v_existing private.financial_assessment_runs;
  v_run_id uuid;
  v_clean_result jsonb;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise insufficient_privilege; end if;
  select * into v_job from private.financial_analysis_jobs
    where user_id=p_user_id and generation=p_generation and lease_token=p_lease and state='processing'
    for update;
  if not found then return false; end if;

  v_clean_result:=case when jsonb_typeof(p_result)='object' then p_result-'assessmentHistory' else p_result end;
  if p_error is null and p_result ? 'assessmentHistory' then
    if jsonb_typeof(p_result->'assessmentHistory') is distinct from 'object'
      or jsonb_typeof(p_result#>'{assessmentHistory,assessments}') is distinct from 'array'
      or jsonb_array_length(p_result#>'{assessmentHistory,assessments}')>10
      or octet_length((p_result->'assessmentHistory')::text)>32768 then
      raise exception 'Invalid assessment history' using errcode='22023';
    end if;
    for v_item in select value from jsonb_array_elements(p_result#>'{assessmentHistory,assessments}') loop
      v_kind:=v_item->>'kind';
      v_handoff_id:=nullif(v_item->>'handoffId','')::uuid;
      v_status:=v_item->>'status';
      v_parser_version:=v_item->>'parserVersion';
      v_calculation_version:=v_item->>'calculationVersion';
      v_is_preliminary:=(v_item->>'isPreliminary')::boolean;
      v_summary:=v_item->'summary';
      v_evidence:=v_item->'evidence';

      if v_kind not in ('customer_preview','lender_handoff')
        or (v_kind='customer_preview' and v_handoff_id is not null)
        or (v_kind='lender_handoff' and v_handoff_id is null)
        or v_status not in ('preliminary','review_required','extracted')
        or v_parser_version is null or length(btrim(v_parser_version)) not between 1 and 80
        or v_calculation_version is null or length(btrim(v_calculation_version)) not between 1 and 80
        or jsonb_typeof(v_summary) is distinct from 'object'
        or jsonb_typeof(v_evidence) is distinct from 'array'
        or jsonb_array_length(v_evidence)>6 or octet_length(v_summary::text)>8192 then
        raise exception 'Invalid assessment record' using errcode='22023';
      end if;

      if exists(select 1 from jsonb_object_keys(v_summary) as k(key)
        where k.key not in ('status','period','gross','net','payrollDebt','externalDebtLowerBound',
          'observedLivingExpenses','estimatedMonthlyExpenses','documentDebtRatioPercent','dtiBasis',
          'extractionQualityPercent','issues','documentReviewPending','notACreditDecision',
          'proposedInstalment','termMonths','bankSummary'))
        or v_summary->'notACreditDecision' is distinct from 'true'::jsonb
        or jsonb_typeof(v_summary->'issues') is distinct from 'array'
        or jsonb_array_length(v_summary->'issues')>100
        or jsonb_typeof(v_summary->'documentReviewPending') is distinct from 'boolean'
        or v_is_preliminary is distinct from (v_summary->>'documentReviewPending')::boolean
        or v_summary->>'status' not in ('review_required','extracted')
        or exists(select 1 from jsonb_array_elements_text(v_summary->'issues') as issue(value)
          where issue.value !~ '^[A-Z0-9_]{1,80}$') then
        raise exception 'Unsafe assessment summary' using errcode='22023';
      end if;

      if (v_kind='customer_preview' and v_is_preliminary is distinct from (v_status='preliminary'))
        or (v_kind='lender_handoff' and v_is_preliminary) then
        raise exception 'Assessment status mismatch' using errcode='22023';
      end if;

      if (select count(*) from jsonb_array_elements(v_evidence)) <>
        (select count(distinct e.value->>'document_id') from jsonb_array_elements(v_evidence) e)
        or exists(select 1 from jsonb_array_elements(v_evidence) e
          where jsonb_typeof(e.value)<>'object'
            or coalesce(e.value->>'sha256','') !~ '^[a-f0-9]{64}$'
            or coalesce(e.value->>'storage_object_version','')=''
            or coalesce(e.value->>'document_id','') !~ '^[0-9a-f-]{36}$'
            or coalesce(e.value->>'storage_object_id','') !~ '^[0-9a-f-]{36}$') then
        raise exception 'Invalid assessment evidence' using errcode='22023';
      end if;

      if exists(select 1 from jsonb_array_elements(v_evidence) e
        where not private.financial_assessment_evidence_source_matches(
          (e.value->>'document_id')::uuid,p_user_id,(e.value->>'storage_object_id')::uuid,
          e.value->>'storage_object_version',e.value->>'sha256',e.value->>'document_type',
          nullif(e.value->>'pay_period','')::date,e.value->>'validation_status')
          or e.value->>'document_type' not in ('PAYSLIP','BANK_STATEMENT')
          or (v_kind='lender_handoff' and e.value->>'validation_status'<>'VALID')) then
        raise exception 'Assessment evidence changed or unavailable' using errcode='40001';
      end if;

      if v_kind='lender_handoff' and not exists(
        select 1 from public.application_handoffs h
        join public.profiles pr on pr.user_id=h.user_id
        where h.id=v_handoff_id and h.user_id=p_user_id and h.authorized_at is not null
          and h.status in ('authorized','preparing','sent_to_lender','lender_review',
            'additional_information_requested','pre_approved')
          and pr.account_status='active' and pr.kyc_status in ('COMPLETED','VERIFIED')
          and (h.information_categories @> array['financial_assessment']::text[]
            or (h.authorization_signature is not null and h.information_categories @>
              array['Income information','Verification results','Relevant supporting documents']::text[]))
          and (h.authorization_signature is not null or
            (h.authorization_version='manual-owner-attestation-v1' and exists(
              select 1 from public.audit_logs a where a.record_id=h.id
                and a.action='financial_assessment_sharing_authorized')))
      ) then raise exception 'Handoff authorization unavailable' using errcode='42501'; end if;

      v_fingerprint_payload:=jsonb_build_object('user_id',p_user_id,'source_generation',p_generation,
        'assessment_kind',v_kind,'application_handoff_id',v_handoff_id,
        'parser_version',v_parser_version,'calculation_version',v_calculation_version,'evidence',v_evidence);
      v_fingerprint:=encode(extensions.digest(convert_to(v_fingerprint_payload::text,'UTF8'),'sha256'),'hex');
      v_result_hash:=encode(extensions.digest(convert_to(v_summary::text,'UTF8'),'sha256'),'hex');

      select * into v_existing from private.financial_assessment_runs r
        where r.user_id=p_user_id and r.source_generation=p_generation
          and r.assessment_kind=v_kind and r.application_handoff_id is not distinct from v_handoff_id
        for update;
      if found then
        if v_existing.source_fingerprint is distinct from v_fingerprint
          or v_existing.result_sha256 is distinct from v_result_hash
          or v_existing.status is distinct from v_status
          or v_existing.parser_version is distinct from v_parser_version
          or v_existing.calculation_version is distinct from v_calculation_version
          or v_existing.is_preliminary is distinct from v_is_preliminary
          or (select count(*) from private.financial_assessment_evidence e where e.assessment_id=v_existing.id)
            <>jsonb_array_length(v_evidence) then
          raise exception 'Conflicting assessment retry' using errcode='23505';
        end if;
      else
        update private.financial_assessment_runs r set status='superseded',superseded_at=clock_timestamp()
          where r.user_id=p_user_id and r.assessment_kind=v_kind
            and r.application_handoff_id is not distinct from v_handoff_id
            and r.source_generation<>p_generation and r.status<>'superseded';
        insert into private.financial_assessment_runs(
          user_id,source_generation,assessment_kind,application_handoff_id,status,
          parser_version,calculation_version,is_preliminary,source_fingerprint,
          result_summary,result_sha256,completed_at
        ) values(p_user_id,p_generation,v_kind,v_handoff_id,v_status,
          v_parser_version,v_calculation_version,v_is_preliminary,v_fingerprint,
          v_summary,v_result_hash,clock_timestamp()) returning id into v_run_id;
        insert into private.financial_assessment_evidence(
          assessment_id,document_id,storage_object_id,storage_object_version,sha256,
          document_type,pay_period,validation_status
        )
        select v_run_id,(e.value->>'document_id')::uuid,(e.value->>'storage_object_id')::uuid,
          e.value->>'storage_object_version',e.value->>'sha256',e.value->>'document_type',
          nullif(e.value->>'pay_period','')::date,e.value->>'validation_status'
        from jsonb_array_elements(v_evidence) e;
      end if;
    end loop;
  end if;

  update private.financial_analysis_jobs
  set state=case when p_error is null then 'done' else 'pending' end,
    result=coalesce(v_clean_result,result),last_error=p_error,
    completed_at=case when p_error is null then now() end,
    next_attempt_at=now()+interval '10 minutes'
  where user_id=p_user_id and generation=p_generation and lease_token=p_lease and state='processing';
  return found;
end
$function$;
revoke all on function public.finish_financial_analysis(uuid,bigint,uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.finish_financial_analysis(uuid,bigint,uuid,jsonb,text) to service_role;

create or replace function public.marketplace_kyc_document_scan_evidence(
  p_document_id uuid,p_object_id uuid,p_version text
) returns jsonb
language plpgsql stable security definer set search_path=''
as $function$
declare
  v_doc public.kyc_documents;
  v_scan private.marketplace_storage_scans;
  v_config boolean;
  v_object_found boolean:=false;
  v_byte_length bigint;
  v_registered_sha text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace scanner/analysis service required' using errcode='42501';
  end if;
  select * into v_doc from public.kyc_documents where id=p_document_id;
  if not found then return jsonb_build_object('allowed',false,'reason','DOCUMENT_NOT_FOUND'); end if;
  if v_doc.storage_provider='cloudflare_r2' then
    select r.byte_length,r.sha256 into v_byte_length,v_registered_sha
    from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=v_doc.user_id and r.object_key=v_doc.storage_path
      and r.document_id=v_doc.id and r.status='linked' and r.etag=p_version
      and r.sha256 is not null;
    if p_object_id is distinct from v_doc.id
      or v_doc.storage_bucket is distinct from 'riverbanc-marketplace-documents-primary'
      or v_doc.storage_version is distinct from p_version
      or v_doc.storage_etag is distinct from p_version
      or v_byte_length is null or v_byte_length not between 1 and 5242880 then
      return jsonb_build_object('allowed',false,'reason','SOURCE_VERSION_MISMATCH');
    end if;
    v_object_found:=true;
  elsif coalesce(v_doc.storage_provider,'supabase')='supabase' then
    select coalesce((o.metadata->>'size')::bigint,0) into v_byte_length
    from storage.objects o
    where o.id=p_object_id and o.bucket_id='kyc-documents'
      and o.name=v_doc.storage_path and o.version=p_version;
    if v_byte_length is null or v_byte_length not between 1 and 5242880 then
      return jsonb_build_object('allowed',false,'reason','SOURCE_VERSION_MISMATCH');
    end if;
    v_object_found:=true;
  else
    return jsonb_build_object('allowed',false,'reason','UNSUPPORTED_PROVIDER');
  end if;
  if not v_object_found then return jsonb_build_object('allowed',false,'reason','SOURCE_MISSING'); end if;
  select require_clean_scan into v_config
  from private.marketplace_storage_scan_config where singleton;
  select * into v_scan from private.marketplace_storage_scans where object_id=p_object_id;
  if not found then
    return jsonb_build_object('allowed',coalesce(not v_config,false),'reason','SCAN_MISSING',
      'verdict',null,'byte_length',v_byte_length);
  end if;
  if v_scan.object_version is distinct from p_version then
    return jsonb_build_object('allowed',false,'reason','SCAN_VERSION_STALE','verdict',v_scan.verdict,
      'byte_length',v_byte_length);
  end if;
  if v_scan.verdict<>'clean' or v_scan.sha256 is null
    or (v_doc.storage_provider='cloudflare_r2' and v_scan.sha256 is distinct from v_registered_sha)
    or v_scan.definitions_at<clock_timestamp()-interval '48 hours'
    or v_scan.definitions_at>clock_timestamp()+interval '5 minutes' then
    return jsonb_build_object('allowed',false,'reason','SCAN_NOT_CLEAN_OR_STALE',
      'verdict',v_scan.verdict,'byte_length',v_byte_length,
      'sha256',v_scan.sha256,'scanned_at',v_scan.scanned_at,
      'engine_version',v_scan.engine_version);
  end if;
  return jsonb_build_object(
    'allowed',true,'reason',null,'verdict',v_scan.verdict,
    'sha256',v_scan.sha256,'byte_length',v_byte_length,
    'scanned_at',v_scan.scanned_at,'engine_version',v_scan.engine_version
  );
end;
$function$;

revoke all on function public.marketplace_kyc_document_scan_evidence(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_document_scan_evidence(uuid,uuid,text) to service_role;

create or replace function private.marketplace_kyc_release_context(
  p_handoff_id uuid,p_lender_name text,p_nonce uuid default null
) returns jsonb
language plpgsql security definer set search_path=''
as $function$
declare h public.application_handoffs%rowtype;p public.profiles%rowtype;docs jsonb;fp text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Trusted package source required' using errcode='42501'; end if;
  if clock_timestamp()>='2026-11-30 22:00:00+00' then raise exception 'Pilot ended' using errcode='55000'; end if;
  select * into h from public.application_handoffs where id=p_handoff_id;
  if not found or h.lender_name is distinct from p_lender_name or h.handshake_transfer_status is distinct from 'accepted'
    or h.status not in ('authorized','preparing','sent_to_lender') or h.authorized_at is null
    or coalesce(h.authorization_signature,'')='' or coalesce(h.authorization_version,'')=''
    or not coalesce(h.information_categories @> array['Identity information','Employment information','Income information','Relevant supporting documents'],false)
  then raise exception 'Current authorized lender handoff required' using errcode='42501'; end if;
  select * into p from public.profiles where user_id=h.user_id;
  if not found or p.account_status is distinct from 'active' or p.kyc_status not in ('VERIFIED','COMPLETED')
    or not coalesce(p.consent_data_sharing_lenders,false)
  then raise exception 'Current borrower verification and sharing consent required' using errcode='42501'; end if;
  if p_nonce is not null then
    perform pg_advisory_xact_lock(hashtextextended(h.id::text,801110));
    if (select count(*) from private.kyc_release_nonces where handoff_id=h.id and created_at>clock_timestamp()-interval '1 hour')>=10
    then raise exception 'Preparation rate limit' using errcode='54000'; end if;
    insert into private.kyc_release_nonces(nonce,handoff_id) values(p_nonce,h.id);
  end if;
  if (select count(*) from public.kyc_documents where user_id=h.user_id and validation_status<>'REJECTED')<>7
  then raise exception 'Complete reviewed inventory required' using errcode='55000'; end if;

  if exists(
    select 1
    from public.kyc_documents d
    left join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
    left join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    left join private.marketplace_storage_scans s
      on s.object_id=case when d.storage_provider='cloudflare_r2' then d.id else o.id end
    where d.user_id=h.user_id and d.validation_status<>'REJECTED'
      and (
        d.validation_status<>'VALID'
        or split_part(d.storage_path,'/',1)<>h.user_id::text
        or (
          case when d.storage_provider='cloudflare_r2' then
            (d.storage_bucket is distinct from 'riverbanc-marketplace-documents-primary'
             or d.storage_version is null or d.storage_etag is distinct from d.storage_version
             or r.status is distinct from 'linked' or r.etag is distinct from d.storage_version
             or coalesce(r.byte_length,0) not between 1 and 5242880 or r.sha256 is null)
          else
            (coalesce(d.storage_provider,'supabase')<>'supabase' or o.id is null
             or coalesce((o.metadata->>'size')::bigint,0) not between 1 and 5242880)
          end
        )
        or s.object_id is null or s.verdict<>'clean'
        or s.object_version is distinct from (case when d.storage_provider='cloudflare_r2' then d.storage_version else o.version end)
        or s.sha256 is distinct from (case when d.storage_provider='cloudflare_r2' then r.sha256 else s.sha256 end)
        or s.definitions_at<clock_timestamp()-interval '48 hours'
      )
  ) then raise exception 'Current clean malware evidence required for every reviewed document' using errcode='55000'; end if;

  select jsonb_agg(jsonb_build_object(
    'document_id',d.id,
    'id',case when d.storage_provider='cloudflare_r2' then d.id else o.id end,
    'version',case when d.storage_provider='cloudflare_r2' then d.storage_version else o.version end,
    'path',d.storage_path,'type',d.document_type,'side',d.document_side,'period',d.pay_period,
    'size',case when d.storage_provider='cloudflare_r2' then r.byte_length else (o.metadata->>'size')::bigint end,
    'sha256',s.sha256,'storage_provider',coalesce(d.storage_provider,'supabase'),
    'storage_bucket',case when d.storage_provider='cloudflare_r2' then d.storage_bucket else 'kyc-documents' end,
    'owner_id',d.user_id
  ) order by d.document_type,d.document_side,d.pay_period,d.id)
  into docs
  from public.kyc_documents d
  left join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
  left join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
  join private.marketplace_storage_scans s
    on s.object_id=case when d.storage_provider='cloudflare_r2' then d.id else o.id end
  where d.user_id=h.user_id and d.validation_status='VALID';

  if (select count(*) from jsonb_array_elements(docs)x where x->>'type'='NRC')<>2
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='NRC' and x->>'side'='FRONT')<>1
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='NRC' and x->>'side'='BACK')<>1
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='BANK_STATEMENT')<>1
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='INTRODUCTORY_LETTER')<>1
    or (select count(distinct x->>'period') from jsonb_array_elements(docs)x where x->>'type'='PAYSLIP')<>3
    or (select sum((x->>'size')::bigint) from jsonb_array_elements(docs)x)>20971520
  then raise exception 'Package inventory limits' using errcode='55000'; end if;

  fp:=encode(extensions.digest(convert_to(jsonb_build_object('documents',docs,'review',p.kyc_review_revision,
    'profile',p.updated_at,'consents',p.consents_updated_at,'handoff',h.updated_at)::text,'utf8'),'sha256'),'hex');
  return jsonb_build_object('handoff_id',h.id,'source_fingerprint',fp,'documents',docs,
    'borrower',jsonb_build_object('full_name',p.full_name,'nrc_number',p.nrc_number,'employee_number',p.employee_number,
      'employer',p.employer,'phone',p.phone,'gov_id_type',p.gov_id_type,'gov_id_number',p.gov_id_number));
end
$function$;

create or replace function private.financial_assessment_evidence_source_matches(
  p_document_id uuid,p_user_id uuid,p_object_id uuid,p_version text,p_sha256 text,
  p_document_type text,p_pay_period date,p_validation_status text
) returns boolean
language sql stable security definer set search_path=''
as $function$
  select exists(
    select 1 from public.kyc_documents d
    where d.id=p_document_id and d.user_id=p_user_id
      and d.document_type=p_document_type and d.pay_period is not distinct from p_pay_period
      and d.validation_status=p_validation_status and d.storage_path like p_user_id::text||'/%'
      and p_validation_status in ('VALID','PENDING')
      and (
        (d.storage_provider='supabase' and exists(
          select 1 from storage.objects o
          join private.marketplace_storage_scans s on s.object_id=o.id
          where o.id=p_object_id and o.bucket_id='kyc-documents'
            and o.name=d.storage_path and o.version=p_version
            and s.object_version=o.version and s.sha256=p_sha256 and s.verdict='clean'
        ))
        or
        (d.storage_provider='cloudflare_r2'
          and d.storage_bucket='riverbanc-marketplace-documents-primary'
          and d.storage_version=p_version and d.storage_etag=p_version
          and p_object_id=d.id and exists(
            select 1 from private.marketplace_kyc_r2_upload_objects r
            join private.marketplace_storage_scans s on s.object_id=d.id
            where r.user_id=d.user_id and r.object_key=d.storage_path
              and r.document_id=d.id and r.status='linked' and r.etag=p_version
              and r.sha256=p_sha256 and r.byte_length between 1 and 5242880
              and s.object_version=p_version and s.sha256=p_sha256 and s.verdict='clean'
          ))
      )
  );
$function$;
revoke all on function private.financial_assessment_evidence_source_matches(uuid,uuid,uuid,text,text,text,date,text) from public,anon,authenticated;
grant execute on function private.financial_assessment_evidence_source_matches(uuid,uuid,uuid,text,text,text,date,text) to service_role;

create or replace function private.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare source_context jsonb; h public.application_handoffs%rowtype; grant_id uuid;
  issued_at timestamptz:=clock_timestamp(); item jsonb; item_count integer:=0;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Trusted service required' using errcode='42501'; end if;
  if p_handoff_id is null or p_request_id is null or p_access_channel is null or p_access_channel not in ('portal','api')
    or p_lender_name is null or length(btrim(p_lender_name)) not between 2 and 160
    or p_source_fingerprint is null or p_source_fingerprint !~ '^[a-f0-9]{64}$'
    or p_items is null or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items)<>7
  then raise exception 'Invalid document-sharing request' using errcode='22023'; end if;

  source_context:=private.marketplace_kyc_release_context(p_handoff_id,p_lender_name,p_request_id);
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents')<>7 then raise exception 'Source authorization changed' using errcode='42501'; end if;
  select * into h from public.application_handoffs where id=p_handoff_id and lender_name=p_lender_name for share;
  if not found or h.authorized_at is null or coalesce(h.authorization_version,'')=''
    or coalesce(h.authorization_signature,'')='' then raise exception 'Signed handoff required' using errcode='42501'; end if;

  for item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(item) is distinct from 'object'
      or coalesce(item->>'document_id','') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_id','') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','')=''
      or coalesce(item->>'sha256','') !~ '^[a-f0-9]{64}$'
      or coalesce(item->>'size_bytes','') !~ '^[0-9]+$'
      or coalesce(item->>'owner_id','')<>h.user_id::text then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;
    if not exists(
      select 1 from public.kyc_documents d
      left join storage.objects o on o.id=(item->>'storage_object_id')::uuid
        and o.bucket_id='kyc-documents' and o.name=d.storage_path
      left join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      left join private.marketplace_storage_scans s
        on s.object_id=case when d.storage_provider='cloudflare_r2' then d.id else o.id end
      where d.id=(item->>'document_id')::uuid and d.user_id=h.user_id and d.validation_status='VALID'
        and d.document_type=item->>'document_type'
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((item->>'size_bytes')::bigint,0) between 1 and 5242880
        and (
          (coalesce(d.storage_provider,'supabase')='supabase'
            and item->>'storage_provider'='supabase' and item->>'storage_bucket'='kyc-documents'
            and o.id=(item->>'storage_object_id')::uuid and o.version=item->>'storage_object_version'
            and coalesce((o.metadata->>'size')::bigint,0)=(item->>'size_bytes')::bigint)
          or
          (d.storage_provider='cloudflare_r2' and item->>'storage_provider'='cloudflare_r2'
            and item->>'storage_bucket'='riverbanc-marketplace-documents-primary'
            and (item->>'storage_object_id')::uuid=d.id
            and d.storage_version=item->>'storage_object_version' and d.storage_etag=d.storage_version
            and r.status='linked' and r.etag=d.storage_version and r.sha256=item->>'sha256'
            and r.byte_length=(item->>'size_bytes')::bigint)
        )
        and s.verdict='clean' and s.object_version=item->>'storage_object_version' and s.sha256=item->>'sha256'
    ) then raise exception 'Document version changed' using errcode='40001'; end if;
    item_count:=item_count+1;
  end loop;

  if item_count<>7
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items))<>7
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items))<>7 then
    raise exception 'Incomplete document set' using errcode='22023';
  end if;

  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values(p_handoff_id,p_lender_name,p_access_channel,p_request_id,h.authorization_version,
    h.authorized_at,p_source_fingerprint,'active',issued_at,issued_at+interval '10 minutes') returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,document_type,pay_period,size_bytes
  ) select grant_id,(value->>'document_id')::uuid,(value->>'storage_object_id')::uuid,
    value->>'storage_object_version',value->>'sha256',value->>'document_type',
    nullif(value->>'pay_period','')::date,(value->>'size_bytes')::bigint
    from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values(grant_id,'grant_issued',p_access_channel,'marketplace_service','marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',7));
  return jsonb_build_object('grant_id',grant_id,'access_channel',p_access_channel,'issued_at',issued_at,
    'expires_at',issued_at+interval '10 minutes','source_fingerprint',p_source_fingerprint);
end
$function$;
revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb) to service_role;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare g private.marketplace_document_share_grants%rowtype; source_context jsonb;
  total_items integer; current_items integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Trusted service required' using errcode='42501'; end if;
  select * into g from private.marketplace_document_share_grants where id=p_grant_id for share;
  if not found or g.status<>'active' or g.expires_at<=clock_timestamp() or g.access_channel is distinct from p_access_channel
  then raise exception 'Grant unavailable' using errcode='42501'; end if;
  source_context:=private.marketplace_kyc_release_context(g.handoff_id,g.lender_name,null);
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint
    or jsonb_array_length(source_context->'documents')<>7 then raise exception 'Source authorization changed' using errcode='42501'; end if;
  select count(*) into total_items from private.marketplace_document_share_items where grant_id=g.id;
  select count(*) into current_items
  from private.marketplace_document_share_items i
  join public.kyc_documents d on d.id=i.document_id
  left join storage.objects o on o.id=i.storage_object_id and o.bucket_id='kyc-documents' and o.name=d.storage_path
  left join private.marketplace_kyc_r2_upload_objects r on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
  left join private.marketplace_storage_scans s on s.object_id=
    case when d.storage_provider='cloudflare_r2' then d.id else o.id end
  where i.grant_id=g.id and d.user_id=(select user_id from public.application_handoffs where id=g.handoff_id)
    and d.validation_status='VALID'
    and s.verdict='clean' and s.object_version=i.storage_object_version and s.sha256=i.sha256
    and (
      (coalesce(d.storage_provider,'supabase')='supabase' and o.id=i.storage_object_id
        and o.version=i.storage_object_version and coalesce((o.metadata->>'size')::bigint,0)=i.size_bytes)
      or
      (d.storage_provider='cloudflare_r2' and i.storage_object_id=d.id
        and d.storage_bucket='riverbanc-marketplace-documents-primary'
        and d.storage_version=i.storage_object_version and d.storage_etag=d.storage_version
        and r.status='linked' and r.etag=d.storage_version and r.sha256=i.sha256 and r.byte_length=i.size_bytes)
    );
  if total_items<>7 or current_items<>total_items then raise exception 'Document inventory changed' using errcode='40001'; end if;
  return jsonb_build_object('grant_id',g.id,'handoff_id',g.handoff_id,'lender_name',g.lender_name,
    'access_channel',g.access_channel,'expires_at',g.expires_at,'source_fingerprint',g.source_fingerprint,
    'document_count',total_items);
end
$function$;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text) from public,anon,authenticated;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text) to service_role;

create or replace function public.marketplace_kyc_r2_scan_ready(
  p_document_id uuid,p_user_id uuid,p_storage_path text,p_sha256 text,p_byte_length bigint,p_etag text
) returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role' and exists(
    select 1 from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    join private.marketplace_storage_scans s on s.object_id=d.id
    where d.id=p_document_id and d.user_id=p_user_id and d.storage_provider='supabase'
      and d.storage_path=p_storage_path
      and r.status='uploaded' and r.etag=p_etag and r.sha256=p_sha256 and r.byte_length=p_byte_length
      and s.object_version=p_etag and s.sha256=p_sha256 and s.verdict='clean'
      and s.definitions_at>=clock_timestamp()-interval '48 hours'
  );
$function$;
revoke all on function public.marketplace_kyc_r2_scan_ready(uuid,uuid,text,text,bigint,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_scan_ready(uuid,uuid,text,text,bigint,text) to service_role;

create or replace function private.payslip_forensics_current_source(
  p_document_id uuid,p_storage_path text
) returns jsonb
language sql stable security definer set search_path=''
as $function$
  select source_record
  from (
    select jsonb_build_object(
      'id',o.id,'document_id',d.id,'owner_id',d.user_id,'path',d.storage_path,
      'provider','supabase','bucket','kyc-documents','version',o.version,
      'size',coalesce((o.metadata->>'size')::bigint,0),'sha256',s.sha256
    ) as source_record
    from public.kyc_documents d
    join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
    join private.marketplace_storage_scans s on s.object_id=o.id
    where d.id=p_document_id and d.document_type='PAYSLIP' and d.storage_path=p_storage_path
      and coalesce(d.storage_provider,'supabase')='supabase'
      and split_part(d.storage_path,'/',1)=d.user_id::text
      and coalesce((o.metadata->>'size')::bigint,0) between 1 and 5242880
      and s.object_version=o.version and s.verdict='clean'
      and s.sha256 ~ '^[0-9a-f]{64}$'
      and s.definitions_at>=clock_timestamp()-interval '48 hours'
      and s.definitions_at<=clock_timestamp()+interval '5 minutes'
    union all
    select jsonb_build_object(
      'id',d.id,'document_id',d.id,'owner_id',d.user_id,'path',d.storage_path,
      'provider','cloudflare_r2','bucket',d.storage_bucket,'version',d.storage_version,
      'size',r.byte_length,'sha256',r.sha256
    ) as source_record
    from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    join private.marketplace_storage_scans s on s.object_id=d.id
    where d.id=p_document_id and d.document_type='PAYSLIP' and d.storage_path=p_storage_path
      and d.storage_provider='cloudflare_r2'
      and d.storage_bucket='riverbanc-marketplace-documents-primary'
      and split_part(d.storage_path,'/',1)=d.user_id::text
      and d.storage_version=d.storage_etag and d.storage_version=r.etag
      and r.status='linked' and r.byte_length between 1 and 5242880
      and r.sha256 ~ '^[0-9a-f]{64}$'
      and s.object_version=d.storage_version and s.sha256=r.sha256 and s.verdict='clean'
      and s.definitions_at>=clock_timestamp()-interval '48 hours'
      and s.definitions_at<=clock_timestamp()+interval '5 minutes'
  ) sources
  limit 1;
$function$;
revoke all on function private.payslip_forensics_current_source(uuid,text) from public,anon,authenticated;
grant execute on function private.payslip_forensics_current_source(uuid,text) to service_role;

create or replace function public.payslip_forensics_worker(
  p_action text,p_job_id uuid default null,p_lease uuid default null,p_result jsonb default null
) returns jsonb
language plpgsql security definer set search_path=''
as $function$
declare
  j private.payslip_forensics_jobs;
  source jsonb;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Worker only' using errcode='42501';
  end if;
  if p_action='claim' then
    update private.payslip_forensics_jobs
    set status='error',lease=null,lease_until=null
    where status='processing' and lease_until<now() and attempts>=3;

    select candidate.* into j
    from private.payslip_forensics_jobs candidate
    where (candidate.status='pending'
      or (candidate.status='processing' and candidate.lease_until<now() and candidate.attempts<3))
      and private.payslip_forensics_current_source(candidate.document_id,candidate.storage_path) is not null
    order by candidate.created_at
    for update skip locked
    limit 1;
    if not found then return null; end if;

    source:=private.payslip_forensics_current_source(j.document_id,j.storage_path);
    if source is null then return null; end if;
    update private.payslip_forensics_jobs
    set status='processing',attempts=attempts+1,lease=gen_random_uuid(),
      lease_until=now()+interval '10 minutes',
      source_id=(source->>'id')::uuid,source_version=source->>'version'
    where id=j.id
    returning * into j;
    return jsonb_build_object('id',j.id,'lease',j.lease);
  end if;

  select * into j from private.payslip_forensics_jobs
  where id=p_job_id and lease=p_lease and status='processing' and lease_until>now()
  for update;
  if not found then raise exception 'Lease unavailable'; end if;

  source:=private.payslip_forensics_current_source(j.document_id,j.storage_path);
  if source is null or (source->>'id')::uuid is distinct from j.source_id
    or source->>'version' is distinct from j.source_version then
    raise exception 'Source changed' using errcode='40001';
  end if;

  if p_action='read' then
    return source;
  elsif p_action='complete' then
    if p_result is null
      or coalesce(p_result->>'status','') not in ('review_required','no_indicators_detected','error')
      or coalesce(p_result->>'sha256','') !~ '^[0-9a-f]{64}$'
      or p_result->>'sha256' is distinct from source->>'sha256'
      or coalesce(p_result->'authenticity_verified','null'::jsonb)<>'false'::jsonb
      or jsonb_typeof(p_result->'findings') is distinct from 'array'
      or jsonb_array_length(p_result->'findings')>100
      or octet_length(p_result::text)>32768 then
      raise exception 'Invalid result' using errcode='22023';
    end if;
    update private.payslip_forensics_jobs
    set status=p_result->>'status',sha256=p_result->>'sha256',result=p_result,
      checked_at=now(),lease=null,lease_until=null
    where id=j.id;
    return jsonb_build_object('recorded',true);
  end if;
  raise exception 'Invalid action' using errcode='22023';
end;
$function$;
revoke all on function public.payslip_forensics_worker(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.payslip_forensics_worker(text,uuid,uuid,jsonb) to service_role;

create or replace function public.get_payslip_forensics(p_document_id uuid)
returns jsonb
language plpgsql security definer set search_path=''
as $function$
declare
  j private.payslip_forensics_jobs;
  d public.kyc_documents;
  source jsonb;
begin
  perform private.require_interactive_session();
  if not(private.has_role('admin') or private.has_role('super_admin')) then
    raise exception 'Staff review required' using errcode='42501';
  end if;
  select * into d from public.kyc_documents where id=p_document_id and document_type='PAYSLIP';
  if not found then raise exception 'Payslip unavailable'; end if;
  select * into j from private.payslip_forensics_jobs
    where document_id=d.id and storage_path=d.storage_path;
  if not found then return jsonb_build_object('status','not_checked'); end if;
  source:=private.payslip_forensics_current_source(d.id,d.storage_path);
  if j.source_id is not null and (source is null
    or (source->>'id')::uuid is distinct from j.source_id
    or source->>'version' is distinct from j.source_version) then
    return jsonb_build_object('status','stale','checked_at',j.checked_at);
  end if;
  return jsonb_build_object('status',j.status,'checked_at',j.checked_at,'result',j.result);
end;
$function$;
revoke all on function public.get_payslip_forensics(uuid) from public,anon;
grant execute on function public.get_payslip_forensics(uuid) to authenticated;

create or replace function private.marketplace_kyc_r2_source_is_superseded(
  p_bucket_id text,p_object_name text
) returns boolean
language sql stable security definer set search_path=''
as $function$
  select p_bucket_id='kyc-documents' and exists(
    select 1 from public.kyc_documents d
    where d.storage_path=p_object_name and d.storage_provider='cloudflare_r2'
  );
$function$;
revoke all on function private.marketplace_kyc_r2_source_is_superseded(text,text) from public,anon;
grant execute on function private.marketplace_kyc_r2_source_is_superseded(text,text) to authenticated;

alter policy "marketplace_sensitive_storage_read_scope" on storage.objects
using (
  (bucket_id <> all (array['kyc-documents','payslips','payment-receipts']::text[]))
  or (
    (
      split_part(name,'/',1)=(select auth.uid())::text
      or (
        coalesce(auth.jwt()->>'aal','')='aal2'
        and (
          private.has_role(auth.uid(),'admin'::app_role)
          or private.has_role(auth.uid(),'super_admin'::app_role)
          or private.has_role(auth.uid(),'super_user'::app_role)
          or private.has_role(auth.uid(),'compliance_team'::app_role)
          or (
            bucket_id=any(array['kyc-documents','payslips']::text[])
            and private.has_role(auth.uid(),'data_entry_team'::app_role)
          )
        )
      )
    )
    and not private.marketplace_kyc_r2_source_is_superseded(bucket_id,name)
  )
);

alter policy "marketplace_sensitive_storage_scan_quarantine" on storage.objects
using (
  (bucket_id <> all (array['kyc-documents','payslips','payment-receipts']::text[]))
  or (
    private.marketplace_storage_scan_allows_read(id,version)
    and not private.marketplace_kyc_r2_source_is_superseded(bucket_id,name)
  )
);

revoke all on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_verify(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_authorize_verify(uuid,uuid,text,text) to service_role;
revoke all on function public.marketplace_kyc_r2_authorize_scan_read(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_authorize_scan_read(uuid,uuid,text,text) to service_role;
revoke all on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_cancel_upload(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_document_scan_allows_read(uuid,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) to service_role;
grant execute on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_cancel_upload(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) to service_role;
grant execute on function public.marketplace_kyc_document_scan_allows_read(uuid,text) to service_role;

grant execute on function private.marketplace_kyc_r2_path_valid(uuid,text,text,text) to service_role;
grant execute on function private.kyc_document_storage_object_exists(uuid,text) to service_role;
))
      or (p_document_side='BACK' and p_object_key ~ ('^'||p_user_id::text||'/nrc-back-[0-9]{13}\.(pdf|png|jpe?g)
    when 'GOV_ID' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/gov-id-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'PAYSLIP' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/payslip-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'INTRODUCTORY_LETTER' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/introductory-letter-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'BANK_STATEMENT' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    else false end;
$function$;

create or replace function private.kyc_document_storage_object_exists(p_user_id uuid,p_object_key text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select exists(
    select 1 from storage.objects o
    where o.bucket_id='kyc-documents' and o.name=p_object_key
  ) or exists(
    select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_object_key
      and r.status in ('uploaded','linked') and r.etag is not null
  );
$function$;
revoke all on function private.kyc_document_storage_object_exists(uuid,text) from public,anon,authenticated;

create or replace function public.marketplace_kyc_r2_reserve_upload(
  p_user_id uuid,p_object_key text,p_document_type text,p_document_side text,
  p_pay_period date,p_content_type text,p_byte_length bigint,p_sha256 text,
  p_document_id uuid default null,p_migration boolean default false
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_user_id is null or p_object_key is null
    or not private.marketplace_kyc_r2_path_valid(p_user_id,p_document_type,p_document_side,p_object_key)
    or p_content_type not in ('application/pdf','image/jpeg','image/png')
    or p_byte_length is null or p_byte_length not between 1 and 5242880
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
    or (p_document_type='PAYSLIP' and (p_pay_period is null or p_pay_period<>date_trunc('month',p_pay_period)::date))
    or (p_document_type<>'PAYSLIP' and p_pay_period is not null) then
    raise exception 'Invalid marketplace KYC upload metadata' using errcode='22023';
  end if;
  if not exists(select 1 from auth.users u where u.id=p_user_id) then
    raise exception 'KYC document owner does not exist' using errcode='23503';
  end if;
  if p_migration then
    if p_document_id is null then raise exception 'Migration document identity required' using errcode='22023'; end if;
    select * into v_doc from public.kyc_documents d
      where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_object_key
        and d.document_type=p_document_type and d.storage_provider='supabase'
        and (d.pay_period is not distinct from p_pay_period)
      for update;
    if not found then raise exception 'Migration source no longer matches the registered KYC document' using errcode='40001'; end if;
  else
    if p_document_id is not null then raise exception 'Document IDs are accepted only for controlled migration' using errcode='22023'; end if;
    if exists(select 1 from public.kyc_documents d where d.storage_path=p_object_key) then
      raise exception 'KYC storage path is already registered' using errcode='23505';
    end if;
  end if;
  insert into private.marketplace_kyc_r2_upload_objects(
    user_id,object_key,document_type,document_side,pay_period,content_type,byte_length,sha256,
    status,document_id
  ) values (
    p_user_id,p_object_key,p_document_type,p_document_side,p_pay_period,p_content_type,p_byte_length,p_sha256,
    'reserved',p_document_id
  )
  on conflict(user_id,object_key) do update set
    document_type=excluded.document_type,document_side=excluded.document_side,
    pay_period=excluded.pay_period,content_type=excluded.content_type,
    byte_length=excluded.byte_length,sha256=excluded.sha256,
    status='reserved',document_id=coalesce(private.marketplace_kyc_r2_upload_objects.document_id,excluded.document_id),
    etag=null,uploaded_at=null
  where private.marketplace_kyc_r2_upload_objects.status<>'linked'
    and private.marketplace_kyc_r2_upload_objects.sha256=excluded.sha256
    and private.marketplace_kyc_r2_upload_objects.byte_length=excluded.byte_length
    and private.marketplace_kyc_r2_upload_objects.document_id is not distinct from excluded.document_id;
  if not found then raise exception 'KYC R2 path is already reserved for different content' using errcode='23505'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_register_upload(
  p_user_id uuid,p_object_key text,p_content_type text,p_byte_length bigint,p_sha256 text,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_etag is null or length(p_etag)<1 or length(p_etag)>128 then
    raise exception 'Invalid R2 object version' using errcode='22023';
  end if;
  update private.marketplace_kyc_r2_upload_objects
  set etag=p_etag,status='uploaded',uploaded_at=coalesce(uploaded_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_object_key
    and content_type=p_content_type and byte_length=p_byte_length and sha256=p_sha256
    and status in ('reserved','uploaded')
    and (etag is null or etag=p_etag);
  if not found then raise exception 'KYC R2 upload reservation mismatch' using errcode='40001'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_authorize_read(
  p_document_id uuid,p_user_id uuid,p_object_key text,p_version text
) returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role' and exists(
    select 1 from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    where d.id=p_document_id and d.user_id=p_user_id
      and d.storage_provider='cloudflare_r2'
      and d.storage_bucket='riverbanc-marketplace-documents-primary'
      and d.storage_path=p_object_key
      and d.storage_version=p_version and d.storage_etag=p_version
      and r.status='linked' and r.etag=p_version
  );
$function$;

create or replace function public.marketplace_kyc_r2_authorize_orphan_delete(
  p_user_id uuid,p_object_key text
) returns table(authorized boolean,is_linked boolean)
language sql stable security definer set search_path=''
as $function$
  select
    (auth.jwt()->>'role')='service_role'
      and r.status='uploaded' and r.document_id is null
      and not exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key),
    exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key)
  from private.marketplace_kyc_r2_upload_objects r
  where r.user_id=p_user_id and r.object_key=p_object_key;
$function$;

create or replace function public.marketplace_kyc_r2_cancel_upload(p_user_id uuid,p_object_key text)
returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key) then
    raise exception 'Registered KYC objects cannot be cancelled' using errcode='42501';
  end if;
  delete from private.marketplace_kyc_r2_upload_objects
    where user_id=p_user_id and object_key=p_object_key and status in ('reserved','uploaded') and document_id is null;
  return found;
end;
$function$;

create or replace function public.marketplace_kyc_r2_commit_migration(
  p_document_id uuid,p_user_id uuid,p_storage_path text,p_sha256 text,p_byte_length bigint,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC migration service required' using errcode='42501';
  end if;
  perform set_config('riverbanc.marketplace_kyc_r2_migration','on',true);
  select * into v_doc from public.kyc_documents d
    where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_storage_path
      and d.storage_provider='supabase'
    for update;
  if not found then
    return exists(select 1 from public.kyc_documents d where d.id=p_document_id
      and d.storage_provider='cloudflare_r2' and d.storage_version=p_etag and d.storage_etag=p_etag);
  end if;
  if not exists(select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_storage_path and r.document_id=p_document_id
      and r.status='uploaded' and r.etag=p_etag and r.sha256=p_sha256 and r.byte_length=p_byte_length) then
    raise exception 'R2 readback evidence does not match KYC source' using errcode='40001';
  end if;
  update public.kyc_documents
  set storage_provider='cloudflare_r2',
      storage_bucket='riverbanc-marketplace-documents-primary',
      storage_version=p_etag,
      storage_etag=p_etag,
      updated_at=now()
  where id=p_document_id and storage_provider='supabase';
  update private.marketplace_kyc_r2_upload_objects
  set status='linked',linked_at=coalesce(linked_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_storage_path and document_id=p_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(null,'system','marketplace_kyc_r2_migrated',p_document_id::text,'kyc_documents',
    jsonb_build_object('storage_provider','cloudflare_r2','storage_bucket','riverbanc-marketplace-documents-primary',
      'storage_version',p_etag,'sha256',p_sha256,'byte_length',p_byte_length));
  return true;
end;
$function$;

create or replace function private.attach_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
declare r private.marketplace_kyc_r2_upload_objects;
begin
  select * into r from private.marketplace_kyc_r2_upload_objects
  where user_id=new.user_id and object_key=new.storage_path and status='uploaded'
    and etag is not null and document_id is null
    and document_type=new.document_type
    and document_side is not distinct from new.document_side
    and pay_period is not distinct from new.pay_period
  for update;
  if found then
    new.storage_provider:='cloudflare_r2';
    new.storage_bucket:='riverbanc-marketplace-documents-primary';
    new.storage_version:=r.etag;
    new.storage_etag:=r.etag;
  elsif new.storage_provider='cloudflare_r2' then
    raise exception 'R2 KYC document has no verified upload registration' using errcode='42501';
  end if;
  return new;
end;
$function$;

create or replace function private.link_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if new.storage_provider='cloudflare_r2' then
    update private.marketplace_kyc_r2_upload_objects
      set status='linked',document_id=new.id,linked_at=clock_timestamp()
    where user_id=new.user_id and object_key=new.storage_path
      and status='uploaded' and etag=new.storage_version and document_id is null;
    if not found then raise exception 'R2 KYC registry link failed' using errcode='40001'; end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_attach_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_attach_marketplace_kyc_r2_metadata
before insert on public.kyc_documents
for each row execute function private.attach_marketplace_kyc_r2_metadata();

drop trigger if exists trg_link_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_link_marketplace_kyc_r2_metadata
after insert on public.kyc_documents
for each row execute function private.link_marketplace_kyc_r2_metadata();

create or replace function private.enqueue_financial_analysis()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if current_setting('riverbanc.marketplace_kyc_r2_migration',true)='on' then return new; end if;
  insert into private.financial_analysis_jobs(user_id) values(new.user_id)
  on conflict(user_id) do update set generation=financial_analysis_jobs.generation+1,state='pending',
    requested_at=now(),next_attempt_at=now(),last_error=null,lease_token=null;
  return new;
end;
$function$;

-- KYC submit/upload RPCs now accept either a real Supabase object or a completed
-- owner-scoped R2 upload registration. The exact existing workflow logic remains.
create or replace function public.record_manual_bank_statement(_user_id uuid,_storage_path text)
returns void
language plpgsql security definer set search_path=''
as $function$
declare v_document_id uuid;
begin
  perform public.require_manual_bank_statement_target(_user_id);
  if _storage_path is null
    or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    or not private.kyc_document_storage_object_exists(_user_id,_storage_path)
    or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
    raise exception 'Bank statement is missing or assigned to the wrong customer';
  end if;
  update public.kyc_documents
    set validation_status='REJECTED',rejection_reason='Superseded by a newer admin upload',updated_at=now()
    where user_id=_user_id and document_type in ('BANK_STATEMENT','GOV_ID') and validation_status<>'REJECTED';
  insert into public.kyc_documents(user_id,document_type,storage_path,validation_status,uploaded_by,intake_source)
    values(_user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'manual_admin_upload')
    returning id into v_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(auth.uid(),case when private.has_role('super_admin') then 'super_admin' else 'admin' end,
      'manual_bank_statement_uploaded',v_document_id::text,'kyc_documents',
      jsonb_build_object('document_type','BANK_STATEMENT','target_user_id',_user_id,'source','admin_manual'));
end;
$function$;

-- Patch exact live function bodies rather than copying/redefining their complete
-- business rules. Refuse to apply if the expected source checks drift.
do $migration$
declare v_oid oid; v_old text; v_new text; v_definition text; v_updated text;
begin
  v_oid:=to_regprocedure('private.submit_kyc_verification(jsonb,jsonb)');
  if v_oid is null then raise exception 'Borrower KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='and exists(select 1 from storage.objects o where o.bucket_id=''kyc-documents'' and o.name=d.storage_path)';
  v_new:='and private.kyc_document_storage_object_exists(d.user_id,d.storage_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower bank statement storage check drifted'; end if;
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(v_user,v_path)';
  v_updated:=replace(v_updated,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower document storage check drifted'; end if;
  execute v_updated;

  v_oid:=to_regprocedure('public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb)');
  if v_oid is null then raise exception 'Assisted KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(_user_id,v_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Assisted KYC storage check drifted'; end if;
  execute v_updated;
end;
$migration$;

create or replace function private.marketplace_security_source_page(p_after uuid,p_before timestamptz)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_before is null or p_before>clock_timestamp()+interval '5 minutes' then raise exception 'Invalid snapshot time' using errcode='22023'; end if;
  select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) into result
  from (
    select id,bucket_id,name,version,updated_at,metadata from (
      select o.id,o.bucket_id,o.name,o.version,o.updated_at,o.metadata,o.created_at
      from storage.objects o
      where o.bucket_id in ('kyc-documents','payslips','payment-receipts')
        and o.created_at<=p_before and (p_after is null or o.id>p_after)
      union all
      select d.id,d.storage_bucket as bucket_id,d.storage_path as name,d.storage_version as version,
        d.updated_at,jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id) as metadata,d.created_at
      from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.storage_provider='cloudflare_r2'
        and r.status='linked' and r.etag=d.storage_version
        and d.created_at<=p_before and (p_after is null or d.id>p_after)
    ) sources order by id limit 100
  ) q;
  return result;
end;
$function$;

create or replace function private.marketplace_security_source_object(p_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  select jsonb_build_object('id',o.id,'bucket_id',o.bucket_id,'name',o.name,'version',o.version,'metadata',o.metadata)
    into result from storage.objects o where o.id=p_id and o.bucket_id in ('kyc-documents','payslips','payment-receipts');
  if result is not null then return result; end if;
  select jsonb_build_object('id',d.id,'bucket_id',d.storage_bucket,'name',d.storage_path,'version',d.storage_version,
    'metadata',jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id,
      'document_type',d.document_type,'storage_provider','cloudflare_r2'))
    into result
  from public.kyc_documents d
  join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
  where d.id=p_id and d.storage_provider='cloudflare_r2'
    and r.status='linked' and r.etag=d.storage_version;
  return result;
end;
$function$;

create or replace function private.record_marketplace_storage_scan(
 p_id uuid,p_version text,p_sha256 text,p_verdict text,p_engine text,p_definitions_at timestamptz
) returns void
language plpgsql security definer set search_path=''
as $function$
declare applied_verdict text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_verdict is null or p_verdict not in ('clean','infected','error') or p_engine is null or length(p_engine) not between 5 and 160
    or (p_verdict<>'error' and (p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'))
    or p_definitions_at is null or p_definitions_at<clock_timestamp()-interval '48 hours' or p_definitions_at>clock_timestamp()+interval '5 minutes' then
    raise exception 'Invalid or stale scan evidence' using errcode='22023';
  end if;
  perform 1 from storage.objects where id=p_id and version=p_version
    and bucket_id in ('kyc-documents','payslips','payment-receipts') for share;
  if not found then
    perform 1 from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.id=p_id and d.storage_provider='cloudflare_r2'
        and d.storage_bucket='riverbanc-marketplace-documents-primary'
        and d.storage_version=p_version and r.etag=p_version and r.status='linked'
        for share of d,r;
    if not found then raise exception 'Source version changed' using errcode='40001'; end if;
  end if;
  insert into private.marketplace_storage_scans as current_scan(object_id,object_version,sha256,verdict,engine_version,definitions_at)
    values(p_id,p_version,p_sha256,p_verdict,p_engine,p_definitions_at)
    on conflict(object_id) do update set object_version=excluded.object_version,sha256=excluded.sha256,
      verdict=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 then 'infected' else excluded.verdict end,
      engine_version=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.engine_version else excluded.engine_version end,
      definitions_at=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.definitions_at else excluded.definitions_at end,
      scanned_at=clock_timestamp()
    where (current_scan.object_version is distinct from excluded.object_version or current_scan.sha256 is null or current_scan.sha256=excluded.sha256)
      and (current_scan.object_version is distinct from excluded.object_version or excluded.definitions_at>=current_scan.definitions_at)
    returning verdict into applied_verdict;
  if not found then raise exception 'Out-of-order or inconsistent scan evidence' using errcode='40001'; end if;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(null,'system','storage_scan_recorded',p_id::text,'marketplace_documents',
      jsonb_build_object('verdict',applied_verdict,'reported_verdict',p_verdict,'sha256',p_sha256,'version',p_version));
end;
$function$;

create or replace function public.marketplace_kyc_document_scan_allows_read(p_document_id uuid,p_version text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role'
    and exists(select 1 from public.kyc_documents d
      where d.id=p_document_id and d.storage_version=p_version
        and private.marketplace_storage_scan_allows_read(p_document_id,p_version));
$function$;

revoke all on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_cancel_upload(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_document_scan_allows_read(uuid,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) to service_role;
grant execute on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_cancel_upload(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) to service_role;
grant execute on function public.marketplace_kyc_document_scan_allows_read(uuid,text) to service_role;

grant execute on function private.marketplace_kyc_r2_path_valid(uuid,text,text,text) to service_role;
grant execute on function private.kyc_document_storage_object_exists(uuid,text) to service_role;
))
      or (p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/nrc-[0-9]{13}\.(pdf|png|jpe?g)
    when 'GOV_ID' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/gov-id-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'PAYSLIP' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/payslip-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'INTRODUCTORY_LETTER' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/introductory-letter-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'BANK_STATEMENT' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    else false end;
$function$;

create or replace function private.kyc_document_storage_object_exists(p_user_id uuid,p_object_key text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select exists(
    select 1 from storage.objects o
    where o.bucket_id='kyc-documents' and o.name=p_object_key
  ) or exists(
    select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_object_key
      and r.status in ('uploaded','linked') and r.etag is not null
  );
$function$;
revoke all on function private.kyc_document_storage_object_exists(uuid,text) from public,anon,authenticated;

create or replace function public.marketplace_kyc_r2_reserve_upload(
  p_user_id uuid,p_object_key text,p_document_type text,p_document_side text,
  p_pay_period date,p_content_type text,p_byte_length bigint,p_sha256 text,
  p_document_id uuid default null,p_migration boolean default false
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_user_id is null or p_object_key is null
    or not private.marketplace_kyc_r2_path_valid(p_user_id,p_document_type,p_document_side,p_object_key)
    or p_content_type not in ('application/pdf','image/jpeg','image/png')
    or p_byte_length is null or p_byte_length not between 1 and 5242880
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
    or (p_document_type='PAYSLIP' and (p_pay_period is null or p_pay_period<>date_trunc('month',p_pay_period)::date))
    or (p_document_type<>'PAYSLIP' and p_pay_period is not null) then
    raise exception 'Invalid marketplace KYC upload metadata' using errcode='22023';
  end if;
  if not exists(select 1 from auth.users u where u.id=p_user_id) then
    raise exception 'KYC document owner does not exist' using errcode='23503';
  end if;
  if p_migration then
    if p_document_id is null then raise exception 'Migration document identity required' using errcode='22023'; end if;
    select * into v_doc from public.kyc_documents d
      where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_object_key
        and d.document_type=p_document_type and d.storage_provider='supabase'
        and (d.pay_period is not distinct from p_pay_period)
      for update;
    if not found then raise exception 'Migration source no longer matches the registered KYC document' using errcode='40001'; end if;
  else
    if p_document_id is not null then raise exception 'Document IDs are accepted only for controlled migration' using errcode='22023'; end if;
    if exists(select 1 from public.kyc_documents d where d.storage_path=p_object_key) then
      raise exception 'KYC storage path is already registered' using errcode='23505';
    end if;
  end if;
  insert into private.marketplace_kyc_r2_upload_objects(
    user_id,object_key,document_type,document_side,pay_period,content_type,byte_length,sha256,
    status,document_id
  ) values (
    p_user_id,p_object_key,p_document_type,p_document_side,p_pay_period,p_content_type,p_byte_length,p_sha256,
    'reserved',p_document_id
  )
  on conflict(user_id,object_key) do update set
    document_type=excluded.document_type,document_side=excluded.document_side,
    pay_period=excluded.pay_period,content_type=excluded.content_type,
    byte_length=excluded.byte_length,sha256=excluded.sha256,
    status='reserved',document_id=coalesce(private.marketplace_kyc_r2_upload_objects.document_id,excluded.document_id),
    etag=null,uploaded_at=null
  where private.marketplace_kyc_r2_upload_objects.status<>'linked'
    and private.marketplace_kyc_r2_upload_objects.sha256=excluded.sha256
    and private.marketplace_kyc_r2_upload_objects.byte_length=excluded.byte_length
    and private.marketplace_kyc_r2_upload_objects.document_id is not distinct from excluded.document_id;
  if not found then raise exception 'KYC R2 path is already reserved for different content' using errcode='23505'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_register_upload(
  p_user_id uuid,p_object_key text,p_content_type text,p_byte_length bigint,p_sha256 text,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_etag is null or length(p_etag)<1 or length(p_etag)>128 then
    raise exception 'Invalid R2 object version' using errcode='22023';
  end if;
  update private.marketplace_kyc_r2_upload_objects
  set etag=p_etag,status='uploaded',uploaded_at=coalesce(uploaded_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_object_key
    and content_type=p_content_type and byte_length=p_byte_length and sha256=p_sha256
    and status in ('reserved','uploaded')
    and (etag is null or etag=p_etag);
  if not found then raise exception 'KYC R2 upload reservation mismatch' using errcode='40001'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_authorize_read(
  p_document_id uuid,p_user_id uuid,p_object_key text,p_version text
) returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role' and exists(
    select 1 from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    where d.id=p_document_id and d.user_id=p_user_id
      and d.storage_provider='cloudflare_r2'
      and d.storage_bucket='riverbanc-marketplace-documents-primary'
      and d.storage_path=p_object_key
      and d.storage_version=p_version and d.storage_etag=p_version
      and r.status='linked' and r.etag=p_version
  );
$function$;

create or replace function public.marketplace_kyc_r2_authorize_orphan_delete(
  p_user_id uuid,p_object_key text
) returns table(authorized boolean,is_linked boolean)
language sql stable security definer set search_path=''
as $function$
  select
    (auth.jwt()->>'role')='service_role'
      and r.status='uploaded' and r.document_id is null
      and not exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key),
    exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key)
  from private.marketplace_kyc_r2_upload_objects r
  where r.user_id=p_user_id and r.object_key=p_object_key;
$function$;

create or replace function public.marketplace_kyc_r2_cancel_upload(p_user_id uuid,p_object_key text)
returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key) then
    raise exception 'Registered KYC objects cannot be cancelled' using errcode='42501';
  end if;
  delete from private.marketplace_kyc_r2_upload_objects
    where user_id=p_user_id and object_key=p_object_key and status in ('reserved','uploaded') and document_id is null;
  return found;
end;
$function$;

create or replace function public.marketplace_kyc_r2_commit_migration(
  p_document_id uuid,p_user_id uuid,p_storage_path text,p_sha256 text,p_byte_length bigint,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC migration service required' using errcode='42501';
  end if;
  perform set_config('riverbanc.marketplace_kyc_r2_migration','on',true);
  select * into v_doc from public.kyc_documents d
    where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_storage_path
      and d.storage_provider='supabase'
    for update;
  if not found then
    return exists(select 1 from public.kyc_documents d where d.id=p_document_id
      and d.storage_provider='cloudflare_r2' and d.storage_version=p_etag and d.storage_etag=p_etag);
  end if;
  if not exists(select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_storage_path and r.document_id=p_document_id
      and r.status='uploaded' and r.etag=p_etag and r.sha256=p_sha256 and r.byte_length=p_byte_length) then
    raise exception 'R2 readback evidence does not match KYC source' using errcode='40001';
  end if;
  update public.kyc_documents
  set storage_provider='cloudflare_r2',
      storage_bucket='riverbanc-marketplace-documents-primary',
      storage_version=p_etag,
      storage_etag=p_etag,
      updated_at=now()
  where id=p_document_id and storage_provider='supabase';
  update private.marketplace_kyc_r2_upload_objects
  set status='linked',linked_at=coalesce(linked_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_storage_path and document_id=p_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(null,'system','marketplace_kyc_r2_migrated',p_document_id::text,'kyc_documents',
    jsonb_build_object('storage_provider','cloudflare_r2','storage_bucket','riverbanc-marketplace-documents-primary',
      'storage_version',p_etag,'sha256',p_sha256,'byte_length',p_byte_length));
  return true;
end;
$function$;

create or replace function private.attach_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
declare r private.marketplace_kyc_r2_upload_objects;
begin
  select * into r from private.marketplace_kyc_r2_upload_objects
  where user_id=new.user_id and object_key=new.storage_path and status='uploaded'
    and etag is not null and document_id is null
    and document_type=new.document_type
    and document_side is not distinct from new.document_side
    and pay_period is not distinct from new.pay_period
  for update;
  if found then
    new.storage_provider:='cloudflare_r2';
    new.storage_bucket:='riverbanc-marketplace-documents-primary';
    new.storage_version:=r.etag;
    new.storage_etag:=r.etag;
  elsif new.storage_provider='cloudflare_r2' then
    raise exception 'R2 KYC document has no verified upload registration' using errcode='42501';
  end if;
  return new;
end;
$function$;

create or replace function private.link_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if new.storage_provider='cloudflare_r2' then
    update private.marketplace_kyc_r2_upload_objects
      set status='linked',document_id=new.id,linked_at=clock_timestamp()
    where user_id=new.user_id and object_key=new.storage_path
      and status='uploaded' and etag=new.storage_version and document_id is null;
    if not found then raise exception 'R2 KYC registry link failed' using errcode='40001'; end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_attach_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_attach_marketplace_kyc_r2_metadata
before insert on public.kyc_documents
for each row execute function private.attach_marketplace_kyc_r2_metadata();

drop trigger if exists trg_link_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_link_marketplace_kyc_r2_metadata
after insert on public.kyc_documents
for each row execute function private.link_marketplace_kyc_r2_metadata();

create or replace function private.enqueue_financial_analysis()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if current_setting('riverbanc.marketplace_kyc_r2_migration',true)='on' then return new; end if;
  insert into private.financial_analysis_jobs(user_id) values(new.user_id)
  on conflict(user_id) do update set generation=financial_analysis_jobs.generation+1,state='pending',
    requested_at=now(),next_attempt_at=now(),last_error=null,lease_token=null;
  return new;
end;
$function$;

-- KYC submit/upload RPCs now accept either a real Supabase object or a completed
-- owner-scoped R2 upload registration. The exact existing workflow logic remains.
create or replace function public.record_manual_bank_statement(_user_id uuid,_storage_path text)
returns void
language plpgsql security definer set search_path=''
as $function$
declare v_document_id uuid;
begin
  perform public.require_manual_bank_statement_target(_user_id);
  if _storage_path is null
    or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    or not private.kyc_document_storage_object_exists(_user_id,_storage_path)
    or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
    raise exception 'Bank statement is missing or assigned to the wrong customer';
  end if;
  update public.kyc_documents
    set validation_status='REJECTED',rejection_reason='Superseded by a newer admin upload',updated_at=now()
    where user_id=_user_id and document_type in ('BANK_STATEMENT','GOV_ID') and validation_status<>'REJECTED';
  insert into public.kyc_documents(user_id,document_type,storage_path,validation_status,uploaded_by,intake_source)
    values(_user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'manual_admin_upload')
    returning id into v_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(auth.uid(),case when private.has_role('super_admin') then 'super_admin' else 'admin' end,
      'manual_bank_statement_uploaded',v_document_id::text,'kyc_documents',
      jsonb_build_object('document_type','BANK_STATEMENT','target_user_id',_user_id,'source','admin_manual'));
end;
$function$;

-- Patch exact live function bodies rather than copying/redefining their complete
-- business rules. Refuse to apply if the expected source checks drift.
do $migration$
declare v_oid oid; v_old text; v_new text; v_definition text; v_updated text;
begin
  v_oid:=to_regprocedure('private.submit_kyc_verification(jsonb,jsonb)');
  if v_oid is null then raise exception 'Borrower KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='and exists(select 1 from storage.objects o where o.bucket_id=''kyc-documents'' and o.name=d.storage_path)';
  v_new:='and private.kyc_document_storage_object_exists(d.user_id,d.storage_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower bank statement storage check drifted'; end if;
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(v_user,v_path)';
  v_updated:=replace(v_updated,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower document storage check drifted'; end if;
  execute v_updated;

  v_oid:=to_regprocedure('public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb)');
  if v_oid is null then raise exception 'Assisted KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(_user_id,v_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Assisted KYC storage check drifted'; end if;
  execute v_updated;
end;
$migration$;

create or replace function private.marketplace_security_source_page(p_after uuid,p_before timestamptz)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_before is null or p_before>clock_timestamp()+interval '5 minutes' then raise exception 'Invalid snapshot time' using errcode='22023'; end if;
  select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) into result
  from (
    select id,bucket_id,name,version,updated_at,metadata from (
      select o.id,o.bucket_id,o.name,o.version,o.updated_at,o.metadata,o.created_at
      from storage.objects o
      where o.bucket_id in ('kyc-documents','payslips','payment-receipts')
        and o.created_at<=p_before and (p_after is null or o.id>p_after)
      union all
      select d.id,d.storage_bucket as bucket_id,d.storage_path as name,d.storage_version as version,
        d.updated_at,jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id) as metadata,d.created_at
      from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.storage_provider='cloudflare_r2'
        and r.status='linked' and r.etag=d.storage_version
        and d.created_at<=p_before and (p_after is null or d.id>p_after)
    ) sources order by id limit 100
  ) q;
  return result;
end;
$function$;

create or replace function private.marketplace_security_source_object(p_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  select jsonb_build_object('id',o.id,'bucket_id',o.bucket_id,'name',o.name,'version',o.version,'metadata',o.metadata)
    into result from storage.objects o where o.id=p_id and o.bucket_id in ('kyc-documents','payslips','payment-receipts');
  if result is not null then return result; end if;
  select jsonb_build_object('id',d.id,'bucket_id',d.storage_bucket,'name',d.storage_path,'version',d.storage_version,
    'metadata',jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id,
      'document_type',d.document_type,'storage_provider','cloudflare_r2'))
    into result
  from public.kyc_documents d
  join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
  where d.id=p_id and d.storage_provider='cloudflare_r2'
    and r.status='linked' and r.etag=d.storage_version;
  return result;
end;
$function$;

create or replace function private.record_marketplace_storage_scan(
 p_id uuid,p_version text,p_sha256 text,p_verdict text,p_engine text,p_definitions_at timestamptz
) returns void
language plpgsql security definer set search_path=''
as $function$
declare applied_verdict text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_verdict is null or p_verdict not in ('clean','infected','error') or p_engine is null or length(p_engine) not between 5 and 160
    or (p_verdict<>'error' and (p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'))
    or p_definitions_at is null or p_definitions_at<clock_timestamp()-interval '48 hours' or p_definitions_at>clock_timestamp()+interval '5 minutes' then
    raise exception 'Invalid or stale scan evidence' using errcode='22023';
  end if;
  perform 1 from storage.objects where id=p_id and version=p_version
    and bucket_id in ('kyc-documents','payslips','payment-receipts') for share;
  if not found then
    perform 1 from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.id=p_id and d.storage_provider='cloudflare_r2'
        and d.storage_bucket='riverbanc-marketplace-documents-primary'
        and d.storage_version=p_version and r.etag=p_version and r.status='linked'
        for share of d,r;
    if not found then raise exception 'Source version changed' using errcode='40001'; end if;
  end if;
  insert into private.marketplace_storage_scans as current_scan(object_id,object_version,sha256,verdict,engine_version,definitions_at)
    values(p_id,p_version,p_sha256,p_verdict,p_engine,p_definitions_at)
    on conflict(object_id) do update set object_version=excluded.object_version,sha256=excluded.sha256,
      verdict=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 then 'infected' else excluded.verdict end,
      engine_version=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.engine_version else excluded.engine_version end,
      definitions_at=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.definitions_at else excluded.definitions_at end,
      scanned_at=clock_timestamp()
    where (current_scan.object_version is distinct from excluded.object_version or current_scan.sha256 is null or current_scan.sha256=excluded.sha256)
      and (current_scan.object_version is distinct from excluded.object_version or excluded.definitions_at>=current_scan.definitions_at)
    returning verdict into applied_verdict;
  if not found then raise exception 'Out-of-order or inconsistent scan evidence' using errcode='40001'; end if;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(null,'system','storage_scan_recorded',p_id::text,'marketplace_documents',
      jsonb_build_object('verdict',applied_verdict,'reported_verdict',p_verdict,'sha256',p_sha256,'version',p_version));
end;
$function$;

create or replace function public.marketplace_kyc_document_scan_allows_read(p_document_id uuid,p_version text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role'
    and exists(select 1 from public.kyc_documents d
      where d.id=p_document_id and d.storage_version=p_version
        and private.marketplace_storage_scan_allows_read(p_document_id,p_version));
$function$;

revoke all on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_cancel_upload(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_document_scan_allows_read(uuid,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) to service_role;
grant execute on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_cancel_upload(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) to service_role;
grant execute on function public.marketplace_kyc_document_scan_allows_read(uuid,text) to service_role;

grant execute on function private.marketplace_kyc_r2_path_valid(uuid,text,text,text) to service_role;
grant execute on function private.kyc_document_storage_object_exists(uuid,text) to service_role;
)))
    when 'GOV_ID' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/gov-id-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'PAYSLIP' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/payslip-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'INTRODUCTORY_LETTER' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/introductory-letter-[0-9]{13}\.(pdf|png|jpe?g)$')
    when 'BANK_STATEMENT' then p_document_side is null and p_object_key ~ ('^'||p_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    else false end;
$function$;

create or replace function private.kyc_document_storage_object_exists(p_user_id uuid,p_object_key text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select exists(
    select 1 from storage.objects o
    where o.bucket_id='kyc-documents' and o.name=p_object_key
  ) or exists(
    select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_object_key
      and r.status in ('uploaded','linked') and r.etag is not null
  );
$function$;
revoke all on function private.kyc_document_storage_object_exists(uuid,text) from public,anon,authenticated;

create or replace function public.marketplace_kyc_r2_reserve_upload(
  p_user_id uuid,p_object_key text,p_document_type text,p_document_side text,
  p_pay_period date,p_content_type text,p_byte_length bigint,p_sha256 text,
  p_document_id uuid default null,p_migration boolean default false
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_user_id is null or p_object_key is null
    or not private.marketplace_kyc_r2_path_valid(p_user_id,p_document_type,p_document_side,p_object_key)
    or p_content_type not in ('application/pdf','image/jpeg','image/png')
    or p_byte_length is null or p_byte_length not between 1 and 5242880
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
    or (p_document_type='PAYSLIP' and (p_pay_period is null or p_pay_period<>date_trunc('month',p_pay_period)::date))
    or (p_document_type<>'PAYSLIP' and p_pay_period is not null) then
    raise exception 'Invalid marketplace KYC upload metadata' using errcode='22023';
  end if;
  if not exists(select 1 from auth.users u where u.id=p_user_id) then
    raise exception 'KYC document owner does not exist' using errcode='23503';
  end if;
  if p_migration then
    if p_document_id is null then raise exception 'Migration document identity required' using errcode='22023'; end if;
    select * into v_doc from public.kyc_documents d
      where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_object_key
        and d.document_type=p_document_type and d.storage_provider='supabase'
        and (d.pay_period is not distinct from p_pay_period)
      for update;
    if not found then raise exception 'Migration source no longer matches the registered KYC document' using errcode='40001'; end if;
  else
    if p_document_id is not null then raise exception 'Document IDs are accepted only for controlled migration' using errcode='22023'; end if;
    if exists(select 1 from public.kyc_documents d where d.storage_path=p_object_key) then
      raise exception 'KYC storage path is already registered' using errcode='23505';
    end if;
  end if;
  insert into private.marketplace_kyc_r2_upload_objects(
    user_id,object_key,document_type,document_side,pay_period,content_type,byte_length,sha256,
    status,document_id
  ) values (
    p_user_id,p_object_key,p_document_type,p_document_side,p_pay_period,p_content_type,p_byte_length,p_sha256,
    'reserved',p_document_id
  )
  on conflict(user_id,object_key) do update set
    document_type=excluded.document_type,document_side=excluded.document_side,
    pay_period=excluded.pay_period,content_type=excluded.content_type,
    byte_length=excluded.byte_length,sha256=excluded.sha256,
    status='reserved',document_id=coalesce(private.marketplace_kyc_r2_upload_objects.document_id,excluded.document_id),
    etag=null,uploaded_at=null
  where private.marketplace_kyc_r2_upload_objects.status<>'linked'
    and private.marketplace_kyc_r2_upload_objects.sha256=excluded.sha256
    and private.marketplace_kyc_r2_upload_objects.byte_length=excluded.byte_length
    and private.marketplace_kyc_r2_upload_objects.document_id is not distinct from excluded.document_id;
  if not found then raise exception 'KYC R2 path is already reserved for different content' using errcode='23505'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_register_upload(
  p_user_id uuid,p_object_key text,p_content_type text,p_byte_length bigint,p_sha256 text,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if p_etag is null or length(p_etag)<1 or length(p_etag)>128 then
    raise exception 'Invalid R2 object version' using errcode='22023';
  end if;
  update private.marketplace_kyc_r2_upload_objects
  set etag=p_etag,status='uploaded',uploaded_at=coalesce(uploaded_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_object_key
    and content_type=p_content_type and byte_length=p_byte_length and sha256=p_sha256
    and status in ('reserved','uploaded')
    and (etag is null or etag=p_etag);
  if not found then raise exception 'KYC R2 upload reservation mismatch' using errcode='40001'; end if;
  return true;
end;
$function$;

create or replace function public.marketplace_kyc_r2_authorize_read(
  p_document_id uuid,p_user_id uuid,p_object_key text,p_version text
) returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role' and exists(
    select 1 from public.kyc_documents d
    join private.marketplace_kyc_r2_upload_objects r
      on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
    where d.id=p_document_id and d.user_id=p_user_id
      and d.storage_provider='cloudflare_r2'
      and d.storage_bucket='riverbanc-marketplace-documents-primary'
      and d.storage_path=p_object_key
      and d.storage_version=p_version and d.storage_etag=p_version
      and r.status='linked' and r.etag=p_version
  );
$function$;

create or replace function public.marketplace_kyc_r2_authorize_orphan_delete(
  p_user_id uuid,p_object_key text
) returns table(authorized boolean,is_linked boolean)
language sql stable security definer set search_path=''
as $function$
  select
    (auth.jwt()->>'role')='service_role'
      and r.status='uploaded' and r.document_id is null
      and not exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key),
    exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key)
  from private.marketplace_kyc_r2_upload_objects r
  where r.user_id=p_user_id and r.object_key=p_object_key;
$function$;

create or replace function public.marketplace_kyc_r2_cancel_upload(p_user_id uuid,p_object_key text)
returns boolean
language plpgsql security definer set search_path=''
as $function$
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC registry service required' using errcode='42501';
  end if;
  if exists(select 1 from public.kyc_documents d where d.user_id=p_user_id and d.storage_path=p_object_key) then
    raise exception 'Registered KYC objects cannot be cancelled' using errcode='42501';
  end if;
  delete from private.marketplace_kyc_r2_upload_objects
    where user_id=p_user_id and object_key=p_object_key and status in ('reserved','uploaded') and document_id is null;
  return found;
end;
$function$;

create or replace function public.marketplace_kyc_r2_commit_migration(
  p_document_id uuid,p_user_id uuid,p_storage_path text,p_sha256 text,p_byte_length bigint,p_etag text
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_doc public.kyc_documents;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Marketplace KYC migration service required' using errcode='42501';
  end if;
  perform set_config('riverbanc.marketplace_kyc_r2_migration','on',true);
  select * into v_doc from public.kyc_documents d
    where d.id=p_document_id and d.user_id=p_user_id and d.storage_path=p_storage_path
      and d.storage_provider='supabase'
    for update;
  if not found then
    return exists(select 1 from public.kyc_documents d where d.id=p_document_id
      and d.storage_provider='cloudflare_r2' and d.storage_version=p_etag and d.storage_etag=p_etag);
  end if;
  if not exists(select 1 from private.marketplace_kyc_r2_upload_objects r
    where r.user_id=p_user_id and r.object_key=p_storage_path and r.document_id=p_document_id
      and r.status='uploaded' and r.etag=p_etag and r.sha256=p_sha256 and r.byte_length=p_byte_length) then
    raise exception 'R2 readback evidence does not match KYC source' using errcode='40001';
  end if;
  update public.kyc_documents
  set storage_provider='cloudflare_r2',
      storage_bucket='riverbanc-marketplace-documents-primary',
      storage_version=p_etag,
      storage_etag=p_etag,
      updated_at=now()
  where id=p_document_id and storage_provider='supabase';
  update private.marketplace_kyc_r2_upload_objects
  set status='linked',linked_at=coalesce(linked_at,clock_timestamp())
  where user_id=p_user_id and object_key=p_storage_path and document_id=p_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(null,'system','marketplace_kyc_r2_migrated',p_document_id::text,'kyc_documents',
    jsonb_build_object('storage_provider','cloudflare_r2','storage_bucket','riverbanc-marketplace-documents-primary',
      'storage_version',p_etag,'sha256',p_sha256,'byte_length',p_byte_length));
  return true;
end;
$function$;

create or replace function private.attach_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
declare r private.marketplace_kyc_r2_upload_objects;
begin
  select * into r from private.marketplace_kyc_r2_upload_objects
  where user_id=new.user_id and object_key=new.storage_path and status='uploaded'
    and etag is not null and document_id is null
    and document_type=new.document_type
    and document_side is not distinct from new.document_side
    and pay_period is not distinct from new.pay_period
  for update;
  if found then
    new.storage_provider:='cloudflare_r2';
    new.storage_bucket:='riverbanc-marketplace-documents-primary';
    new.storage_version:=r.etag;
    new.storage_etag:=r.etag;
  elsif new.storage_provider='cloudflare_r2' then
    raise exception 'R2 KYC document has no verified upload registration' using errcode='42501';
  end if;
  return new;
end;
$function$;

create or replace function private.link_marketplace_kyc_r2_metadata()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if new.storage_provider='cloudflare_r2' then
    update private.marketplace_kyc_r2_upload_objects
      set status='linked',document_id=new.id,linked_at=clock_timestamp()
    where user_id=new.user_id and object_key=new.storage_path
      and status='uploaded' and etag=new.storage_version and document_id is null;
    if not found then raise exception 'R2 KYC registry link failed' using errcode='40001'; end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_attach_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_attach_marketplace_kyc_r2_metadata
before insert on public.kyc_documents
for each row execute function private.attach_marketplace_kyc_r2_metadata();

drop trigger if exists trg_link_marketplace_kyc_r2_metadata on public.kyc_documents;
create trigger trg_link_marketplace_kyc_r2_metadata
after insert on public.kyc_documents
for each row execute function private.link_marketplace_kyc_r2_metadata();

create or replace function private.enqueue_financial_analysis()
returns trigger
language plpgsql security definer set search_path=''
as $function$
begin
  if current_setting('riverbanc.marketplace_kyc_r2_migration',true)='on' then return new; end if;
  insert into private.financial_analysis_jobs(user_id) values(new.user_id)
  on conflict(user_id) do update set generation=financial_analysis_jobs.generation+1,state='pending',
    requested_at=now(),next_attempt_at=now(),last_error=null,lease_token=null;
  return new;
end;
$function$;

-- KYC submit/upload RPCs now accept either a real Supabase object or a completed
-- owner-scoped R2 upload registration. The exact existing workflow logic remains.
create or replace function public.record_manual_bank_statement(_user_id uuid,_storage_path text)
returns void
language plpgsql security definer set search_path=''
as $function$
declare v_document_id uuid;
begin
  perform public.require_manual_bank_statement_target(_user_id);
  if _storage_path is null
    or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
    or not private.kyc_document_storage_object_exists(_user_id,_storage_path)
    or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
    raise exception 'Bank statement is missing or assigned to the wrong customer';
  end if;
  update public.kyc_documents
    set validation_status='REJECTED',rejection_reason='Superseded by a newer admin upload',updated_at=now()
    where user_id=_user_id and document_type in ('BANK_STATEMENT','GOV_ID') and validation_status<>'REJECTED';
  insert into public.kyc_documents(user_id,document_type,storage_path,validation_status,uploaded_by,intake_source)
    values(_user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'manual_admin_upload')
    returning id into v_document_id;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(auth.uid(),case when private.has_role('super_admin') then 'super_admin' else 'admin' end,
      'manual_bank_statement_uploaded',v_document_id::text,'kyc_documents',
      jsonb_build_object('document_type','BANK_STATEMENT','target_user_id',_user_id,'source','admin_manual'));
end;
$function$;

-- Patch exact live function bodies rather than copying/redefining their complete
-- business rules. Refuse to apply if the expected source checks drift.
do $migration$
declare v_oid oid; v_old text; v_new text; v_definition text; v_updated text;
begin
  v_oid:=to_regprocedure('private.submit_kyc_verification(jsonb,jsonb)');
  if v_oid is null then raise exception 'Borrower KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='and exists(select 1 from storage.objects o where o.bucket_id=''kyc-documents'' and o.name=d.storage_path)';
  v_new:='and private.kyc_document_storage_object_exists(d.user_id,d.storage_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower bank statement storage check drifted'; end if;
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(v_user,v_path)';
  v_updated:=replace(v_updated,v_old,v_new);
  if v_updated=v_definition then raise exception 'Borrower document storage check drifted'; end if;
  execute v_updated;

  v_oid:=to_regprocedure('public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb)');
  if v_oid is null then raise exception 'Assisted KYC submission function missing'; end if;
  v_definition:=pg_get_functiondef(v_oid);
  v_old:='or not exists(select 1 from storage.objects where bucket_id=''kyc-documents'' and name=v_path)';
  v_new:='or not private.kyc_document_storage_object_exists(_user_id,v_path)';
  v_updated:=replace(v_definition,v_old,v_new);
  if v_updated=v_definition then raise exception 'Assisted KYC storage check drifted'; end if;
  execute v_updated;
end;
$migration$;

create or replace function private.marketplace_security_source_page(p_after uuid,p_before timestamptz)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_before is null or p_before>clock_timestamp()+interval '5 minutes' then raise exception 'Invalid snapshot time' using errcode='22023'; end if;
  select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) into result
  from (
    select id,bucket_id,name,version,updated_at,metadata from (
      select o.id,o.bucket_id,o.name,o.version,o.updated_at,o.metadata,o.created_at
      from storage.objects o
      where o.bucket_id in ('kyc-documents','payslips','payment-receipts')
        and o.created_at<=p_before and (p_after is null or o.id>p_after)
      union all
      select d.id,d.storage_bucket as bucket_id,d.storage_path as name,d.storage_version as version,
        d.updated_at,jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id) as metadata,d.created_at
      from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.storage_provider='cloudflare_r2'
        and r.status='linked' and r.etag=d.storage_version
        and d.created_at<=p_before and (p_after is null or d.id>p_after)
    ) sources order by id limit 100
  ) q;
  return result;
end;
$function$;

create or replace function private.marketplace_security_source_object(p_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  select jsonb_build_object('id',o.id,'bucket_id',o.bucket_id,'name',o.name,'version',o.version,'metadata',o.metadata)
    into result from storage.objects o where o.id=p_id and o.bucket_id in ('kyc-documents','payslips','payment-receipts');
  if result is not null then return result; end if;
  select jsonb_build_object('id',d.id,'bucket_id',d.storage_bucket,'name',d.storage_path,'version',d.storage_version,
    'metadata',jsonb_build_object('size',r.byte_length,'sha256',r.sha256,'owner_id',d.user_id,
      'document_type',d.document_type,'storage_provider','cloudflare_r2'))
    into result
  from public.kyc_documents d
  join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
  where d.id=p_id and d.storage_provider='cloudflare_r2'
    and r.status='linked' and r.etag=d.storage_version;
  return result;
end;
$function$;

create or replace function private.record_marketplace_storage_scan(
 p_id uuid,p_version text,p_sha256 text,p_verdict text,p_engine text,p_definitions_at timestamptz
) returns void
language plpgsql security definer set search_path=''
as $function$
declare applied_verdict text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Storage worker required' using errcode='42501'; end if;
  if p_verdict is null or p_verdict not in ('clean','infected','error') or p_engine is null or length(p_engine) not between 5 and 160
    or (p_verdict<>'error' and (p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'))
    or p_definitions_at is null or p_definitions_at<clock_timestamp()-interval '48 hours' or p_definitions_at>clock_timestamp()+interval '5 minutes' then
    raise exception 'Invalid or stale scan evidence' using errcode='22023';
  end if;
  perform 1 from storage.objects where id=p_id and version=p_version
    and bucket_id in ('kyc-documents','payslips','payment-receipts') for share;
  if not found then
    perform 1 from public.kyc_documents d
      join private.marketplace_kyc_r2_upload_objects r
        on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
      where d.id=p_id and d.storage_provider='cloudflare_r2'
        and d.storage_bucket='riverbanc-marketplace-documents-primary'
        and d.storage_version=p_version and r.etag=p_version and r.status='linked'
        for share of d,r;
    if not found then raise exception 'Source version changed' using errcode='40001'; end if;
  end if;
  insert into private.marketplace_storage_scans as current_scan(object_id,object_version,sha256,verdict,engine_version,definitions_at)
    values(p_id,p_version,p_sha256,p_verdict,p_engine,p_definitions_at)
    on conflict(object_id) do update set object_version=excluded.object_version,sha256=excluded.sha256,
      verdict=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 then 'infected' else excluded.verdict end,
      engine_version=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.engine_version else excluded.engine_version end,
      definitions_at=case when current_scan.verdict='infected' and current_scan.sha256=excluded.sha256 and excluded.verdict<>'infected' then current_scan.definitions_at else excluded.definitions_at end,
      scanned_at=clock_timestamp()
    where (current_scan.object_version is distinct from excluded.object_version or current_scan.sha256 is null or current_scan.sha256=excluded.sha256)
      and (current_scan.object_version is distinct from excluded.object_version or excluded.definitions_at>=current_scan.definitions_at)
    returning verdict into applied_verdict;
  if not found then raise exception 'Out-of-order or inconsistent scan evidence' using errcode='40001'; end if;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(null,'system','storage_scan_recorded',p_id::text,'marketplace_documents',
      jsonb_build_object('verdict',applied_verdict,'reported_verdict',p_verdict,'sha256',p_sha256,'version',p_version));
end;
$function$;

create or replace function public.marketplace_kyc_document_scan_allows_read(p_document_id uuid,p_version text)
returns boolean
language sql stable security definer set search_path=''
as $function$
  select (auth.jwt()->>'role')='service_role'
    and exists(select 1 from public.kyc_documents d
      where d.id=p_document_id and d.storage_version=p_version
        and private.marketplace_storage_scan_allows_read(p_document_id,p_version));
$function$;

revoke all on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_cancel_upload(uuid,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) from public,anon,authenticated;
revoke all on function public.marketplace_kyc_document_scan_allows_read(uuid,text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_r2_reserve_upload(uuid,text,text,text,date,text,bigint,text,uuid,boolean) to service_role;
grant execute on function public.marketplace_kyc_r2_register_upload(uuid,text,text,bigint,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_read(uuid,uuid,text,text) to service_role;
grant execute on function public.marketplace_kyc_r2_authorize_orphan_delete(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_cancel_upload(uuid,text) to service_role;
grant execute on function public.marketplace_kyc_r2_commit_migration(uuid,uuid,text,text,bigint,text) to service_role;
grant execute on function public.marketplace_kyc_document_scan_allows_read(uuid,text) to service_role;

grant execute on function private.marketplace_kyc_r2_path_valid(uuid,text,text,text) to service_role;
grant execute on function private.kyc_document_storage_object_exists(uuid,text) to service_role;
