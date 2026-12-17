-- KYC upload repair: distinguish NRC sides, retain a complete two-sided identity record,
-- and align the lender release inventory with the current admin-uploaded bank statement model.

alter table public.kyc_documents
  add column if not exists document_side text;

alter table public.kyc_documents
  drop constraint if exists kyc_documents_document_side_check;
alter table public.kyc_documents
  add constraint kyc_documents_document_side_check
  check (document_side is null or (document_type = 'NRC' and document_side in ('FRONT','BACK')));

drop index if exists public.kyc_documents_unique_nrc_side;
create unique index kyc_documents_unique_nrc_side
  on public.kyc_documents(user_id, document_side)
  where document_type = 'NRC' and document_side is not null and validation_status <> 'REJECTED';

alter table public.kyc_documents drop constraint if exists kyc_documents_path_contract;
alter table public.kyc_documents add constraint kyc_documents_path_contract
  check (storage_path ~ ('^' || user_id::text || '/(nrc|nrc-front|nrc-back|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}\.(pdf|png|jpe?g)$'));

create or replace function public.is_valid_kyc_storage_object_name(object_name text)
returns boolean language sql immutable set search_path=''
as $$
  select object_name ~* '^(nrc|nrc-front|nrc-back|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}\.(pdf|png|jpe?g)$'
$$;

-- Borrower submission: six customer uploads = NRC front + back, three payslips,
-- and one introductory letter. The bank statement remains a separate admin upload.
create or replace function private.submit_kyc_verification(_details jsonb,_documents jsonb)
returns void
language plpgsql
security definer
set search_path=''
as $$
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
    or coalesce(_details->>'phone','') !~ '^\+?[0-9 -]{9,20}$'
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
      or v_path !~ ('^'||v_user::text||'/'||v_kind||'-[0-9]{13}\.(pdf|png|jpe?g)$')
      or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=v_path)
      or exists(select 1 from public.kyc_documents where storage_path=v_path) then
      raise exception 'Document is missing, previously submitted or assigned to the wrong customer';
    end if;
    if d->>'document_type'='PAYSLIP' and (
      (d->>'pay_period')::date not in (select (date_trunc('month',current_date)-make_interval(months=>n))::date from generate_series(1,3)n)
      or coalesce((d->>'ocr_confidence')::numeric,0)<70) then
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
$$;
revoke all on function private.submit_kyc_verification(jsonb,jsonb) from public,anon;
grant execute on function private.submit_kyc_verification(jsonb,jsonb) to authenticated;
create or replace function public.submit_kyc_verification(_details jsonb,_documents jsonb)
returns void language sql security invoker set search_path=''
as $$ select private.submit_kyc_verification(_details,_documents); $$;
revoke all on function public.submit_kyc_verification(jsonb,jsonb) from public,anon;
grant execute on function public.submit_kyc_verification(jsonb,jsonb) to authenticated;

