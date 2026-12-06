begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Service-only source snapshot. The worker captures object id/version before
-- downloading bytes; the writer validates the same version before recording.
create or replace function public.prepare_financial_assessment_sources(
  p_user_id uuid,
  p_generation bigint,
  p_lease uuid,
  p_document_ids uuid[]
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sources jsonb;
  v_expected integer;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Worker only' using errcode = '42501';
  end if;
  if p_user_id is null or p_generation is null or p_lease is null
     or p_document_ids is null or cardinality(p_document_ids) > 6
     or array_position(p_document_ids, null) is not null then
    raise exception 'Invalid source request' using errcode = '22023';
  end if;
  if not exists (
    select 1 from private.financial_analysis_jobs j
    where j.user_id = p_user_id and j.generation = p_generation
      and j.lease_token = p_lease and j.state = 'processing'
  ) then
    raise exception 'Analysis lease unavailable' using errcode = '42501';
  end if;

  select count(distinct requested.document_id)::integer
  into v_expected
  from unnest(p_document_ids) as requested(document_id);

  select coalesce(jsonb_agg(jsonb_build_object(
    'document_id', d.id,
    'storage_object_id', o.id,
    'storage_object_version', coalesce(o.version, o.updated_at::text),
    'storage_path', d.storage_path,
    'document_type', d.document_type,
    'pay_period', d.pay_period,
    'validation_status', d.validation_status
  ) order by d.id), '[]'::jsonb)
  into v_sources
  from (
    select distinct unnest(p_document_ids) as document_id
  ) requested
  join public.kyc_documents d
    on d.id = requested.document_id
   and d.user_id = p_user_id
   and d.document_type in ('PAYSLIP', 'BANK_STATEMENT')
   and d.validation_status in ('VALID', 'PENDING')
   and d.storage_path like p_user_id::text || '/%'
  join storage.objects o
    on o.bucket_id = 'kyc-documents'
   and o.name = d.storage_path;

  if jsonb_array_length(v_sources) <> v_expected then
    raise exception 'Financial source unavailable' using errcode = '42501';
  end if;
  return v_sources;
end
$$;
revoke all on function public.prepare_financial_assessment_sources(uuid,bigint,uuid,uuid[]) from public, anon, authenticated;
grant execute on function public.prepare_financial_assessment_sources(uuid,bigint,uuid,uuid[]) to service_role;

-- Insert a sanitized immutable assessment and its exact input evidence.
-- Only derived summary fields are accepted; raw OCR, NRCs and bank references
-- remain out of the history tables.
create or replace function public.record_financial_assessment(
  p_user_id uuid,
  p_generation bigint,
  p_lease uuid,
  p_assessment_kind text,
  p_application_handoff_id uuid,
  p_status text,
  p_parser_version text,
  p_calculation_version text,
  p_is_preliminary boolean,
  p_result_summary jsonb,
  p_evidence jsonb
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_existing private.financial_assessment_runs;
  v_run_id uuid;
  v_fingerprint text;
  v_result_hash text;
  v_fingerprint_payload jsonb;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Worker only' using errcode = '42501';
  end if;
  if p_user_id is null or p_generation is null or p_lease is null
     or p_assessment_kind not in ('customer_preview','lender_handoff')
     or p_status not in ('preliminary','review_required','extracted')
     or p_parser_version is null or length(btrim(p_parser_version)) not between 1 and 80
     or p_calculation_version is null or length(btrim(p_calculation_version)) not between 1 and 80
     or p_result_summary is null or jsonb_typeof(p_result_summary) <> 'object'
     or octet_length(p_result_summary::text) > 8192
     or p_evidence is null or jsonb_typeof(p_evidence) <> 'array'
     or jsonb_array_length(p_evidence) > 6 then
    raise exception 'Invalid financial assessment' using errcode = '22023';
  end if;
  if (p_assessment_kind = 'customer_preview' and p_application_handoff_id is not null)
     or (p_assessment_kind = 'lender_handoff' and p_application_handoff_id is null) then
    raise exception 'Invalid assessment scope' using errcode = '22023';
  end if;
  if not exists (
    select 1 from private.financial_analysis_jobs j
    where j.user_id = p_user_id and j.generation = p_generation
      and j.lease_token = p_lease and j.state = 'processing'
  ) then
    raise exception 'Analysis lease unavailable' using errcode = '42501';
  end if;
  if p_assessment_kind = 'lender_handoff' and not exists (
    select 1
    from public.application_handoffs h
    join public.profiles pr on pr.user_id = h.user_id
    where h.id = p_application_handoff_id
      and h.user_id = p_user_id
      and h.authorized_at is not null
      and h.status in ('authorized','preparing','sent_to_lender','lender_review',
                       'additional_information_requested','pre_approved')
      and pr.account_status = 'active'
      and pr.kyc_status in ('COMPLETED','VERIFIED')
      and (
        h.information_categories @> array['financial_assessment']::text[]
        or (
          h.authorization_signature is not null
          and h.information_categories @> array[
            'Income information','Verification results','Relevant supporting documents'
          ]::text[]
        )
      )
      and (
        h.authorization_signature is not null
        or (
          h.authorization_version = 'manual-owner-attestation-v1'
          and exists (
            select 1 from public.audit_logs a
            where a.record_id = h.id
              and a.action = 'financial_assessment_sharing_authorized'
          )
        )
      )
  ) then
    raise exception 'Handoff authorization unavailable' using errcode = '42501';
  end if;

  if exists (
    select 1 from jsonb_object_keys(p_result_summary) as k(key)
    where k.key not in (
      'status','period','gross','net','payrollDebt','externalDebtLowerBound',
      'observedLivingExpenses','estimatedMonthlyExpenses','documentDebtRatioPercent',
      'dtiBasis','extractionQualityPercent','issues','documentReviewPending',
      'notACreditDecision','proposedInstalment','termMonths','bankSummary'
    )
  ) or p_result_summary->'notACreditDecision' is distinct from 'true'::jsonb
    or jsonb_typeof(p_result_summary->'issues') is distinct from 'array'
    or jsonb_array_length(p_result_summary->'issues') > 100
    or jsonb_typeof(p_result_summary->'documentReviewPending') is distinct from 'boolean'
    or p_is_preliminary is distinct from (p_result_summary->>'documentReviewPending')::boolean
    or p_result_summary->>'status' not in ('review_required','extracted')
    or exists (
      select 1
      from jsonb_array_elements_text(p_result_summary->'issues') as issue(value)
      where issue.value !~ '^[A-Z0-9_]{1,80}$'
    ) then
    raise exception 'Unsafe assessment summary' using errcode = '22023';
  end if;
  if (p_assessment_kind = 'customer_preview' and p_is_preliminary is distinct from (p_status = 'preliminary'))
     or (p_assessment_kind = 'lender_handoff' and p_is_preliminary) then
    raise exception 'Assessment status mismatch' using errcode = '22023';
  end if;
  if (select count(*) from jsonb_array_elements(p_evidence)) <>
     (select count(distinct e.value->>'document_id') from jsonb_array_elements(p_evidence) e)
     or exists (
       select 1 from jsonb_array_elements(p_evidence) e
       where jsonb_typeof(e.value) <> 'object'
          or coalesce(e.value->>'sha256','') !~ '^[a-f0-9]{64}$'
          or coalesce(e.value->>'storage_object_version','') = ''
          or coalesce(e.value->>'document_id','') !~ '^[0-9a-f-]{36}$'
          or coalesce(e.value->>'storage_object_id','') !~ '^[0-9a-f-]{36}$'
     ) then
    raise exception 'Invalid assessment evidence' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(p_evidence) e
    left join public.kyc_documents d
      on d.id = (e.value->>'document_id')::uuid and d.user_id = p_user_id
    left join storage.objects o
      on o.id = (e.value->>'storage_object_id')::uuid
     and o.bucket_id = 'kyc-documents'
     and o.name = d.storage_path
    where d.id is null or o.id is null
       or d.document_type not in ('PAYSLIP','BANK_STATEMENT')
       or d.validation_status not in ('VALID','PENDING')
       or d.storage_path not like p_user_id::text || '/%'
       or coalesce(o.version,o.updated_at::text) is distinct from e.value->>'storage_object_version'
       or d.document_type is distinct from e.value->>'document_type'
       or d.validation_status is distinct from e.value->>'validation_status'
       or d.pay_period is distinct from nullif(e.value->>'pay_period','')::date
       or (p_assessment_kind = 'lender_handoff' and d.validation_status <> 'VALID')
  ) then
    raise exception 'Assessment evidence changed or unavailable' using errcode = '40001';
  end if;

  v_fingerprint_payload := jsonb_build_object(
    'user_id',p_user_id,'source_generation',p_generation,
    'assessment_kind',p_assessment_kind,
    'application_handoff_id',p_application_handoff_id,
    'parser_version',p_parser_version,
    'calculation_version',p_calculation_version,
    'evidence',p_evidence
  );
  v_fingerprint := encode(extensions.digest(convert_to(v_fingerprint_payload::text,'UTF8'),'sha256'),'hex');
  v_result_hash := encode(extensions.digest(convert_to(p_result_summary::text,'UTF8'),'sha256'),'hex');

  select * into v_existing
  from private.financial_assessment_runs r
  where r.user_id = p_user_id
    and r.source_generation = p_generation
    and r.assessment_kind = p_assessment_kind
    and r.application_handoff_id is not distinct from p_application_handoff_id
  for update;
  if found then
    if v_existing.source_fingerprint is distinct from v_fingerprint
       or v_existing.result_sha256 is distinct from v_result_hash
       or v_existing.status is distinct from p_status
       or v_existing.parser_version is distinct from p_parser_version
       or v_existing.calculation_version is distinct from p_calculation_version
       or v_existing.is_preliminary is distinct from p_is_preliminary
       or (select count(*) from private.financial_assessment_evidence e where e.assessment_id=v_existing.id)
          <> jsonb_array_length(p_evidence) then
      raise exception 'Conflicting assessment retry' using errcode = '23505';
    end if;
    return v_existing.id;
  end if;

  update private.financial_assessment_runs r
  set status='superseded', superseded_at=clock_timestamp()
  where r.user_id=p_user_id
    and r.assessment_kind=p_assessment_kind
    and r.application_handoff_id is not distinct from p_application_handoff_id
    and r.source_generation <> p_generation
    and r.status <> 'superseded';

  insert into private.financial_assessment_runs(
    user_id,source_generation,assessment_kind,application_handoff_id,status,
    parser_version,calculation_version,is_preliminary,source_fingerprint,
    result_summary,result_sha256,completed_at
  ) values (
    p_user_id,p_generation,p_assessment_kind,p_application_handoff_id,p_status,
    p_parser_version,p_calculation_version,p_is_preliminary,v_fingerprint,
    p_result_summary,v_result_hash,clock_timestamp()
  ) returning id into v_run_id;

  insert into private.financial_assessment_evidence(
    assessment_id,document_id,storage_object_id,storage_object_version,sha256,
    document_type,pay_period,validation_status
  )
  select v_run_id,(e.value->>'document_id')::uuid,
    (e.value->>'storage_object_id')::uuid,e.value->>'storage_object_version',
    e.value->>'sha256',e.value->>'document_type',
    nullif(e.value->>'pay_period','')::date,e.value->>'validation_status'
  from jsonb_array_elements(p_evidence) e;

  return v_run_id;
end
$$;
revoke all on function public.record_financial_assessment(uuid,bigint,uuid,text,uuid,text,text,text,boolean,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.record_financial_assessment(uuid,bigint,uuid,text,uuid,text,text,text,boolean,jsonb,jsonb) to service_role;

commit;
