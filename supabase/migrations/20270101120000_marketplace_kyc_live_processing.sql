-- Live Marketplace KYC processing on the existing Supabase Storage source.
-- This migration deliberately does not move objects or change storage providers.

create table if not exists private.marketplace_kyc_document_extractions (
  document_id uuid not null references public.kyc_documents(id) on delete cascade,
  storage_object_id uuid not null references storage.objects(id) on delete restrict,
  object_version text not null check (length(object_version) between 1 and 128),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  fields jsonb not null check (jsonb_typeof(fields) = 'object'),
  confidence numeric(5,2) not null check (confidence between 0 and 100),
  status text not null check (status in ('extracted','review_required','infected','scan_error','unsupported')),
  issues text[] not null default '{}',
  engine text not null check (length(engine) between 2 and 160),
  extracted_at timestamptz not null default now(),
  primary key (document_id, storage_object_id, object_version)
);

alter table private.marketplace_kyc_document_extractions enable row level security;
revoke all on table private.marketplace_kyc_document_extractions from public, anon, authenticated;
grant all on table private.marketplace_kyc_document_extractions to service_role;
grant usage on schema private to service_role;

create index if not exists marketplace_kyc_document_extractions_user_idx
  on private.marketplace_kyc_document_extractions(document_id, extracted_at desc);

comment on table private.marketplace_kyc_document_extractions is
  'Structured, version-pinned KYC OCR results only. Raw OCR text and document content are never stored here.';

