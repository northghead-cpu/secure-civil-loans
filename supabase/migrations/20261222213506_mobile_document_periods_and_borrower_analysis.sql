alter table private.mobile_document_objects
  add column if not exists pay_period date;

create unique index if not exists mobile_document_objects_user_payslip_period_uq
  on private.mobile_document_objects(user_id, pay_period)
  where document_kind = 'payslip';

drop function if exists public.register_mobile_document(text,text,text,bigint,text,text);

create function public.register_mobile_document(
  p_object_key text,
  p_document_kind text,
  p_content_type text,
  p_byte_size bigint,
  p_etag text,
  p_sha256 text,
  p_pay_period date default null
)
returns table(document_id uuid, scan_status text, created_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_id uuid;
  v_created_at timestamptz;
  v_current_month date := date_trunc('month', public.current_application_date())::date;
begin
  if v_user_id is null or not private.marketplace_document_session_active() then
    raise exception 'ACTIVE_FIRST_PARTY_SESSION_REQUIRED' using errcode='42501';
  end if;

  if p_document_kind is null or p_document_kind not in
    ('nrc-front','nrc-back','payslip','introductory-letter') then
    raise exception 'INVALID_DOCUMENT_KIND' using errcode='22023';
  end if;

  if p_content_type is null or p_content_type not in
    ('application/pdf','image/jpeg','image/png') then
    raise exception 'INVALID_CONTENT_TYPE' using errcode='22023';
  end if;

  if p_byte_size is null or p_byte_size < 1 or p_byte_size > 5242880 then
    raise exception 'DOCUMENT_SIZE_LIMIT' using errcode='22023';
  end if;

  if p_object_key is null or length(p_object_key) > 512
    or p_object_key !~ ('^quarantine/' || v_user_id::text || '/[0-9a-f-]{36}$') then
    raise exception 'INVALID_OBJECT_OWNERSHIP' using errcode='42501';
  end if;

  if p_etag is null or length(p_etag) < 1 or length(p_etag) > 128
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_OBJECT_INTEGRITY' using errcode='22023';
  end if;

  if p_document_kind = 'payslip' then
    if p_pay_period is null or p_pay_period <> date_trunc('month', p_pay_period)::date
      or p_pay_period < (v_current_month - interval '3 months')::date
      or p_pay_period >= v_current_month then
      raise exception 'PAYSLIP_PERIOD_NOT_ALLOWED' using errcode='22023';
    end if;
  elsif p_pay_period is not null then
    raise exception 'PAY_PERIOD_ONLY_ALLOWED_FOR_PAYSLIPS' using errcode='22023';
  end if;

  insert into private.mobile_document_objects (
    user_id, bucket_name, object_key, document_kind, content_type,
    byte_size, etag, sha256, scan_status, pay_period
  ) values (
    v_user_id, 'riverbanc-marketplace-documents-primary', p_object_key,
    p_document_kind, p_content_type, p_byte_size, p_etag, p_sha256, 'pending', p_pay_period
  )
  returning id, private.mobile_document_objects.created_at
  into v_id, v_created_at;

  return query select v_id, 'pending'::text, v_created_at;
end;
$function$;

revoke all on function public.register_mobile_document(text,text,text,bigint,text,text,date) from public, anon;
grant execute on function public.register_mobile_document(text,text,text,bigint,text,text,date) to authenticated;

drop function if exists public.list_my_mobile_documents();

create function public.list_my_mobile_documents()
returns table(
  document_id uuid,
  document_kind text,
  pay_period date,
  content_type text,
  byte_size bigint,
  scan_status text,
  created_at timestamptz,
  updated_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $function$
  select d.id, d.document_kind, d.pay_period, d.content_type, d.byte_size,
         d.scan_status, d.created_at, d.updated_at
  from private.mobile_document_objects d
  where d.user_id = auth.uid()
    and private.marketplace_document_session_active()
  order by d.created_at desc;
$function$;

revoke all on function public.list_my_mobile_documents() from public, anon;
grant execute on function public.list_my_mobile_documents() to authenticated;

create or replace function public.get_my_financial_analysis()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  j private.financial_analysis_jobs;
begin
  if v_user_id is null or not private.marketplace_document_session_active() then
    raise exception 'ACTIVE_FIRST_PARTY_SESSION_REQUIRED' using errcode='42501';
  end if;

  select * into j
  from private.financial_analysis_jobs
  where user_id = v_user_id;

  if not found then
    return jsonb_build_object('state','not_started','assessment',null);
  end if;

  return jsonb_build_object(
    'state', j.state,
    'generation', j.generation,
    'completedAt', j.completed_at,
    'current', j.state = 'done' and j.result->>'sourceGeneration' = j.generation::text,
    'retryPending', j.last_error is not null,
    'assessment', case
      when j.state = 'done' and j.result->>'sourceGeneration' = j.generation::text then
        jsonb_build_object(
          'gross', j.result->'gross',
          'net', j.result->'net',
          'payrollDebt', j.result->'payrollDebt',
          'externalDebtLowerBound', j.result->'externalDebtLowerBound',
          'estimatedMonthlyExpenses', j.result->'estimatedMonthlyExpenses',
          'documentDebtRatioPercent', j.result->'documentDebtRatioPercent',
          'extractionQualityPercent', j.result->'extractionQualityPercent',
          'documentReviewPending', j.result->'documentReviewPending',
          'issues', j.result->'issues'
        )
      else null
    end
  );
end;
$function$;

revoke all on function public.get_my_financial_analysis() from public, anon;
grant execute on function public.get_my_financial_analysis() to authenticated;
