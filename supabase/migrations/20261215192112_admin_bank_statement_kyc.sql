-- Replace applicant government-ID uploads with an admin-uploaded bank statement.
-- Historical GOV_ID records remain readable; new intake requires BANK_STATEMENT.

create or replace function public.is_valid_kyc_storage_object_name(object_name text)
returns boolean
language sql
immutable
set search_path=''
as $$
 select object_name ~* '^(nrc|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}\.(pdf|png|jpe?g)$'
$$;

create or replace function private.missing_kyc_requirements(details jsonb, documents jsonb)
returns text[]
language plpgsql
stable
set search_path=''
as $$
declare missing text[]:='{}'; k text; n integer; period text;
begin
 foreach k in array array['fullName','nrcNumber','phone','employer','employeeNumber'] loop
  if length(trim(coalesce(details->>k,'')))=0 then missing:=array_append(missing,'field:'||k); end if;
 end loop;
 foreach k in array array['NRC','BANK_STATEMENT','INTRODUCTORY_LETTER'] loop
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
returns void
language plpgsql
set search_path=''
as $$
declare k text; missing text[];
begin
 if jsonb_typeof(details) is distinct from 'object'
 or jsonb_typeof(documents) is distinct from 'array'
 or jsonb_array_length(documents)>6
 or jsonb_typeof(exceptions) is distinct from 'object' then
  raise exception 'Invalid intake';
 end if;
 missing:=private.missing_kyc_requirements(details,documents);
 foreach k in array missing loop
  if length(trim(coalesce(exceptions->>k,''))) not between 5 and 500 then raise exception 'Skip reason required for %',k; end if;
 end loop;
 for k in select jsonb_object_keys(exceptions) loop
  if not k=any(missing) then raise exception 'Unexpected exception: %',k; end if;
 end loop;
 if coalesce(details->>'nrcNumber','')<>'' and details->>'nrcNumber' !~ '^[0-9]{6}/[0-9]{2}/[0-9]$' then raise exception 'Invalid NRC'; end if;
 if coalesce(details->>'phone','')<>'' and details->>'phone' !~ '^\+?[0-9 -]{9,20}$' then raise exception 'Invalid phone'; end if;
 if length(coalesce(details->>'fullName',''))>100 or length(coalesce(details->>'employer',''))>150
 or length(coalesce(details->>'employeeNumber',''))>50 then raise exception 'Field too long'; end if;
 if (select count(distinct x->>'storage_path') from jsonb_array_elements(documents)x)<>jsonb_array_length(documents)
 or exists(select 1 from jsonb_array_elements(documents)x group by x->>'document_type',x->>'pay_period' having count(*)>1) then
  raise exception 'Duplicate documents';
 end if;
end $$;

revoke all on function private.missing_kyc_requirements(jsonb,jsonb), private.validate_kyc_exceptions(jsonb,jsonb,jsonb) from public,anon,authenticated;

create or replace function public.require_manual_bank_statement_target(_user_id uuid)
returns void
language plpgsql
security definer
set search_path=''
as $$
begin
 perform private.require_interactive_session();
 if not (coalesce(private.has_role('admin'),false) or coalesce(private.has_role('super_admin'),false)) then
  raise exception 'Riverbanc admin required' using errcode='42501';
 end if;
 if _user_id is null
 or not exists(select 1 from public.profiles where user_id=_user_id and account_status='active')
 or private.is_privileged_role(_user_id) then
  raise exception 'Active borrower profile required';
 end if;
 if exists(select 1 from public.profiles where user_id=_user_id and kyc_status in ('VERIFIED','COMPLETED')) then
  raise exception 'Completed verification cannot be changed';
 end if;
end $$;
revoke all on function public.require_manual_bank_statement_target(uuid) from public,anon;
grant execute on function public.require_manual_bank_statement_target(uuid) to authenticated;