-- Marketplace release now requires both NRC sides and the current bank-statement
-- evidence. Historical GOV_ID records remain readable but are not part of new packages.
create or replace function private.marketplace_kyc_release_context(p_handoff_id uuid,p_lender_name text,p_nonce uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare h public.application_handoffs%rowtype;p public.profiles%rowtype;docs jsonb;fp text;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then raise exception 'Trusted package source required' using errcode='42501';end if;
  if clock_timestamp()>='2026-11-30 22:00:00+00' then raise exception 'Pilot ended' using errcode='55000';end if;
  select * into h from public.application_handoffs where id=p_handoff_id;
  if not found or h.lender_name is distinct from p_lender_name or h.handshake_transfer_status is distinct from 'accepted'
    or h.status not in ('authorized','preparing','sent_to_lender') or h.authorized_at is null or coalesce(h.authorization_signature,'')=''
    or coalesce(h.authorization_version,'')=''
    or not coalesce(h.information_categories @> array['Identity information','Employment information','Income information','Relevant supporting documents'],false)
  then raise exception 'Current authorized lender handoff required' using errcode='42501';end if;
  select * into p from public.profiles where user_id=h.user_id;
  if not found or p.account_status is distinct from 'active' or p.kyc_status not in ('VERIFIED','COMPLETED')
    or not coalesce(p.consent_data_sharing_lenders,false)
  then raise exception 'Current borrower verification and sharing consent required' using errcode='42501';end if;
  if p_nonce is not null then
    perform pg_advisory_xact_lock(hashtextextended(h.id::text,801110));
    if (select count(*) from private.kyc_release_nonces where handoff_id=h.id and created_at>clock_timestamp()-interval '1 hour')>=10 then raise exception 'Preparation rate limit' using errcode='54000';end if;
    insert into private.kyc_release_nonces(nonce,handoff_id) values(p_nonce,h.id);
  end if;
  if (select count(*) from public.kyc_documents where user_id=h.user_id and validation_status<>'REJECTED')<>7 then
    raise exception 'Complete reviewed inventory required' using errcode='55000';end if;
  if exists(select 1 from public.kyc_documents d left join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
    left join private.marketplace_storage_scans s on s.object_id=o.id
    where d.user_id=h.user_id and d.validation_status<>'REJECTED' and (
      d.validation_status<>'VALID' or split_part(d.storage_path,'/',1)<>h.user_id::text or o.id is null
      or coalesce((o.metadata->>'size')::bigint,0) not between 1 and 5242880 or s.object_id is null or s.verdict<>'clean'
      or s.object_version is distinct from o.version or s.sha256 is null or s.definitions_at<clock_timestamp()-interval '48 hours'))
  then raise exception 'Current clean malware evidence required for every reviewed document' using errcode='55000';end if;
  select jsonb_agg(jsonb_build_object('document_id',d.id,'id',o.id,'version',o.version,'path',d.storage_path,'type',d.document_type,
    'side',d.document_side,'period',d.pay_period,'size',(o.metadata->>'size')::bigint,'sha256',s.sha256)
    order by d.document_type,d.document_side,d.pay_period,d.id)
  into docs from public.kyc_documents d join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
    join private.marketplace_storage_scans s on s.object_id=o.id
    where d.user_id=h.user_id and d.validation_status='VALID';
  if (select count(*) from jsonb_array_elements(docs)x where x->>'type'='NRC')<>2
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='NRC' and x->>'side'='FRONT')<>1
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='NRC' and x->>'side'='BACK')<>1
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='BANK_STATEMENT')<>1
    or (select count(*) from jsonb_array_elements(docs)x where x->>'type'='INTRODUCTORY_LETTER')<>1
    or (select count(distinct x->>'period') from jsonb_array_elements(docs)x where x->>'type'='PAYSLIP')<>3
    or (select sum((x->>'size')::bigint) from jsonb_array_elements(docs)x)>20971520
  then raise exception 'Package inventory limits' using errcode='55000';end if;
  fp:=encode(extensions.digest(convert_to(jsonb_build_object('documents',docs,'review',p.kyc_review_revision,
    'profile',p.updated_at,'consents',p.consents_updated_at,'handoff',h.updated_at)::text,'utf8'),'sha256'),'hex');
  return jsonb_build_object('handoff_id',h.id,'source_fingerprint',fp,'documents',docs,
    'borrower',jsonb_build_object('full_name',p.full_name,'nrc_number',p.nrc_number,'employee_number',p.employee_number,
      'employer',p.employer,'phone',p.phone,'gov_id_type',p.gov_id_type,'gov_id_number',p.gov_id_number));
end $$;
revoke all on function private.marketplace_kyc_release_context(uuid,text,uuid) from public,anon,authenticated;
grant execute on function private.marketplace_kyc_release_context(uuid,text,uuid) to service_role;