create or replace function public.marketplace_kyc_storage_worker_source_page(
  p_after uuid,
  p_before timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare result jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'KYC storage worker required' using errcode='42501';
  end if;
  if p_before is null or p_before > statement_timestamp() + interval '5 minutes' then
    raise exception 'Invalid KYC processing snapshot time' using errcode='22023';
  end if;

  select coalesce(jsonb_agg(to_jsonb(q) order by q.id), '[]'::jsonb)
  into result
  from (
    select
      o.id,
      o.bucket_id,
      o.name,
      o.version,
      o.updated_at,
      jsonb_build_object(
        'size', (o.metadata->>'size')::bigint,
        'document_id', d.id,
        'owner_id', d.user_id,
        'document_type', d.document_type,
        'document_side', d.document_side,
        'pay_period', d.pay_period,
        'storage_provider', d.storage_provider,
        'expected_full_name', p.full_name,
        'expected_employee_number', p.employee_number,
        'expected_nrc_number', p.nrc_number
      ) as metadata
    from public.kyc_documents d
    join public.profiles p on p.user_id=d.user_id
    join storage.objects o
      on o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where d.storage_provider = 'supabase'
      and d.validation_status <> 'REJECTED'
      and d.storage_path ~ ('^' || d.user_id::text || '/(nrc|nrc-front|nrc-back|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}[.]([pP][dD][fF]|[pP][nN][gG]|[jJ][pP][eE]?[gG])$')
      and o.version is not null
      and coalesce((o.metadata->>'size')::bigint, 0) between 1 and 5242880
      and o.created_at <= p_before
      and (p_after is null or o.id > p_after)
    order by o.id
    limit 100
  ) q;
  return result;
end;
$function$;

create or replace function public.marketplace_kyc_record_extraction(
  p_document_id uuid,
  p_storage_object_id uuid,
  p_object_version text,
  p_sha256 text,
  p_fields jsonb,
  p_confidence numeric,
  p_status text,
  p_issues text[],
  p_engine text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  d public.kyc_documents;
  o storage.objects;
  s private.marketplace_storage_scans;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'KYC extraction worker required' using errcode='42501';
  end if;
  if p_document_id is null or p_storage_object_id is null
    or p_object_version is null or length(p_object_version) not between 1 and 128
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
    or p_fields is null or jsonb_typeof(p_fields) is distinct from 'object'
    or octet_length(p_fields::text) > 12000
    or p_fields::text ~* '"(raw_text|ocr_text|extracted_text|document_text|full_text|text|content)"[[:space:]]*:'
    or p_confidence is null or p_confidence not between 0 and 100
    or p_status not in ('extracted','review_required','infected','scan_error','unsupported')
    or coalesce(array_length(p_issues,1),0) > 40
    or exists(select 1 from unnest(coalesce(p_issues,'{}'::text[])) issue where length(issue) > 240)
    or p_engine is null or length(p_engine) not between 2 and 160 then
    raise exception 'Invalid KYC extraction result' using errcode='22023';
  end if;

  select * into d from public.kyc_documents
  where id=p_document_id and storage_provider='supabase'
    and validation_status<>'REJECTED'
  for share;
  if not found then raise exception 'KYC document is not an active Supabase source' using errcode='40001'; end if;

  select * into o from storage.objects
  where id=p_storage_object_id and bucket_id='kyc-documents'
    and name=d.storage_path and version=p_object_version
  for share;
  if not found then raise exception 'KYC source version changed' using errcode='40001'; end if;

  select * into s from private.marketplace_storage_scans
  where object_id=p_storage_object_id and object_version=p_object_version;
  if not found or s.sha256 is distinct from p_sha256
    or s.definitions_at < statement_timestamp()-interval '48 hours'
    or s.definitions_at > statement_timestamp()+interval '5 minutes' then
    raise exception 'Current version scan evidence is missing or stale' using errcode='40001';
  end if;

  if (p_status in ('extracted','review_required','unsupported') and s.verdict<>'clean')
    or (p_status='infected' and s.verdict<>'infected')
    or (p_status='scan_error' and s.verdict<>'error') then
    raise exception 'Extraction status does not match malware scan verdict' using errcode='40001';
  end if;

  insert into private.marketplace_kyc_document_extractions as current_result(
    document_id,storage_object_id,object_version,sha256,fields,confidence,status,issues,engine,extracted_at
  ) values (
    p_document_id,p_storage_object_id,p_object_version,p_sha256,p_fields,p_confidence,
    p_status,coalesce(p_issues,'{}'::text[]),p_engine,clock_timestamp()
  )
  on conflict(document_id,storage_object_id,object_version) do update set
    sha256=excluded.sha256,
    fields=excluded.fields,
    confidence=excluded.confidence,
    status=excluded.status,
    issues=excluded.issues,
    engine=excluded.engine,
    extracted_at=excluded.extracted_at;
  return true;
end;
$function$;

revoke all on function public.marketplace_kyc_storage_worker_source_page(uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_storage_worker_source_page(uuid,timestamptz) to service_role;

revoke all on function public.marketplace_kyc_record_extraction(uuid,uuid,text,text,jsonb,numeric,text,text[],text) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_record_extraction(uuid,uuid,text,text,jsonb,numeric,text,text[],text) to service_role;

create or replace function public.get_marketplace_kyc_document_extractions(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare result jsonb;
begin
  perform private.require_interactive_session();
  if auth.uid() is null or not private.is_account_active()
    or coalesce(auth.jwt()->>'aal','') <> 'aal2'
    or not (private.has_role('admin') or private.has_role('compliance_team') or private.has_role('super_admin')) then
    raise exception 'Authorized MFA KYC review session required' using errcode='42501';
  end if;
  if p_user_id is null then raise exception 'User required' using errcode='22023'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'document_id',d.id,
    'document_type',d.document_type,
    'document_side',d.document_side,
    'pay_period',d.pay_period,
    'validation_status',d.validation_status,
    'extraction_status',e.status,
    'fields',coalesce(e.fields,'{}'::jsonb),
    'confidence',coalesce(e.confidence,0),
    'issues',coalesce(to_jsonb(e.issues),'[]'::jsonb),
    'engine',e.engine,
    'extracted_at',e.extracted_at
  ) order by d.document_type,d.document_side,d.pay_period,d.created_at),'[]'::jsonb)
  into result
  from public.kyc_documents d
  left join storage.objects o
    on o.bucket_id='kyc-documents' and o.name=d.storage_path
  left join private.marketplace_kyc_document_extractions e
    on e.document_id=d.id and e.storage_object_id=o.id and e.object_version=o.version
  where d.user_id=p_user_id and d.validation_status<>'REJECTED';
  return result;
end;
$function$;
revoke all on function public.get_marketplace_kyc_document_extractions(uuid) from public,anon;
grant execute on function public.get_marketplace_kyc_document_extractions(uuid) to authenticated;

create or replace function private.marketplace_kyc_processing_ready(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    count(d.id) > 0
    and count(d.id) = count(*) filter (
      where o.id is not null
        and s.verdict='clean'
        and s.object_version=o.version
        and s.sha256 is not null
        and s.definitions_at>=statement_timestamp()-interval '48 hours'
        and s.definitions_at<=statement_timestamp()+interval '5 minutes'
        and e.document_id is not null
        and e.status in ('extracted','review_required')
        and e.object_version=o.version
        and e.sha256=s.sha256
    )
  from public.kyc_documents d
  left join storage.objects o
    on o.bucket_id='kyc-documents' and o.name=d.storage_path
  left join private.marketplace_storage_scans s
    on s.object_id=o.id
  left join private.marketplace_kyc_document_extractions e
    on e.document_id=d.id and e.storage_object_id=o.id and e.object_version=o.version
  where d.user_id=p_user_id and d.storage_provider='supabase'
    and d.validation_status<>'REJECTED';
$function$;
revoke all on function private.marketplace_kyc_processing_ready(uuid) from public,anon,authenticated;

create or replace function private.review_kyc_verification(
  _user_id uuid,_status text,_reason text
) returns void
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform private.require_interactive_session();
  if auth.uid() is null or not private.is_account_active()
    or coalesce(auth.jwt()->>'aal','') <> 'aal2'
    or not (private.has_role('compliance_team') or private.has_role('super_admin')) then
    raise exception 'Authorized Compliance or Super Admin session required';
  end if;
  if _status not in ('COMPLETED','REJECTED') then raise exception 'Invalid review result'; end if;
  perform 1 from public.profiles where user_id=_user_id for update;
  if not found then raise exception 'Profile not found'; end if;

  if _status='COMPLETED' and (
    (select count(*) from public.kyc_documents where user_id=_user_id and validation_status<>'REJECTED')<>7
    or (select count(distinct document_type) from public.kyc_documents where user_id=_user_id and validation_status<>'REJECTED')<>4
    or (select count(*) from public.kyc_documents where user_id=_user_id and document_type='NRC' and document_side='FRONT' and validation_status<>'REJECTED')<>1
    or (select count(*) from public.kyc_documents where user_id=_user_id and document_type='NRC' and document_side='BACK' and validation_status<>'REJECTED')<>1
    or (select count(*) from public.kyc_documents where user_id=_user_id and document_type='BANK_STATEMENT' and validation_status<>'REJECTED')<>1
    or (select count(distinct pay_period) from public.kyc_documents where user_id=_user_id and document_type='PAYSLIP' and validation_status<>'REJECTED')<>3
  ) then
    raise exception 'Review requires both NRC sides, a bank statement, three payslips and an introductory letter';
  end if;
  if _status='COMPLETED' and not private.marketplace_kyc_processing_ready(_user_id) then
    raise exception 'Current clean malware scans and KYC detail extraction are required before approval';
  end if;
  if _status='REJECTED' and length(trim(coalesce(_reason,'')))<5 then
    raise exception 'Give a reason so the borrower can correct the submission';
  end if;

  update public.kyc_documents
  set validation_status=case when _status='COMPLETED' then 'VALID' else 'REJECTED' end,
    rejection_reason=case when _status='REJECTED' then trim(_reason) else null end,
    updated_at=now()
  where user_id=_user_id and validation_status<>'REJECTED';
  update public.profiles set kyc_status=_status where user_id=_user_id;
  insert into public.notifications(user_id,title,message)
  values(_user_id,'Verification update',
    case when _status='COMPLETED' then 'Your identity and employment verification is complete.'
      else 'Please resubmit verification: '||trim(_reason) end);
end;
$function$;

create or replace function private.review_kyc_verification(
  _user_id uuid,_status text,_reason text,_expected_revision uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare p public.profiles;
begin
  perform private.require_interactive_session();
  if not (private.has_role('compliance_team') or private.has_role('super_admin')) then
    raise exception 'Authorized Compliance or Super Admin session required';
  end if;
  select * into strict p from public.profiles where user_id=_user_id for update;
  if _expected_revision is null or p.kyc_review_revision<>_expected_revision or p.kyc_status<>'IN_REVIEW' then
    raise exception 'KYC submission changed; refresh the evidence before reviewing';
  end if;
  perform private.review_kyc_verification(_user_id,_status,_reason);
end;
$function$;

create or replace function public.approve_kyc_with_exceptions(
  _user_id uuid,_expected_revision uuid,_exceptions jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare p public.profiles; requirements jsonb; k text;
begin
  perform private.require_interactive_session();
  if not coalesce(private.has_role('super_admin'),false) then raise exception 'Super admin required'; end if;
  if coalesce(auth.jwt()->>'aal','')<>'aal2' then raise exception 'MFA required'; end if;
  select * into strict p from public.profiles where user_id=_user_id for update;
  if _expected_revision is null or p.kyc_review_revision<>_expected_revision or p.kyc_status<>'IN_REVIEW' then
    raise exception 'Profile changed; refresh before approval';
  end if;
  requirements:=public.kyc_approval_requirements(_user_id);
  if jsonb_typeof(_exceptions) is distinct from 'object' then raise exception 'Reasons required'; end if;
  for k in select jsonb_array_elements_text(requirements->'missing') loop
    if length(trim(coalesce(_exceptions->>k,''))) not between 5 and 500 then raise exception 'Skip reason required for %',k; end if;
  end loop;
  for k in select jsonb_object_keys(_exceptions) loop
    if not (requirements->'missing') ? k then raise exception 'Unexpected exception'; end if;
  end loop;
  if not private.marketplace_kyc_processing_ready(_user_id) then
    raise exception 'Current clean malware scans and KYC detail extraction are required before approval';
  end if;
  update public.kyc_documents set validation_status='VALID',updated_at=now()
    where user_id=_user_id and validation_status<>'REJECTED';
  update public.profiles set kyc_status='COMPLETED' where user_id=_user_id;
  insert into private.kyc_requirement_exceptions(user_id,exceptions)
  values(_user_id,_exceptions)
  on conflict(user_id) do update set exceptions=excluded.exceptions;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(auth.uid(),'super_admin','kyc_approved_with_exceptions',_user_id::text,'profiles',
    jsonb_build_object('exceptions',_exceptions));
  insert into public.notifications(user_id,title,message)
  values(_user_id,'Verification update','Your profile review is complete.');
end;
$function$;

-- A PDF payslip is accepted as pending review when the submitted file is a PDF.
-- It is never assigned a synthetic OCR confidence score; the worker fills the extraction record.
create or replace function private.submit_kyc_verification(_details jsonb,_documents jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user uuid:=auth.uid();
  v_profile public.profiles;
  d jsonb;
  v_path text;
  v_kind text;
  v_side text;
begin
  if v_user is null or not private.is_account_active() then raise exception 'Active account required'; end if;
  if private.is_privileged_role(v_user) and coalesce(auth.jwt()->>'aal','')<>'aal2' then raise exception 'MFA required'; end if;
  select * into strict v_profile from public.profiles where user_id=v_user for update;
  if v_profile.kyc_status in ('VERIFIED','COMPLETED') then raise exception 'Verification is already complete'; end if;
  if jsonb_typeof(_details) is distinct from 'object' or jsonb_typeof(_documents) is distinct from 'array'
    or jsonb_array_length(_documents)<>6 then raise exception 'Six customer-uploaded verification documents required'; end if;
  if length(trim(coalesce(_details->>'fullName',''))) not between 2 and 100
    or coalesce(_details->>'nrcNumber','') !~ '^[0-9]{6}/[0-9]{2}/[0-9]$'
    or coalesce(_details->>'phone','') !~ '^\\+?[0-9 -]{9,20}$'
    or length(trim(coalesce(_details->>'employer',''))) not between 2 and 150
    or length(trim(coalesce(_details->>'employeeNumber',''))) not between 1 and 50
    or lower(trim(coalesce(_details->>'signatureName',''))) <> lower(trim(coalesce(_details->>'fullName',''))) then
    raise exception 'Complete the required identity and employment fields and sign with your full name';
  end if;
  if (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC')<>2
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC' and x->>'document_side'='FRONT')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC' and x->>'document_side'='BACK')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='INTRODUCTORY_LETTER')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3
    or exists(select 1 from jsonb_array_elements(_documents)x where x->>'document_type' in ('GOV_ID','BANK_STATEMENT')) then
    raise exception 'Both NRC sides, three payslips and the introductory letter are required';
  end if;
  if (select count(*) from public.kyc_documents d
    where d.user_id=v_user and d.document_type='BANK_STATEMENT' and d.validation_status='PENDING'
      and public.is_valid_kyc_storage_object_name(split_part(d.storage_path,'/',2))
      and exists(select 1 from storage.objects o where o.bucket_id='kyc-documents' and o.name=d.storage_path))<>1 then
    raise exception 'A Riverbanc admin must upload a bank statement before KYC submission';
  end if;
  for d in select * from jsonb_array_elements(_documents) loop
    v_path:=d->>'storage_path';
    v_side:=d->>'document_side';
    v_kind:=case d->>'document_type'
      when 'NRC' then case v_side when 'FRONT' then 'nrc-front' when 'BACK' then 'nrc-back' else null end
      when 'INTRODUCTORY_LETTER' then 'introductory-letter'
      when 'PAYSLIP' then 'payslip'
    end;
    if v_path is null or v_kind is null
      or v_path !~ ('^'||v_user::text||'/'||v_kind||'-[0-9]{13}\\.(pdf|png|jpe?g)$')
      or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=v_path)
      or exists(select 1 from public.kyc_documents where storage_path=v_path) then
      raise exception 'Document is missing, previously submitted or assigned to the wrong customer';
    end if;
    if d->>'document_type'='PAYSLIP' and (
      not public.is_allowed_payslip_period((d->>'pay_period')::date, public.current_application_date())
      or not (
        (lower(v_path) ~ '\\.pdf$' and nullif(d->>'ocr_confidence','') is null)
        or (lower(v_path) !~ '\\.pdf$' and coalesce((d->>'ocr_confidence')::numeric,0)>=70)
      )
    ) then
      raise exception 'Three latest completed payslip months required';
    end if;
  end loop;
  if (select count(distinct x->>'storage_path') from jsonb_array_elements(_documents)x)<>6
    or (select count(distinct x->>'pay_period') from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3 then
    raise exception 'Duplicate documents or payslip periods';
  end if;
  update public.kyc_documents set validation_status='REJECTED',rejection_reason='Superseded by a new submission',updated_at=now()
    where user_id=v_user and validation_status<>'REJECTED' and document_type<>'BANK_STATEMENT';
  insert into public.kyc_documents(user_id,document_type,document_side,storage_path,pay_period,ocr_period,ocr_confidence,validation_status)
    select v_user,x->>'document_type',x->>'document_side',x->>'storage_path',(x->>'pay_period')::date,x->>'ocr_period',(x->>'ocr_confidence')::numeric,'PENDING'
    from jsonb_array_elements(_documents)x;
  update public.profiles set full_name=trim(_details->>'fullName'),nrc_number=_details->>'nrcNumber',phone=_details->>'phone',
    employer=trim(_details->>'employer'),employee_number=trim(_details->>'employeeNumber'),
    kyc_signature=trim(_details->>'signatureName'),kyc_submitted_at=now(),kyc_status='IN_REVIEW'
    where user_id=v_user;
  if not exists(select 1 from public.profiles where user_id=v_user and kyc_status='IN_REVIEW') then
    raise exception 'Verification status was not recorded';
  end if;
end;
$function$;

revoke all on function private.marketplace_kyc_processing_ready(uuid) from public,anon,authenticated;
revoke all on function private.review_kyc_verification(uuid,text,text) from public,anon;
revoke all on function private.review_kyc_verification(uuid,text,text,uuid) from public,anon;
revoke all on function private.submit_kyc_verification(jsonb,jsonb) from public,anon;
grant execute on function private.submit_kyc_verification(jsonb,jsonb) to authenticated;