create or replace function public.record_manual_bank_statement(_user_id uuid, _storage_path text)
returns void
language plpgsql
security definer
set search_path=''
as $$
declare v_document_id uuid;
begin
 perform public.require_manual_bank_statement_target(_user_id);
 if _storage_path is null
 or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}\.(pdf|png|jpe?g)$')
 or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=_storage_path)
 or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
  raise exception 'Bank statement is missing or assigned to the wrong customer';
 end if;
 update public.kyc_documents
 set validation_status='REJECTED', rejection_reason='Superseded by a newer admin upload', updated_at=now()
 where user_id=_user_id and document_type in ('BANK_STATEMENT','GOV_ID') and validation_status<>'REJECTED';
 insert into public.kyc_documents(user_id,document_type,storage_path,validation_status,uploaded_by,intake_source)
 values(_user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'manual_admin_upload')
 returning id into v_document_id;
 insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
 values(auth.uid(),case when private.has_role('super_admin') then 'super_admin' else 'admin' end,
  'manual_bank_statement_uploaded',v_document_id::text,'kyc_documents',
  jsonb_build_object('document_type','BANK_STATEMENT','target_user_id',_user_id,'source','admin_manual'));
end $$;
revoke all on function public.record_manual_bank_statement(uuid,text) from public,anon;
grant execute on function public.record_manual_bank_statement(uuid,text) to authenticated;

create or replace function public.submit_assisted_kyc(
 _user_id uuid, _details jsonb, _documents jsonb, _expected_revision uuid, _exceptions jsonb
)
returns void
language plpgsql
security definer
set search_path=''
as $$
declare p public.profiles; d jsonb; v_path text; v_kind text;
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
 if (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC')<>1
 or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='BANK_STATEMENT')<>1
 or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='INTRODUCTORY_LETTER')<>1
 or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3
 or (select count(distinct x->>'storage_path') from jsonb_array_elements(_documents)x)<>6
 or (select count(distinct x->>'pay_period') from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3 then
  raise exception 'Required document types or distinct payslip months are missing';
 end if;
 for d in select * from jsonb_array_elements(_documents) loop
  v_path:=d->>'storage_path';
  v_kind:=case d->>'document_type'
   when 'NRC' then 'nrc'
   when 'BANK_STATEMENT' then 'bank-statement'
   when 'INTRODUCTORY_LETTER' then 'introductory-letter'
   when 'PAYSLIP' then 'payslip'
  end;
  if v_path is null or v_kind is null
   or v_path !~ ('^'||_user_id::text||'/'||v_kind||'-[0-9]{13}\.(pdf|png|jpe?g)$')
   or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=v_path)
   or exists(select 1 from public.kyc_documents where storage_path=v_path) then
   raise exception 'Document is missing, previously submitted or assigned to the wrong customer';
  end if;
  if d->>'document_type'='PAYSLIP' and (d->>'pay_period' is null or
   (d->>'pay_period')::date not in (select (date_trunc('month',current_date)-make_interval(months=>n))::date from generate_series(1,3)n)) then
   raise exception 'Payslips must cover the three latest completed months';
  end if;
 end loop;
 update public.kyc_documents set validation_status='REJECTED',rejection_reason='Superseded by assisted submission',updated_at=now()
 where user_id=_user_id and validation_status<>'REJECTED';
 insert into public.kyc_documents(user_id,document_type,storage_path,pay_period,validation_status,uploaded_by,intake_source)
 select _user_id,x->>'document_type',x->>'storage_path',
  case when x->>'document_type'='PAYSLIP' then (x->>'pay_period')::date else null end,
  'PENDING',auth.uid(),'super_admin_assisted'
 from jsonb_array_elements(_documents)x;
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