-- Assisted intake has the same two-sided identity contract. The upload endpoint
-- already records BANK_STATEMENT via record_manual_bank_statement; submission
-- validates that record but must not reject or insert it a second time.
create or replace function private.missing_kyc_requirements(details jsonb, documents jsonb)
returns text[]
language plpgsql stable set search_path=''
as $$
declare missing text[]:='{}'; k text; n integer; period text;
begin
  foreach k in array array['fullName','nrcNumber','phone','employer','employeeNumber'] loop
    if length(trim(coalesce(details->>k,'')))=0 then missing:=array_append(missing,'field:'||k); end if;
  end loop;
  if not exists(select 1 from jsonb_array_elements(documents)x where x->>'document_type'='NRC' and x->>'document_side'='FRONT') then missing:=array_append(missing,'doc:NRC:FRONT'); end if;
  if not exists(select 1 from jsonb_array_elements(documents)x where x->>'document_type'='NRC' and x->>'document_side'='BACK') then missing:=array_append(missing,'doc:NRC:BACK'); end if;
  foreach k in array array['BANK_STATEMENT','INTRODUCTORY_LETTER'] loop
    if not exists(select 1 from jsonb_array_elements(documents)x where x->>'document_type'=k) then missing:=array_append(missing,'doc:'||k); end if;
  end loop;
  for n in 1..3 loop
    period:=(date_trunc('month',current_date)-make_interval(months=>n))::date::text;
    if not exists(select 1 from jsonb_array_elements(documents)x where x->>'document_type'='PAYSLIP' and x->>'pay_period'=period) then
      missing:=array_append(missing,'doc:PAYSLIP:'||period);
    end if;
  end loop;
  return missing;
end $$;

create or replace function private.validate_kyc_exceptions(details jsonb, documents jsonb, exceptions jsonb)
returns void language plpgsql set search_path=''
as $$
declare k text; missing text[];
begin
  if jsonb_typeof(details) is distinct from 'object'
    or jsonb_typeof(documents) is distinct from 'array'
    or jsonb_array_length(documents)>7
    or jsonb_typeof(exceptions) is distinct from 'object' then
    raise exception 'Invalid intake';
  end if;
  missing:=private.missing_kyc_requirements(details,documents);
  foreach k in array missing loop
    if length(trim(coalesce(exceptions->>k,''))) not between 5 and 500 then
      raise exception 'Skip reason required for %',k;
    end if;
  end loop;
  for k in select jsonb_object_keys(exceptions) loop
    if not k=any(missing) then raise exception 'Unexpected exception: %',k; end if;
  end loop;
  if coalesce(details->>'nrcNumber','')<>'' and details->>'nrcNumber' !~ '^[0-9]{6}/[0-9]{2}/[0-9]$' then raise exception 'Invalid NRC'; end if;
  if coalesce(details->>'phone','')<>'' and details->>'phone' !~ '^\+?[0-9 -]{9,20}$' then raise exception 'Invalid phone'; end if;
  if length(coalesce(details->>'fullName',''))>100 or length(coalesce(details->>'employer',''))>150
    or length(coalesce(details->>'employeeNumber',''))>50 then raise exception 'Field too long'; end if;
  if (select count(distinct x->>'storage_path') from jsonb_array_elements(documents)x)<>jsonb_array_length(documents)
    or exists(select 1 from jsonb_array_elements(documents)x group by x->>'document_type',x->>'document_side',x->>'pay_period' having count(*)>1) then
    raise exception 'Duplicate documents';
  end if;
end $$;

revoke all on function private.missing_kyc_requirements(jsonb,jsonb), private.validate_kyc_exceptions(jsonb,jsonb,jsonb) from public,anon,authenticated;

