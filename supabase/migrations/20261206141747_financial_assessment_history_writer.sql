begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Extend the existing financial worker completion path. The history schema is
-- the single durable store; no second worker queue or storage API is introduced.
create or replace function public.finish_financial_analysis(
  p_user_id uuid,
  p_generation bigint,
  p_lease uuid,
  p_result jsonb,
  p_error text default null
) returns boolean
language plpgsql security definer set search_path = '' as $$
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
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise insufficient_privilege;
  end if;

  select * into v_job
  from private.financial_analysis_jobs
  where user_id = p_user_id
    and generation = p_generation
    and lease_token = p_lease
    and state = 'processing'
  for update;
  if not found then return false; end if;

  v_clean_result := case
    when jsonb_typeof(p_result) = 'object' then p_result - 'assessmentHistory'
    else p_result
  end;

  if p_error is null and p_result ? 'assessmentHistory' then
    if jsonb_typeof(p_result->'assessmentHistory') is distinct from 'object'
       or jsonb_typeof(p_result#>'{assessmentHistory,assessments}') is distinct from 'array'
       or jsonb_array_length(p_result#>'{assessmentHistory,assessments}') > 10
       or octet_length((p_result->'assessmentHistory')::text) > 32768 then
      raise exception 'Invalid assessment history' using errcode = '22023';
    end if;

    for v_item in
      select value from jsonb_array_elements(p_result#>'{assessmentHistory,assessments}')
    loop
      v_kind := v_item->>'kind';
      v_handoff_id := nullif(v_item->>'handoffId','')::uuid;
      v_status := v_item->>'status';
      v_parser_version := v_item->>'parserVersion';
      v_calculation_version := v_item->>'calculationVersion';
      v_is_preliminary := (v_item->>'isPreliminary')::boolean;
      v_summary := v_item->'summary';
      v_evidence := v_item->'evidence';

      if v_kind not in ('customer_preview','lender_handoff')
         or (v_kind='customer_preview' and v_handoff_id is not null)
         or (v_kind='lender_handoff' and v_handoff_id is null)
         or v_status not in ('preliminary','review_required','extracted')
         or v_parser_version is null or length(btrim(v_parser_version)) not between 1 and 80
         or v_calculation_version is null or length(btrim(v_calculation_version)) not between 1 and 80
         or jsonb_typeof(v_summary) is distinct from 'object'
         or jsonb_typeof(v_evidence) is distinct from 'array'
         or jsonb_array_length(v_evidence) > 6
         or octet_length(v_summary::text) > 8192 then
        raise exception 'Invalid assessment record' using errcode = '22023';
      end if;

      if exists (
        select 1 from jsonb_object_keys(v_summary) as k(key)
        where k.key not in (
          'status','period','gross','net','payrollDebt','externalDebtLowerBound',
          'observedLivingExpenses','estimatedMonthlyExpenses','documentDebtRatioPercent',
          'dtiBasis','extractionQualityPercent','issues','documentReviewPending',
          'notACreditDecision','proposedInstalment','termMonths','bankSummary'
        )
      ) or v_summary->'notACreditDecision' is distinct from 'true'::jsonb
        or jsonb_typeof(v_summary->'issues') is distinct from 'array'
        or jsonb_array_length(v_summary->'issues') > 100
        or jsonb_typeof(v_summary->'documentReviewPending') is distinct from 'boolean'
        or v_is_preliminary is distinct from (v_summary->>'documentReviewPending')::boolean
        or v_summary->>'status' not in ('review_required','extracted')
        or exists (
          select 1
          from jsonb_array_elements_text(v_summary->'issues') as issue(value)
          where issue.value !~ '^[A-Z0-9_]{1,80}$'
        ) then
        raise exception 'Unsafe assessment summary' using errcode = '22023';
      end if;

      if (v_kind='customer_preview' and v_is_preliminary is distinct from (v_status='preliminary'))
         or (v_kind='lender_handoff' and v_is_preliminary) then
        raise exception 'Assessment status mismatch' using errcode = '22023';
      end if;

      if (select count(*) from jsonb_array_elements(v_evidence)) <>
         (select count(distinct e.value->>'document_id') from jsonb_array_elements(v_evidence) e)
         or exists (
           select 1 from jsonb_array_elements(v_evidence) e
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
        from jsonb_array_elements(v_evidence) e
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
           or o.updated_at is distinct from (e.value->>'storage_object_version')::timestamptz
           or d.document_type is distinct from e.value->>'document_type'
           or d.validation_status is distinct from e.value->>'validation_status'
           or d.pay_period is distinct from nullif(e.value->>'pay_period','')::date
           or (v_kind='lender_handoff' and d.validation_status <> 'VALID')
      ) then
        raise exception 'Assessment evidence changed or unavailable' using errcode = '40001';
      end if;

      if v_kind='lender_handoff' and not exists (
        select 1
        from public.application_handoffs h
        join public.profiles pr on pr.user_id = h.user_id
        where h.id = v_handoff_id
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

      v_fingerprint_payload := jsonb_build_object(
        'user_id',p_user_id,'source_generation',p_generation,
        'assessment_kind',v_kind,
        'application_handoff_id',v_handoff_id,
        'parser_version',v_parser_version,
        'calculation_version',v_calculation_version,
        'evidence',v_evidence
      );
      v_fingerprint := encode(extensions.digest(convert_to(v_fingerprint_payload::text,'UTF8'),'sha256'),'hex');
      v_result_hash := encode(extensions.digest(convert_to(v_summary::text,'UTF8'),'sha256'),'hex');

      select * into v_existing
      from private.financial_assessment_runs r
      where r.user_id = p_user_id
        and r.source_generation = p_generation
        and r.assessment_kind = v_kind
        and r.application_handoff_id is not distinct from v_handoff_id
      for update;
      if found then
        if v_existing.source_fingerprint is distinct from v_fingerprint
           or v_existing.result_sha256 is distinct from v_result_hash
           or v_existing.status is distinct from v_status
           or v_existing.parser_version is distinct from v_parser_version
           or v_existing.calculation_version is distinct from v_calculation_version
           or v_existing.is_preliminary is distinct from v_is_preliminary
           or (select count(*) from private.financial_assessment_evidence e where e.assessment_id=v_existing.id)
              <> jsonb_array_length(v_evidence) then
          raise exception 'Conflicting assessment retry' using errcode = '23505';
        end if;
      else
        update private.financial_assessment_runs r
        set status='superseded', superseded_at=clock_timestamp()
        where r.user_id=p_user_id
          and r.assessment_kind=v_kind
          and r.application_handoff_id is not distinct from v_handoff_id
          and r.source_generation <> p_generation
          and r.status <> 'superseded';

        insert into private.financial_assessment_runs(
          user_id,source_generation,assessment_kind,application_handoff_id,status,
          parser_version,calculation_version,is_preliminary,source_fingerprint,
          result_summary,result_sha256,completed_at
        ) values (
          p_user_id,p_generation,v_kind,v_handoff_id,v_status,
          v_parser_version,v_calculation_version,v_is_preliminary,v_fingerprint,
          v_summary,v_result_hash,clock_timestamp()
        ) returning id into v_run_id;

        insert into private.financial_assessment_evidence(
          assessment_id,document_id,storage_object_id,storage_object_version,sha256,
          document_type,pay_period,validation_status
        )
        select v_run_id,(e.value->>'document_id')::uuid,
          (e.value->>'storage_object_id')::uuid,e.value->>'storage_object_version',
          e.value->>'sha256',e.value->>'document_type',
          nullif(e.value->>'pay_period','')::date,e.value->>'validation_status'
        from jsonb_array_elements(v_evidence) e;
      end if;
    end loop;
  end if;

  update private.financial_analysis_jobs
  set state = case when p_error is null then 'done' else 'pending' end,
      result = coalesce(v_clean_result, result),
      last_error = p_error,
      completed_at = case when p_error is null then now() end,
      next_attempt_at = now() + interval '10 minutes'
  where user_id = p_user_id
    and generation = p_generation
    and lease_token = p_lease
    and state = 'processing';
  return found;
end
$$;

revoke all on function public.finish_financial_analysis(uuid,bigint,uuid,jsonb,text) from public, anon, authenticated;
grant execute on function public.finish_financial_analysis(uuid,bigint,uuid,jsonb,text) to service_role;

commit;