create or replace function private.submit_kyc_verification(_details jsonb,_documents jsonb)
returns void
language plpgsql
security definer
set search_path=''
as $$
declare v_user uuid:=auth.uid(); v_profile public.profiles; d jsonb; v_path text;
begin
 if v_user is null or not private.is_account_active() then raise exception 'Active account required'; end if;
 if private.is_privileged_role(v_user) and coalesce(auth.jwt()->>'aal','')<>'aal2' then raise exception 'MFA required'; end if;
 select * into strict v_profile from public.profiles where user_id=v_user for update;
 if v_profile.kyc_status in ('VERIFIED','COMPLETED') then raise exception 'Verification is already complete'; end if;
 if jsonb_typeof(_details) is distinct from 'object' or jsonb_typeof(_documents) is distinct from 'array'
 or jsonb_array_length(_documents)<>5 then raise exception 'Five customer-uploaded verification documents required'; end if;
 if length(trim(coalesce(_details->>'fullName',''))) not between 2 and 100
 or coalesce(_details->>'nrcNumber','') !~ '^[0-9]{6}/[0-9]{2}/[0-9]$'
 or coalesce(_details->>'phone','') !~ '^\+?[0-9 -]{9,20}$'
 or length(trim(coalesce(_details->>'employer',''))) not between 2 and 150
 or length(trim(coalesce(_details->>'employeeNumber',''))) not between 1 and 50
 or lower(trim(coalesce(_details->>'signatureName',''))) <> lower(trim(coalesce(_details->>'fullName',''))) then
  raise exception 'Complete the required identity and employment fields and sign with your full name';
 end if;
 if (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='NRC')<>1
 or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='INTRODUCTORY_LETTER')<>1
 or (select count(*) from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3
 or exists(select 1 from jsonb_array_elements(_documents)x where x->>'document_type' in ('GOV_ID','BANK_STATEMENT')) then
  raise exception 'Required customer-uploaded document types are missing or invalid';
 end if;
 if (select count(*) from public.kyc_documents d
  where d.user_id=v_user and d.document_type='BANK_STATEMENT' and d.validation_status='PENDING'
   and public.is_valid_kyc_storage_object_name(split_part(d.storage_path,'/',2))
   and exists(select 1 from storage.objects o where o.bucket_id='kyc-documents' and o.name=d.storage_path))<>1 then
  raise exception 'A Riverbanc admin must upload a bank statement before KYC submission';
 end if;
 for d in select * from jsonb_array_elements(_documents) loop
  v_path:=d->>'storage_path';
  if v_path is null or split_part(v_path,'/',1)<>v_user::text
   or array_length(string_to_array(v_path,'/'),1)<>2
   or not public.is_valid_kyc_storage_object_name(split_part(v_path,'/',2))
   or not exists(select 1 from storage.objects where bucket_id='kyc-documents' and name=v_path) then
   raise exception 'An uploaded document could not be verified';
  end if;
  if d->>'document_type'='PAYSLIP' and (
   (d->>'pay_period')::date not in (select (date_trunc('month',current_date)-make_interval(months=>n))::date from generate_series(1,3)n)
   or coalesce((d->>'ocr_confidence')::numeric,0)<70) then
   raise exception 'Three latest completed payslip months required';
  end if;
 end loop;
 if (select count(distinct x->>'storage_path') from jsonb_array_elements(_documents)x)<>5
 or (select count(distinct x->>'pay_period') from jsonb_array_elements(_documents)x where x->>'document_type'='PAYSLIP')<>3 then
  raise exception 'Duplicate documents or payslip periods';
 end if;
 update public.kyc_documents set validation_status='REJECTED',rejection_reason='Superseded by a new submission',updated_at=now()
 where user_id=v_user and validation_status<>'REJECTED' and document_type<>'BANK_STATEMENT';
 insert into public.kyc_documents(user_id,document_type,storage_path,pay_period,ocr_period,ocr_confidence,validation_status)
 select v_user,x->>'document_type',x->>'storage_path',(x->>'pay_period')::date,x->>'ocr_period',(x->>'ocr_confidence')::numeric,'PENDING'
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
returns void
language sql
security invoker
set search_path=''
as $$ select private.submit_kyc_verification(_details,_documents); $$;
revoke all on function public.submit_kyc_verification(jsonb,jsonb) from public,anon;
grant execute on function public.submit_kyc_verification(jsonb,jsonb) to authenticated;