create or replace function public.submit_assisted_kyc(
  _user_id uuid, _details jsonb, _documents jsonb, _expected_revision uuid, _exceptions jsonb
)
returns void language plpgsql security definer set search_path=''
as $$
declare p public.profiles; d jsonb; v_path text; v_kind text; v_side text;
begin
  perform public.require_assisted_kyc_target(_user_id);
  select * into strict p from public.profiles where user_id=_user_id for update;
  if _expected_revision is null or p.kyc_review_revision<>_expected_revision
    or p.kyc_status in ('VERIFIED','COMPLETED','IN_REVIEW') then
    raise exception 'Profile changed; refresh before submitting';
  end if;
  perform private.validate_kyc_exceptions(_details,_documents,_exceptions);
  perform pg_advisory_xact_lock(hashtextextended('assisted-nrc:'||(_details->>'nrcNumber'),0));
  if coalesce(_details->>'nrcNumber','')<>'' and exists(
    select 1 from public.profiles where nrc_number=_details->>'nrcNumber' and user_id<>_user_id
  ) then raise exception 'This NRC already belongs to another profile; use the existing profile'; end if;
  if jsonb_array_length(_documents)<>7
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC')<>2
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC' and x->>'document_side'='FRONT')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC' and x->>'document_side'='BACK')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='BANK_STATEMENT')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='INTRODUCTORY_LETTER')<>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3
    or (select count(distinct x->>'storage_path') from jsonb_array_elements(_documents)x)<>7
    or (select count(distinct x->>'pay_period') from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3 then
    raise exception 'Both NRC sides, bank statement, introductory letter and three payslips are required';
  end if;
  for d in select * from jsonb_array_elements(_documents) loop
    v_path:=d->>'storage_path';
    v_side:=d->>'document_side';
    v_kind:=case d->>'document_type'
      when 'NRC' then case v_side when 'FRONT' then 'nrc-front' when 'BACK' then 'nrc-back' else null end
      when 'BANK_STATEMENT' then 'bank-statement'
      when 'INTRODUCTORY_LETTER' then 'introductory-letter'
      when 'PAYSLIP' then 'payslip'
    end;
    if v_path is null or v_kind is null
      or v_path !~ ('^'||_user_id::text||'/'||v_kind||'-[0-9]{13}\.(pdf|png|jpe?g)$')
      or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=v_path) then
      raise exception 'Document is missing or assigned to the wrong customer';
    end if;
    if d->>'document_type'='BANK_STATEMENT' then
      if not exists(select 1 from public.kyc_documents where user_id=_user_id and document_type='BANK_STATEMENT'
        and storage_path=v_path and validation_status='PENDING') then
        raise exception 'The bank statement upload could not be confirmed';
      end if;
    elsif exists(select 1 from public.kyc_documents where storage_path=v_path) then
      raise exception 'Document was previously submitted';
    end if;
    if d->>'document_type'='PAYSLIP' and (d->>'pay_period' is null or
      (d->>'pay_period')::date not in (select (date_trunc('month',current_date)-make_interval(months=>n))::date from generate_series(1,3)n)) then
      raise exception 'Payslips must cover the three latest completed months';
    end if;
  end loop;
  update public.kyc_documents set validation_status='REJECTED',rejection_reason='Superseded by assisted submission',updated_at=now()
    where user_id=_user_id and validation_status<>'REJECTED' and document_type<>'BANK_STATEMENT';
  insert into public.kyc_documents(user_id,document_type,document_side,storage_path,pay_period,validation_status,uploaded_by,intake_source)
    select _user_id,x->>'document_type',x->>'document_side',x->>'storage_path',
      case when x->>'document_type'='PAYSLIP' then (x->>'pay_period')::date else null end,
      'PENDING',auth.uid(),'super_admin_assisted'
    from jsonb_array_elements(_documents)x
    where x->>'document_type'<>'BANK_STATEMENT';
  update public.profiles set full_name=trim(_details->>'fullName'),nrc_number=nullif(_details->>'nrcNumber',''),
    phone=_details->>'phone',employer=trim(_details->>'employer'),employee_number=trim(_details->>'employeeNumber'),
    kyc_submitted_at=now(),kyc_status='IN_REVIEW',kyc_signature=null
    where user_id=_user_id;
  insert into private.kyc_requirement_exceptions(user_id,exceptions) values(_user_id,_exceptions)
    on conflict(user_id) do update set exceptions=excluded.exceptions;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(auth.uid(),'super_admin','assisted_kyc_submitted',_user_id::text,'profiles',
      jsonb_build_object('document_count',jsonb_array_length(_documents),'exceptions',_exceptions,'source','super_admin_assisted'));
end $$;
revoke all on function public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb) from public,anon;
grant execute on function public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb) to authenticated;


