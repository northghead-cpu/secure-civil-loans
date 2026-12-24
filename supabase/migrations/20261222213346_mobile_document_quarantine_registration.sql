create or replace function public.register_mobile_document(
  p_object_key text,
  p_document_kind text,
  p_content_type text,
  p_byte_size bigint,
  p_etag text,
  p_sha256 text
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

  if exists (
    select 1 from private.mobile_document_objects d
    where d.object_key = p_object_key
  ) then
    raise exception 'DOCUMENT_ALREADY_REGISTERED' using errcode='23505';
  end if;

  insert into private.mobile_document_objects (
    user_id, bucket_name, object_key, document_kind, content_type,
    byte_size, etag, sha256, scan_status
  ) values (
    v_user_id, 'riverbanc-marketplace-documents-primary', p_object_key,
    p_document_kind, p_content_type, p_byte_size, p_etag, p_sha256, 'pending'
  )
  returning id, private.mobile_document_objects.created_at
  into v_id, v_created_at;

  return query select v_id, 'pending'::text, v_created_at;
end;
$function$;

revoke all on function public.register_mobile_document(text,text,text,bigint,text,text) from public, anon;
grant execute on function public.register_mobile_document(text,text,text,bigint,text,text) to authenticated;

create or replace function public.list_my_mobile_documents()
returns table(
  document_id uuid,
  document_kind text,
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
  select d.id, d.document_kind, d.content_type, d.byte_size,
         d.scan_status, d.created_at, d.updated_at
  from private.mobile_document_objects d
  where d.user_id = auth.uid()
    and private.marketplace_document_session_active()
  order by d.created_at desc;
$function$;

revoke all on function public.list_my_mobile_documents() from public, anon;
grant execute on function public.list_my_mobile_documents() to authenticated;
