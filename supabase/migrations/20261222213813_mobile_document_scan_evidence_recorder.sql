alter table private.mobile_document_objects
  add column if not exists scan_engine_version text,
  add column if not exists scan_definitions_at timestamptz,
  add column if not exists scanned_at timestamptz;

create or replace function public.record_mobile_document_scan(
  p_document_id uuid,
  p_object_version text,
  p_sha256 text,
  p_verdict text,
  p_engine_version text,
  p_definitions_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_status text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'TRUSTED_SCANNER_REQUIRED' using errcode='42501';
  end if;

  if p_document_id is null
    or p_object_version is null or length(p_object_version) not between 1 and 128
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
    or p_verdict is null or p_verdict not in ('clean','infected','error')
    or p_engine_version is null or length(p_engine_version) not between 5 and 160
    or p_definitions_at is null
    or p_definitions_at < clock_timestamp() - interval '48 hours'
    or p_definitions_at > clock_timestamp() + interval '5 minutes' then
    raise exception 'INVALID_SCAN_EVIDENCE' using errcode='22023';
  end if;

  update private.mobile_document_objects
  set scan_status = p_verdict,
      scan_engine_version = p_engine_version,
      scan_definitions_at = p_definitions_at,
      scanned_at = clock_timestamp(),
      updated_at = clock_timestamp()
  where id = p_document_id
    and object_version = p_object_version
    and etag = p_object_version
    and sha256 = p_sha256
    and scan_status = 'pending'
  returning scan_status into v_status;

  if not found then
    select scan_status into v_status
    from private.mobile_document_objects
    where id = p_document_id
      and object_version = p_object_version
      and etag = p_object_version
      and sha256 = p_sha256;

    if v_status is distinct from p_verdict then
      raise exception 'DOCUMENT_VERSION_CHANGED_OR_ALREADY_SCANNED' using errcode='40001';
    end if;
    return;
  end if;

  insert into public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  values(
    null,
    'system',
    'mobile_document_scan_recorded',
    p_document_id::text,
    'private.mobile_document_objects',
    jsonb_build_object(
      'verdict', p_verdict,
      'engine_version', p_engine_version,
      'definitions_at', p_definitions_at,
      'sha256', p_sha256,
      'object_version', p_object_version
    )
  );
end;
$function$;

revoke all on function public.record_mobile_document_scan(uuid,text,text,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.record_mobile_document_scan(uuid,text,text,text,text,timestamptz) to service_role;