-- Update the signed document-share ledger cardinality to include both NRC sides
-- and the admin-uploaded bank statement. Each item remains bound to its exact
-- immutable KYC document and Storage object version.
create or replace function private.issue_marketplace_document_share_grant(
  p_handoff_id uuid,p_lender_name text,p_access_channel text,p_request_id uuid,
  p_source_fingerprint text,p_items jsonb
) returns jsonb language plpgsql security definer set search_path=''
as $$
declare
  source_context jsonb;
  h public.application_handoffs%rowtype;
  grant_id uuid;
  issued_at timestamptz := clock_timestamp();
  item jsonb;
  item_count integer := 0;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted service required' using errcode='42501';
  end if;
  if p_handoff_id is null or p_request_id is null or p_access_channel is null or p_access_channel not in ('portal','api')
    or p_lender_name is null or length(btrim(p_lender_name)) not between 2 and 160
    or p_source_fingerprint is null or p_source_fingerprint !~ '^[a-f0-9]{64}$'
    or p_items is null or jsonb_typeof(p_items) is distinct from 'array'
    or jsonb_array_length(p_items) <> 7 then
    raise exception 'Invalid document-sharing request' using errcode='22023';
  end if;

  source_context := private.marketplace_kyc_release_context(p_handoff_id,p_lender_name,p_request_id);
  if source_context->>'source_fingerprint' is distinct from p_source_fingerprint
    or jsonb_array_length(source_context->'documents') <> 7 then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;

  select * into h from public.application_handoffs
    where id=p_handoff_id and lender_name=p_lender_name for share;
  if not found or h.authorized_at is null or coalesce(h.authorization_version,'')=''
    or coalesce(h.authorization_signature,'')='' then
    raise exception 'Signed handoff required' using errcode='42501';
  end if;

  for item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(item) is distinct from 'object'
      or coalesce(item->>'document_id','') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_id','') !~ '^[0-9a-f-]{36}$'
      or coalesce(item->>'storage_object_version','')=''
      or coalesce(item->>'sha256','') !~ '^[a-f0-9]{64}$'
      or coalesce(item->>'size_bytes','') !~ '^[0-9]+$' then
      raise exception 'Invalid document evidence' using errcode='22023';
    end if;
    if not exists (
      select 1 from public.kyc_documents d
      join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
      where d.id=(item->>'document_id')::uuid and d.user_id=h.user_id
        and d.validation_status='VALID'
        and o.id=(item->>'storage_object_id')::uuid
        and o.version=item->>'storage_object_version'
        and d.document_type=item->>'document_type'
        and d.document_side is not distinct from nullif(item->>'document_side','')
        and d.pay_period is not distinct from nullif(item->>'pay_period','')::date
        and coalesce((o.metadata->>'size')::bigint,0)=(item->>'size_bytes')::bigint
        and (item->>'size_bytes')::bigint between 1 and 5242880
    ) then raise exception 'Document version changed' using errcode='40001'; end if;
    item_count := item_count + 1;
  end loop;
  if item_count <> 7
    or (select count(distinct value->>'document_id') from jsonb_array_elements(p_items)) <> 7
    or (select count(distinct value->>'storage_object_id') from jsonb_array_elements(p_items)) <> 7 then
    raise exception 'Incomplete document set' using errcode='22023';
  end if;

  insert into private.marketplace_document_share_grants(
    handoff_id,lender_name,access_channel,request_id,authorization_version,
    authorized_at,source_fingerprint,status,created_at,expires_at
  ) values (
    p_handoff_id,p_lender_name,p_access_channel,p_request_id,h.authorization_version,
    h.authorized_at,p_source_fingerprint,'active',issued_at,issued_at+interval '10 minutes'
  ) returning id into grant_id;

  insert into private.marketplace_document_share_items(
    grant_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,size_bytes
  )
  select grant_id,(value->>'document_id')::uuid,(value->>'storage_object_id')::uuid,
    value->>'storage_object_version',value->>'sha256',value->>'document_type',
    nullif(value->>'pay_period','')::date,(value->>'size_bytes')::bigint
  from jsonb_array_elements(p_items);

  insert into private.marketplace_document_share_events(
    grant_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (
    grant_id,'grant_issued',p_access_channel,'marketplace_service',
    'marketplace-document-share',p_request_id,
    jsonb_build_object('source_fingerprint',p_source_fingerprint,'document_count',7)
  );
  return jsonb_build_object('grant_id',grant_id,'access_channel',p_access_channel,
    'issued_at',issued_at,'expires_at',issued_at+interval '10 minutes',
    'source_fingerprint',p_source_fingerprint);
end
$$;

create or replace function private.validate_marketplace_document_share_grant(
  p_grant_id uuid,p_access_channel text
) returns jsonb language plpgsql security definer set search_path=''
as $$
declare
  g private.marketplace_document_share_grants%rowtype;
  source_context jsonb;
  total_items integer;
  current_items integer;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted service required' using errcode='42501';
  end if;
  select * into g from private.marketplace_document_share_grants where id=p_grant_id for share;
  if not found or g.status<>'active' or g.expires_at<=clock_timestamp()
    or g.access_channel is distinct from p_access_channel then
    raise exception 'Grant unavailable' using errcode='42501';
  end if;
  source_context := private.marketplace_kyc_release_context(g.handoff_id,g.lender_name,null);
  if source_context->>'source_fingerprint' is distinct from g.source_fingerprint then
    raise exception 'Source authorization changed' using errcode='42501';
  end if;
  select count(*) into total_items from private.marketplace_document_share_items where grant_id=g.id;
  select count(*) into current_items
  from private.marketplace_document_share_items i
  join public.kyc_documents d on d.id=i.document_id
  join storage.objects o on o.id=i.storage_object_id and o.bucket_id='kyc-documents' and o.name=d.storage_path
  where i.grant_id=g.id
    and d.user_id=(select user_id from public.application_handoffs where id=g.handoff_id)
    and d.validation_status='VALID'
    and o.version=i.storage_object_version
    and coalesce((o.metadata->>'size')::bigint,0)=i.size_bytes;
  if total_items<>7 or current_items<>total_items then
    raise exception 'Document inventory changed' using errcode='40001';
  end if;
  return jsonb_build_object('grant_id',g.id,'handoff_id',g.handoff_id,
    'lender_name',g.lender_name,'access_channel',g.access_channel,
    'expires_at',g.expires_at,'source_fingerprint',g.source_fingerprint,
    'document_count',total_items);
end
$$;

create or replace function private.record_marketplace_document_share_event(
  p_grant_id uuid,p_event_type text,p_access_channel text,p_actor_type text,
  p_actor_reference text,p_request_id uuid,p_item_id uuid default null,
  p_metadata jsonb default '{}'::jsonb
) returns void language plpgsql security definer set search_path=''
as $$
declare g private.marketplace_document_share_grants%rowtype;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Trusted service required' using errcode='42501';
  end if;
  if p_event_type is null or p_access_channel is null or p_actor_type is null or p_request_id is null then
    raise exception 'Invalid event' using errcode='22023';
  end if;
  if p_event_type not in ('document_viewed','document_downloaded','access_denied','grant_revoked','grant_expired','grant_consumed','source_revalidation_failed') then
    raise exception 'Invalid event type' using errcode='22023';
  end if;
  if p_access_channel not in ('portal','api') or p_actor_type not in ('marketplace_service','handshake_staff','lender_api','system') then
    raise exception 'Invalid event actor or channel' using errcode='22023';
  end if;
  if p_actor_reference is not null and p_actor_reference !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and p_actor_reference not in ('marketplace-document-share','system') then
    raise exception 'Invalid actor reference' using errcode='22023';
  end if;
  if jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) is distinct from 'object' then
    raise exception 'Invalid event metadata' using errcode='22023';
  end if;
  if exists (
    select 1 from jsonb_each(coalesce(p_metadata,'{}'::jsonb)) entry
    where entry.key not in ('result','reason_code','source_fingerprint','document_count','byte_count','duration_ms','correlation_id','http_status')
      or jsonb_typeof(entry.value) in ('object','array')
      or length(entry.value::text)>256
  ) then raise exception 'Invalid event metadata' using errcode='22023'; end if;
  if p_event_type in ('document_viewed','document_downloaded') and p_item_id is null then
    raise exception 'Document item required' using errcode='22023';
  end if;
  if p_event_type not in ('document_viewed','document_downloaded') and p_item_id is not null then
    raise exception 'Unexpected document item' using errcode='22023';
  end if;

  select * into g from private.marketplace_document_share_grants where id=p_grant_id for update;
  if not found or g.access_channel is distinct from p_access_channel or g.request_id is distinct from p_request_id then
    raise exception 'Grant unavailable' using errcode='42501';
  end if;
  if p_item_id is not null and not exists (
    select 1 from private.marketplace_document_share_items where id=p_item_id and grant_id=g.id
  ) then raise exception 'Item not in grant' using errcode='42501'; end if;
  if p_event_type in ('document_viewed','document_downloaded')
    and (g.status<>'active' or g.expires_at<=clock_timestamp()) then
    raise exception 'Grant not active' using errcode='42501';
  end if;
  if p_event_type='grant_revoked' and g.status<>'active' then
    raise exception 'Grant not active' using errcode='42501';
  end if;
  -- Completion may be recorded after the short grant expires: the package was
  -- revalidated immediately before streaming, and the event is server-only.
  if p_event_type='grant_consumed' and g.status<>'active' then
    raise exception 'Grant not active' using errcode='42501';
  end if;
  if p_event_type='grant_revoked' then
    update private.marketplace_document_share_grants set status='revoked',revoked_at=clock_timestamp()
      where id=g.id and status='active';
  elsif p_event_type='grant_consumed' then
    update private.marketplace_document_share_grants set status='consumed',consumed_at=clock_timestamp()
      where id=g.id and status='active' and expires_at>clock_timestamp();
  end if;
  insert into private.marketplace_document_share_events(
    grant_id,grant_item_id,event_type,access_channel,actor_type,actor_reference,request_id,metadata
  ) values (g.id,p_item_id,p_event_type,p_access_channel,p_actor_type,p_actor_reference,p_request_id,coalesce(p_metadata,'{}'::jsonb));
