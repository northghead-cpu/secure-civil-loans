-- Zambian civil-service payroll: payslips for the current month become eligible on the 23rd.
-- Before the 23rd, require the three prior months; on/after the 23rd, require
-- the current month plus the preceding two months. All dates use Africa/Lusaka.

create or replace function public.current_application_date()
returns date
language sql
stable
security definer
set search_path=''
as $$
  select (now() at time zone 'Africa/Lusaka')::date;
$$;

revoke all on function public.current_application_date() from public, anon;
grant execute on function public.current_application_date() to authenticated, service_role;

create or replace function public.required_payslip_periods(p_as_of date)
returns date[]
language sql
immutable
strict
set search_path=''
as $$
  select array_agg(
    (date_trunc('month', p_as_of)::date - make_interval(months => offset_months))::date
    order by offset_months desc
  )
  from generate_series(
    case when extract(day from p_as_of) >= 23 then 2 else 3 end,
    case when extract(day from p_as_of) >= 23 then 0 else 1 end,
    -1
  ) as periods(offset_months);
$$;

revoke all on function public.required_payslip_periods(date) from public, anon;
grant execute on function public.required_payslip_periods(date) to authenticated, service_role;

create or replace function public.is_allowed_payslip_period(p_period date, p_as_of date default public.current_application_date())
returns boolean
language sql
stable
security invoker
set search_path=''
as $$
  select p_period is not null
    and p_period = date_trunc('month', p_period)::date
    and p_period = any(public.required_payslip_periods(p_as_of));
$$;

revoke all on function public.is_allowed_payslip_period(date,date) from public, anon;
grant execute on function public.is_allowed_payslip_period(date,date) to authenticated, service_role;

-- Keep the database trigger authoritative for all direct and assisted inserts.
create or replace function public.validate_kyc_document_period()
returns trigger
language plpgsql
set search_path=''
as $$
begin
  if new.document_type = 'PAYSLIP' then
    if new.pay_period is null
      or new.pay_period <> date_trunc('month', new.pay_period)::date then
      raise exception 'PAYSLIP pay_period must be the first day of its calendar month';
    end if;
    if not public.is_allowed_payslip_period(new.pay_period, public.current_application_date()) then
      raise exception 'PAYSLIP period is outside the three latest available payroll months (payday is the 23rd)';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_kyc_document_period on public.kyc_documents;
create trigger trg_validate_kyc_document_period
before insert or update of document_type, pay_period on public.kyc_documents
for each row execute function public.validate_kyc_document_period();

-- The staff review checklist must request the same three periods as the borrower flow.
create or replace function private.missing_kyc_requirements(details jsonb, documents jsonb)
returns text[]
language plpgsql
stable
set search_path=''
as $$
declare
  missing text[] := '{}';
  k text;
  period date;
begin
  foreach k in array array['fullName','nrcNumber','phone','employer','employeeNumber'] loop
    if length(trim(coalesce(details->>k,''))) = 0 then
      missing := array_append(missing, 'field:' || k);
    end if;
  end loop;
  if not exists(select 1 from jsonb_array_elements(documents) x where x->>'document_type'='NRC' and x->>'document_side'='FRONT') then
    missing := array_append(missing, 'doc:NRC:FRONT');
  end if;
  if not exists(select 1 from jsonb_array_elements(documents) x where x->>'document_type'='NRC' and x->>'document_side'='BACK') then
    missing := array_append(missing, 'doc:NRC:BACK');
  end if;
  foreach k in array array['BANK_STATEMENT','INTRODUCTORY_LETTER'] loop
    if not exists(select 1 from jsonb_array_elements(documents) x where x->>'document_type'=k) then
      missing := array_append(missing, 'doc:' || k);
    end if;
  end loop;
  foreach period in array public.required_payslip_periods(public.current_application_date()) loop
    if not exists(
      select 1 from jsonb_array_elements(documents) x
      where x->>'document_type'='PAYSLIP' and x->>'pay_period'=period::text
    ) then
      missing := array_append(missing, 'doc:PAYSLIP:' || period::text);
    end if;
  end loop;
  return missing;
