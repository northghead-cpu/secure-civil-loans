-- Authorize a single borrower-scoped one-shot KYC processing run.
-- No table access or service credentials are exposed to the browser.

create or replace function public.authorize_marketplace_kyc_processing(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform private.require_interactive_session();
  if auth.uid() is null
    or not private.is_account_active()
    or coalesce(auth.jwt()->>'aal','') <> 'aal2'
    or not (private.has_role('compliance_team') or private.has_role('super_admin')) then
    raise exception 'Active MFA compliance session required' using errcode='42501';
  end if;
  if p_user_id is null then
    raise exception 'Borrower required' using errcode='22023';
  end if;
  -- Submission timestamp is the source of truth. Existing triggers may set
  -- submitted profiles to COMPLETED before document extraction has run.
  -- Processing does not change or approve the KYC decision.
  perform 1
  from public.profiles p
  where p.user_id=p_user_id
    and p.kyc_submitted_at is not null
    and exists (
      select 1
      from public.kyc_documents d
      where d.user_id=p.user_id
        and d.storage_provider='supabase'
        and d.validation_status<>'REJECTED'
    );
  if not found then
    raise exception 'Borrower has no submitted KYC documents' using errcode='40001';
  end if;
  return true;
end;
$function$;
revoke all on function public.authorize_marketplace_kyc_processing(uuid) from public,anon;
grant execute on function public.authorize_marketplace_kyc_processing(uuid) to authenticated;

-- This service-only page is deliberately user-scoped. The old general source
-- page remains available only for the separately authorized backup workflow.
create or replace function public.marketplace_kyc_storage_worker_source_page_for_user(
  p_user_id uuid,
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
  if p_user_id is null or p_before is null
    or p_before > statement_timestamp() + interval '5 minutes' then
    raise exception 'Invalid KYC processing snapshot' using errcode='22023';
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
      on o.bucket_id='kyc-documents'
     and o.name=d.storage_path
    where d.user_id=p_user_id
      and p.kyc_submitted_at is not null
      and d.storage_provider='supabase'
      and d.validation_status<>'REJECTED'
      and d.storage_path ~ ('^' || d.user_id::text || '/(nrc|nrc-front|nrc-back|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}[.]([pP][dD][fF]|[pP][nN][gG]|[jJ][pP][eE]?[gG])$')
      and o.version is not null
      and coalesce((o.metadata->>'size')::bigint,0) between 1 and 5242880
      and o.created_at<=p_before
      and (p_after is null or o.id>p_after)
    order by o.id
    limit 100
  ) q;
  return result;
end;
$function$;

revoke all on function public.marketplace_kyc_storage_worker_source_page_for_user(uuid,uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.marketplace_kyc_storage_worker_source_page_for_user(uuid,uuid,timestamptz) to service_role;