end
$$;


revoke all on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function private.validate_marketplace_document_share_grant(uuid,text) from public,anon,authenticated;
revoke all on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function private.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb) to service_role;
grant execute on function private.validate_marketplace_document_share_grant(uuid,text) to service_role;
grant execute on function private.record_marketplace_document_share_event(uuid,text,text,text,text,uuid,uuid,jsonb) to service_role;


-- Compliance completion must verify the seven-record inventory, including both
-- independently stored NRC sides and the admin-uploaded bank statement.
create or replace function private.review_kyc_verification(_user_id uuid, _status text, _reason text)
returns void
language plpgsql security definer set search_path=''
as $$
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
  ) then raise exception 'Review requires both NRC sides, a bank statement, three payslips and an introductory letter'; end if;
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
end
$$;
revoke all on function private.review_kyc_verification(uuid,text,text) from public,anon;
grant execute on function private.review_kyc_verification(uuid,text,text) to authenticated;


-- Assisted intake may intentionally omit a document only when its matching skip
-- reason is recorded. Supplied bank statements are already inserted by the upload
-- endpoint, so this function validates the row without attempting a duplicate insert.
create or replace function public.submit_assisted_kyc(
  _user_id uuid, _details jsonb, _documents jsonb, _expected_revision uuid, _exceptions jsonb
)
returns void language plpgsql security definer set search_path=''
as $$
declare p public.profiles; d jsonb; v_path text; v_kind text; v_side text;
begin
  perform public.require_assisted_kyc_target(_user_id);
  select * into strict p from public.profiles where user_id=_user_id for update;
  if _expected_revision is null or p.kyc_review_revision<>_expected_revision
    or p.kyc_status in ('VERIFIED','COMPLETED','IN_REVIEW') then
    raise exception 'Profile changed; refresh before submitting';
  end if;
  perform private.validate_kyc_exceptions(_details,_documents,_exceptions);
  perform pg_advisory_xact_lock(hashtextextended('assisted-nrc:'||(_details->>'nrcNumber'),0));
  if coalesce(_details->>'nrcNumber','')<>'' and exists(
    select 1 from public.profiles where nrc_number=_details->>'nrcNumber' and user_id<>_user_id
  ) then raise exception 'This NRC already belongs to another profile; use the existing profile'; end if;
  if (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC')>2
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC' and x->>'document_side'='FRONT')>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC' and x->>'document_side'='BACK')>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='BANK_STATEMENT')>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='INTRODUCTORY_LETTER')>1
    or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')>3 then
    raise exception 'Duplicate or excess KYC documents supplied';
  end if;
  for d in select * from jsonb_array_elements(_documents) loop
    v_path:=d->>'storage_path';
    v_side:=d->>'document_side';
    v_kind:=case d->>'document_type'
      when 'NRC' then case v_side when 'FRONT' then 'nrc-front' when 'BACK' then 'nrc-back' else null end
      when 'BANK_STATEMENT' then 'bank-statement'
      when 'INTRODUCTORY_LETTER' then 'introductory-letter'
      when 'PAYSLIP' then 'payslip'
    end;
    if v_path is null or v_kind is null
      or v_path !~ ('^'||_user_id::text||'/'||v_kind||'-[0-9]{13}\.(pdf|png|jpe?g)$')
      or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=v_path) then
      raise exception 'Document is missing or assigned to the wrong customer';
    end if;
    if d->>'document_type'='BANK_STATEMENT' then
      if not exists(select 1 from public.kyc_documents where user_id=_user_id and document_type='BANK_STATEMENT'
        and storage_path=v_path and validation_status='PENDING') then
        raise exception 'The bank statement upload could not be confirmed';
      end if;
    elsif exists(select 1 from public.kyc_documents where storage_path=v_path) then
      raise exception 'Document was previously submitted';
    end if;
    if d->>'document_type'='PAYSLIP' and (
      d->>'pay_period' is null or
      (d->>'pay_period')::date not in (
        select (date_trunc('month',current_date)-make_interval(months=>n))::date from generate_series(1,3)n
      )
    ) then raise exception 'Payslips must cover the three latest completed months'; end if;
  end loop;
  update public.kyc_documents set validation_status='REJECTED',rejection_reason='Superseded by assisted submission',updated_at=now()
    where user_id=_user_id and validation_status<>'REJECTED' and document_type<>'BANK_STATEMENT';
  insert into public.kyc_documents(user_id,document_type,document_side,storage_path,pay_period,validation_status,uploaded_by,intake_source)
    select _user_id,x->>'document_type',x->>'document_side',x->>'storage_path',
      case when x->>'document_type'='PAYSLIP' then (x->>'pay_period')::date else null end,
      'PENDING',auth.uid(),'super_admin_assisted'
    from jsonb_array_elements(_documents)x
    where x->>'document_type'<>'BANK_STATEMENT';
  update public.profiles set full_name=trim(_details->>'fullName'),nrc_number=nullif(_details->>'nrcNumber',''),
    phone=_details->>'phone',employer=trim(_details->>'employer'),employee_number=trim(_details->>'employeeNumber'),
    kyc_submitted_at=now(),kyc_status='IN_REVIEW',kyc_signature=null
    where user_id=_user_id;
  insert into private.kyc_requirement_exceptions(user_id,exceptions) values(_user_id,_exceptions)
    on conflict(user_id) do update set exceptions=excluded.exceptions;
  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    values(auth.uid(),'super_admin','assisted_kyc_submitted',_user_id::text,'profiles',
      jsonb_build_object('document_count',jsonb_array_length(_documents),'exceptions',_exceptions,'source','super_admin_assisted'));
end $$;
revoke all on function public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb) from public,anon;
grant execute on function public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb) to authenticated;

create or replace function public.kyc_approval_requirements(_user_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare p public.profiles; docs jsonb; details jsonb;
begin
  perform private.require_interactive_session();
  if not coalesce(private.has_role('super_admin'),false) then raise exception 'Super admin required'; end if;
  select * into strict p from public.profiles where user_id=_user_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'document_type',document_type,'document_side',document_side,'pay_period',pay_period
  )),'[]') into docs
  from public.kyc_documents where user_id=_user_id and validation_status<>'REJECTED';
  details:=jsonb_build_object('fullName',p.full_name,'nrcNumber',p.nrc_number,'phone',p.phone,
    'employer',p.employer,'employeeNumber',p.employee_number);
  return jsonb_build_object('missing',private.missing_kyc_requirements(details,docs),
    'saved',coalesce((select exceptions from private.kyc_requirement_exceptions where user_id=_user_id),'{}'),
    'revision',p.kyc_review_revision);
end $$;
revoke all on function public.kyc_approval_requirements(uuid) from public,anon;
grant execute on function public.kyc_approval_requirements(uuid) to authenticated;