end;
$$;

revoke all on function private.missing_kyc_requirements(jsonb,jsonb) from public, anon, authenticated;

-- Existing atomic borrower and staff-assisted RPCs retain their existing security
-- checks; only their obsolete calendar-month predicates are replaced.
do $migration$
declare
  v_oid oid;
  v_definition text;
  v_updated text;
  v_pattern text := '\(d->>''pay_period''\)::date[[:space:]]+not[[:space:]]+in[[:space:]]*\([[:space:]]*select[[:space:]]*\(date_trunc\(''month'',current_date\)-make_interval\(months=>n\)\)::date[[:space:]]+from[[:space:]]+generate_series\(1,3\)n[[:space:]]*\)';
  v_new text := 'not public.is_allowed_payslip_period((d->>''pay_period'')::date, public.current_application_date())';
  v_found integer := 0;
begin
  for v_oid in
    select p.oid
    from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    where (n.nspname='private' and p.proname='submit_kyc_verification')
       or (n.nspname='public' and p.proname='submit_assisted_kyc')
  loop
    v_definition := pg_get_functiondef(v_oid);
    v_updated := regexp_replace(v_definition, v_pattern, v_new, 'g');
    if v_updated <> v_definition then
      execute v_updated;
      v_found := v_found + 1;
    elsif position(v_new in v_definition) > 0 then
      v_found := v_found + 1;
    else
      raise exception 'Payslip period predicate not found in %', v_oid::regprocedure;
    end if;
  end loop;
  if v_found <> 3 then
    raise exception 'Expected three borrower/staff KYC validators; checked %', v_found;
  end if;
end;
$migration$;

-- The native mobile R2 registration RPC must enforce the identical allowed set.
do $mobile$
declare
  v_oid oid := to_regprocedure('public.register_mobile_document(text,text,text,bigint,text,text,date)');
  v_definition text;
  v_old text := 'or p_pay_period < (v_current_month - interval ''3 months'')::date
      or p_pay_period >= v_current_month';
  v_new text := 'or not public.is_allowed_payslip_period(p_pay_period, public.current_application_date())';
begin
  if v_oid is null then
    raise exception 'Mobile document registration function not found';
  end if;
  v_definition := pg_get_functiondef(v_oid);
  if position(v_old in v_definition) = 0 then
    raise exception 'Mobile payslip period predicate not found; refusing unsafe partial migration';
  end if;
  execute replace(v_definition, v_old, v_new);
end;
$mobile$;

-- Regression assertions for payday boundary, year rollover and current December.
do $tests$
begin
  if public.required_payslip_periods('2026-12-22'::date)
       <> array['2026-09-01'::date,'2026-10-01'::date,'2026-11-01'::date] then
    raise exception 'FAIL: pre-payday December periods';
  end if;
  if public.required_payslip_periods('2026-12-23'::date)
       <> array['2026-10-01'::date,'2026-11-01'::date,'2026-12-01'::date] then
    raise exception 'FAIL: payday December periods';
  end if;
  if public.required_payslip_periods('2027-01-22'::date)
       <> array['2026-10-01'::date,'2026-11-01'::date,'2026-12-01'::date] then
    raise exception 'FAIL: pre-payday January periods';
  end if;
  if public.required_payslip_periods('2027-01-23'::date)
       <> array['2026-11-01'::date,'2026-12-01'::date,'2027-01-01'::date] then
    raise exception 'FAIL: payday January periods';
  end if;
  if not public.is_allowed_payslip_period('2026-12-01'::date,'2026-12-28'::date)
    or public.is_allowed_payslip_period('2026-12-01'::date,'2026-12-22'::date) then
    raise exception 'FAIL: December payslip eligibility boundary';
  end if;
end;
$tests$;
