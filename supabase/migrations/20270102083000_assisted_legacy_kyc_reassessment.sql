-- Reassess legacy completed profiles through the same current evidence and approval gates.
-- No historical upload is promoted to a KYC document or treated as independently verified.


-- Align server-side assisted KYC upload permissions with the existing
-- Support/Compliance permission model: only Support roles with both edit and
-- upload capability can intake; Compliance retains independent review authority.
create or replace function public.require_assisted_kyc_target(_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform private.require_interactive_session();
  if not (
    coalesce(private.has_role('super_admin'),false)
    or coalesce(private.has_role('admin'),false)
    or coalesce(private.has_role('data_entry_team'),false)
  ) then
    raise exception 'Customer Support KYC intake permission required' using errcode='42501';
  end if;

  if _user_id is null
    or not exists(select 1 from public.profiles where user_id=_user_id and account_status='active')
    or private.is_privileged_role(_user_id) then
    raise exception 'Active borrower profile required' using errcode='42501';
  end if;

  if exists(
    select 1 from public.profiles
    where user_id=_user_id and kyc_status in ('VERIFIED','COMPLETED','IN_REVIEW')
  ) then
    raise exception 'This profile is already verified or under review' using errcode='42501';
  end if;
end;
$function$;
revoke all on function public.require_assisted_kyc_target(uuid) from public,anon;
grant execute on function public.require_assisted_kyc_target(uuid) to authenticated;

create or replace function public.require_manual_bank_statement_target(_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform private.require_interactive_session();
  if not (
    coalesce(private.has_role('super_admin'),false)
    or coalesce(private.has_role('admin'),false)
    or coalesce(private.has_role('data_entry_team'),false)
  ) then
    raise exception 'Customer Support KYC upload permission required' using errcode='42501';
  end if;

  if _user_id is null
    or not exists(select 1 from public.profiles where user_id=_user_id and account_status='active')
    or private.is_privileged_role(_user_id) then
    raise exception 'Active borrower profile required' using errcode='42501';
  end if;

  if exists(
    select 1 from public.profiles
    where user_id=_user_id and kyc_status in ('VERIFIED','COMPLETED')
  ) then
    raise exception 'Completed verification cannot be changed' using errcode='42501';
  end if;
end;
$function$;
revoke all on function public.require_manual_bank_statement_target(uuid) from public,anon;
grant execute on function public.require_manual_bank_statement_target(uuid) to authenticated;

create or replace function public.require_assisted_kyc_reassessment_target(_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare p public.profiles;
begin
  perform private.require_interactive_session();
  if auth.uid() is null or not private.is_account_active()
    or coalesce(auth.jwt()->>'aal','') <> 'aal2'
    or not coalesce(private.has_role('super_admin'),false) then
    raise exception 'MFA Super Admin session required' using errcode='42501';
  end if;

  select * into p from public.profiles where user_id=_user_id;
  if not found or p.account_status is distinct from 'active'
    or p.kyc_status not in ('COMPLETED','VERIFIED')
    or private.is_privileged_role(_user_id) then
    raise exception 'Only an active, previously completed borrower can be reassessed' using errcode='42501';
  end if;
end;
$function$;
revoke all on function public.require_assisted_kyc_reassessment_target(uuid) from public,anon;
grant execute on function public.require_assisted_kyc_reassessment_target(uuid) to authenticated;

-- The uploader stores every document in the scoped R2 registry. This function
-- links a reassessment bank statement to its registered R2 object; it does not
-- supersede existing evidence until the full seven-document submission commits.
create or replace function public.record_manual_bank_statement_reassessment(
  _user_id uuid,
  _storage_path text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_document_id uuid;
  v_profile public.profiles;
begin
  perform public.require_assisted_kyc_reassessment_target(_user_id);

  select * into v_profile from public.profiles where user_id=_user_id for update;
  if not found then raise exception 'Borrower profile unavailable'; end if;

  if _storage_path is null
    or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}[.](pdf|png|jpe?g)$')
    or not exists(
      select 1 from private.marketplace_kyc_r2_upload_objects r
      where r.user_id=_user_id and r.object_key=_storage_path
        and r.document_type='BANK_STATEMENT' and r.document_side is null
        and r.status='uploaded' and r.document_id is null
        and r.etag is not null and r.byte_length between 1 and 5242880
        and r.sha256 ~ '^[0-9a-f]{64}$'
    )
    or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
    raise exception 'Registered bank statement upload is missing or assigned to the wrong customer';
  end if;

  insert into public.kyc_documents(
    user_id,document_type,storage_path,validation_status,uploaded_by,intake_source
  ) values (
    _user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'super_admin_assisted_reassessment'
  ) returning id into v_document_id;

  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(
    auth.uid(),'super_admin','legacy_kyc_reassessment_bank_statement_uploaded',
    v_document_id::text,'kyc_documents',
    jsonb_build_object('target_user_id',_user_id,'storage_path',_storage_path,'storage_provider','cloudflare_r2')
  );

  return v_document_id;
end;
$function$;
revoke all on function public.record_manual_bank_statement_reassessment(uuid,text) from public,anon;
grant execute on function public.record_manual_bank_statement_reassessment(uuid,text) to authenticated;

create or replace function public.submit_assisted_kyc_reassessment(
  _user_id uuid,
  _details jsonb,
  _documents jsonb,
  _expected_revision uuid,
  _exceptions jsonb,
  _reassessment_reason text
) returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  p public.profiles;
  d jsonb;
  v_path text;
  v_kind text;
  v_side text;
  v_period date;
  v_bank_count integer;
  v_nrc_front_count integer;
  v_nrc_back_count integer;
  v_intro_count integer;
  v_payslip_count integer;
  v_period_count integer;
begin
  perform public.require_assisted_kyc_reassessment_target(_user_id);

  select * into p from public.profiles where user_id=_user_id for update;
  if not found or p.kyc_review_revision is distinct from _expected_revision then
    raise exception 'Profile changed; refresh before submitting reassessment' using errcode='40001';
  end if;
  if length(btrim(coalesce(_reassessment_reason,''))) not between 10 and 1000 then
    raise exception 'A reassessment reason of at least 10 characters is required' using errcode='22023';
  end if;

  perform private.validate_kyc_exceptions(_details,_documents,_exceptions);
  if coalesce(jsonb_typeof(_documents),'') <> 'array'
    or jsonb_array_length(_documents) <> 7
    or coalesce(_exceptions,'null'::jsonb) <> '{}'::jsonb then
    raise exception 'A full reassessment requires all seven current KYC documents with no exceptions' using errcode='55000';
  end if;

  select
    count(*) filter(where x->>'document_type'='NRC' and x->>'document_side'='FRONT'),
    count(*) filter(where x->>'document_type'='NRC' and x->>'document_side'='BACK'),
    count(*) filter(where x->>'document_type'='BANK_STATEMENT'),
    count(*) filter(where x->>'document_type'='INTRODUCTORY_LETTER'),
    count(*) filter(where x->>'document_type'='PAYSLIP'),
    count(distinct (x->>'pay_period')::date) filter(where x->>'document_type'='PAYSLIP')
  into v_nrc_front_count,v_nrc_back_count,v_bank_count,v_intro_count,v_payslip_count,v_period_count
  from jsonb_array_elements(_documents) x;

  if v_nrc_front_count<>1 or v_nrc_back_count<>1 or v_bank_count<>1
    or v_intro_count<>1 or v_payslip_count<>3 or v_period_count<>3 then
    raise exception 'A reassessment requires NRC front and back, one bank statement, one introductory letter and three distinct payslip periods' using errcode='55000';
  end if;

  if coalesce(_details->>'fullName','') !~ '[[:alnum:]]'
    or coalesce(_details->>'nrcNumber','') !~ '^[0-9]{6}/[0-9]{2}/[0-9]$'
    or coalesce(_details->>'phone','') !~ '^[+]?[0-9 -]{9,20}$'
    or length(btrim(coalesce(_details->>'employer',''))) < 2
    or length(btrim(coalesce(_details->>'employeeNumber',''))) < 1 then
    raise exception 'Complete and validate all borrower identity and employment details before reassessment' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('assisted-nrc:'||(_details->>'nrcNumber'),0));
  if exists(
    select 1 from public.profiles
    where nrc_number=_details->>'nrcNumber' and user_id<>_user_id
  ) then
    raise exception 'This NRC already belongs to another profile';
  end if;

  for d in select * from jsonb_array_elements(_documents) loop
    v_path:=d->>'storage_path';
    v_side:=d->>'document_side';
    v_period:=case when d->>'document_type'='PAYSLIP' then (d->>'pay_period')::date else null end;
    v_kind:=case d->>'document_type'
      when 'NRC' then case v_side when 'FRONT' then 'nrc-front' when 'BACK' then 'nrc-back' else null end
      when 'BANK_STATEMENT' then 'bank-statement'
      when 'INTRODUCTORY_LETTER' then 'introductory-letter'
      when 'PAYSLIP' then 'payslip'
      else null
    end;

    if v_path is null or v_kind is null
      or v_path !~ ('^'||_user_id::text||'/'||v_kind||'-[0-9]{13}[.](pdf|png|jpe?g)$') then
      raise exception 'Document path is invalid or assigned to the wrong customer';
    end if;

    if not exists(
      select 1 from private.marketplace_kyc_r2_upload_objects r
      where r.user_id=_user_id and r.object_key=v_path
        and r.document_type=d->>'document_type'
        and r.document_side is not distinct from v_side
        and (r.pay_period is null or r.pay_period is not distinct from v_period)
        and r.etag is not null and r.byte_length between 1 and 5242880
        and r.sha256 ~ '^[0-9a-f]{64}$'
        and (
          (d->>'document_type'='BANK_STATEMENT' and r.status='linked'
            and exists(select 1 from public.kyc_documents bd
              where bd.id=r.document_id and bd.user_id=_user_id
                and bd.storage_path=v_path and bd.document_type='BANK_STATEMENT'
                and bd.validation_status='PENDING' and bd.storage_provider='cloudflare_r2'))
          or
          (d->>'document_type'<>'BANK_STATEMENT' and r.status='uploaded' and r.document_id is null
            and not exists(select 1 from public.kyc_documents old where old.storage_path=v_path))
        )
    ) then
      raise exception 'A current registered R2 upload is missing or does not match the submitted document metadata';
    end if;

    if d->>'document_type'='PAYSLIP'
      and (v_period is null or not public.is_allowed_payslip_period(v_period,public.current_application_date())) then
      raise exception 'Payslips must cover the three latest completed months';
    end if;
  end loop;

  -- Do not supersede any prior evidence until all seven new uploads have passed validation.
  update public.kyc_documents old
  set validation_status='REJECTED',
      rejection_reason='Superseded by a complete assisted KYC reassessment',
      updated_at=now()
  where old.user_id=_user_id and old.validation_status<>'REJECTED'
    and not exists(
      select 1 from jsonb_array_elements(_documents) x
      where x->>'storage_path'=old.storage_path
    );

  insert into public.kyc_documents(
    user_id,document_type,document_side,storage_path,pay_period,
    validation_status,uploaded_by,intake_source
  )
  select _user_id,x->>'document_type',x->>'document_side',x->>'storage_path',
    case when x->>'document_type'='PAYSLIP' then (x->>'pay_period')::date else null end,
    'PENDING',auth.uid(),'super_admin_assisted_reassessment'
  from jsonb_array_elements(_documents) x
  where x->>'document_type'<>'BANK_STATEMENT';

  update public.profiles
  set full_name=trim(_details->>'fullName'),
      nrc_number=_details->>'nrcNumber',
      phone=_details->>'phone',
      employer=trim(_details->>'employer'),
      employee_number=trim(_details->>'employeeNumber'),
      kyc_submitted_at=now(),
      kyc_status='IN_REVIEW',
      kyc_signature=null
  where user_id=_user_id;

  insert into private.kyc_requirement_exceptions(user_id,exceptions)
  values(_user_id,'{}'::jsonb)
  on conflict(user_id) do update set exceptions='{}'::jsonb;

  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(
    auth.uid(),'super_admin','assisted_kyc_reassessment_submitted',_user_id::text,'profiles',
    jsonb_build_object(
      'previous_status',p.kyc_status,
      'document_count',jsonb_array_length(_documents),
      'reassessment_reason',btrim(_reassessment_reason),
      'source','super_admin_assisted_reassessment'
    )
  );

  insert into public.notifications(user_id,title,message)
  values(
    _user_id,'Verification reassessment started',
    'Your previous verification is being reassessed. Please provide any further information requested by Riverbanc.'
  );
end;
$function$;
revoke all on function public.submit_assisted_kyc_reassessment(uuid,jsonb,jsonb,uuid,jsonb,text) from public,anon;
grant execute on function public.submit_assisted_kyc_reassessment(uuid,jsonb,jsonb,uuid,jsonb,text) to authenticated;


-- Existing admin bank-statement upload must recognise registered R2 objects,
-- not only objects in Supabase Storage.
create or replace function public.record_manual_bank_statement(
  _user_id uuid,
  _storage_path text
) returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_document_id uuid;
begin
  perform public.require_manual_bank_statement_target(_user_id);

  if _storage_path is null
    or _storage_path !~ ('^'||_user_id::text||'/bank-statement-[0-9]{13}[.](pdf|png|jpe?g)$')
    or not private.kyc_document_storage_object_exists(_user_id,_storage_path)
    or exists(select 1 from public.kyc_documents where storage_path=_storage_path) then
    raise exception 'Bank statement is missing or assigned to the wrong customer';
  end if;

  update public.kyc_documents
  set validation_status='REJECTED',
      rejection_reason='Superseded by a newer admin upload',
      updated_at=now()
  where user_id=_user_id
    and document_type in ('BANK_STATEMENT','GOV_ID')
    and validation_status<>'REJECTED';

  insert into public.kyc_documents(
    user_id,document_type,storage_path,validation_status,uploaded_by,intake_source
  ) values(
    _user_id,'BANK_STATEMENT',_storage_path,'PENDING',auth.uid(),'manual_admin_upload'
  ) returning id into v_document_id;

  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(
    auth.uid(),
    case when private.has_role('super_admin') then 'super_admin' else 'admin' end,
    'manual_bank_statement_uploaded',
    v_document_id::text,
    'kyc_documents',
    jsonb_build_object('document_type','BANK_STATEMENT','target_user_id',_user_id,'source','admin_manual')
  );
end;
$function$;
revoke all on function public.record_manual_bank_statement(uuid,text) from public,anon;
grant execute on function public.record_manual_bank_statement(uuid,text) to authenticated;

-- Assisted intake uses the same R2-aware object existence check before inserting
-- documents. The BEFORE/AFTER triggers bind each inserted record to its R2 hash,
-- version and registry entry.
create or replace function public.submit_assisted_kyc(
  _user_id uuid,
  _details jsonb,
  _documents jsonb,
  _expected_revision uuid,
  _exceptions jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  p public.profiles;
  d jsonb;
  v_path text;
  v_kind text;
  v_side text;
begin
  perform public.require_assisted_kyc_target(_user_id);

  select * into strict p
  from public.profiles
  where user_id=_user_id
  for update;

  if _expected_revision is null
    or p.kyc_review_revision<>_expected_revision
    or p.kyc_status in ('VERIFIED','COMPLETED','IN_REVIEW') then
    raise exception 'Profile changed; refresh before submitting';
  end if;

  perform private.validate_kyc_exceptions(_details,_documents,_exceptions);
  perform pg_advisory_xact_lock(hashtextextended('assisted-nrc:'||(_details->>'nrcNumber'),0));

  if coalesce(_details->>'nrcNumber','')<>'' and exists(
    select 1 from public.profiles
    where nrc_number=_details->>'nrcNumber' and user_id<>_user_id
  ) then
    raise exception 'This NRC already belongs to another profile; use the existing profile';
  end if;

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
      or v_path !~ ('^'||_user_id::text||'/'||v_kind||'-[0-9]{13}[.](pdf|png|jpe?g)$')
      or not private.kyc_document_storage_object_exists(_user_id,v_path) then
      raise exception 'Document is missing or assigned to the wrong customer';
    end if;

    if d->>'document_type'='BANK_STATEMENT' then
      if not exists(
        select 1 from public.kyc_documents
        where user_id=_user_id
          and document_type='BANK_STATEMENT'
          and storage_path=v_path
          and validation_status='PENDING'
      ) then
        raise exception 'The bank statement upload could not be confirmed';
      end if;
    elsif exists(select 1 from public.kyc_documents where storage_path=v_path) then
      raise exception 'Document was previously submitted';
    end if;

    if d->>'document_type'='PAYSLIP' and (
      d->>'pay_period' is null
      or not public.is_allowed_payslip_period(
        (d->>'pay_period')::date,
        public.current_application_date()
      )
    ) then
      raise exception 'Payslips must cover the three latest completed months';
    end if;
  end loop;

  update public.kyc_documents
  set validation_status='REJECTED',
      rejection_reason='Superseded by assisted submission',
      updated_at=now()
  where user_id=_user_id
    and validation_status<>'REJECTED'
    and document_type<>'BANK_STATEMENT';

  insert into public.kyc_documents(
    user_id,document_type,document_side,storage_path,pay_period,
    validation_status,uploaded_by,intake_source
  )
  select
    _user_id,
    x->>'document_type',
    x->>'document_side',
    x->>'storage_path',
    case when x->>'document_type'='PAYSLIP' then (x->>'pay_period')::date else null end,
    'PENDING',
    auth.uid(),
    'super_admin_assisted'
  from jsonb_array_elements(_documents)x
  where x->>'document_type'<>'BANK_STATEMENT';

  update public.profiles
  set full_name=trim(_details->>'fullName'),
      nrc_number=nullif(_details->>'nrcNumber',''),
      phone=_details->>'phone',
      employer=trim(_details->>'employer'),
      employee_number=trim(_details->>'employeeNumber'),
      kyc_submitted_at=now(),
      kyc_status='IN_REVIEW',
      kyc_signature=null
  where user_id=_user_id;

  insert into private.kyc_requirement_exceptions(user_id,exceptions)
  values(_user_id,_exceptions)
  on conflict(user_id) do update set exceptions=excluded.exceptions;

  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(
    auth.uid(),
    'super_admin',
    'assisted_kyc_submitted',
    _user_id::text,
    'profiles',
    jsonb_build_object(
      'document_count',jsonb_array_length(_documents),
      'exceptions',_exceptions,
      'source','super_admin_assisted'
    )
  );
end;
$function$;
revoke all on function public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb) from public,anon;
grant execute on function public.submit_assisted_kyc(uuid,jsonb,jsonb,uuid,jsonb) to authenticated;

select pg_notify('pgrst','reload schema');
