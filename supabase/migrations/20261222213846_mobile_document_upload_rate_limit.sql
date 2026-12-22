create or replace function public.consume_my_mobile_document_upload(p_nonce text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz;
  v_count integer;
begin
  if v_user_id is null or not private.marketplace_document_session_active() then
    raise exception 'ACTIVE_FIRST_PARTY_SESSION_REQUIRED' using errcode='42501';
  end if;
  if p_nonce is null or p_nonce !~ '^[A-Za-z0-9._-]{16,128}$' then
    raise exception 'INVALID_UPLOAD_NONCE' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text || ':upload-kyc-document', 0));
  v_now := clock_timestamp();

  delete from public.edge_request_log
  where user_id = v_user_id
    and function_name = 'upload-kyc-document'
    and created_at < v_now - interval '5 minutes';

  if exists (
    select 1 from public.edge_request_log
    where user_id = v_user_id
      and function_name = 'upload-kyc-document'
      and nonce = p_nonce
  ) then
    return jsonb_build_object('allowed',false,'replay',true);
  end if;

  select count(*) into v_count
  from public.edge_request_log
  where user_id = v_user_id
    and function_name = 'upload-kyc-document'
    and created_at >= v_now - interval '60 seconds';

  if v_count >= 20 then
    return jsonb_build_object('allowed',false,'replay',false);
  end if;

  insert into public.edge_request_log(user_id,function_name,nonce,created_at)
  values(v_user_id,'upload-kyc-document',p_nonce,v_now);

  return jsonb_build_object('allowed',true,'replay',false);
end;
$function$;

revoke all on function public.consume_my_mobile_document_upload(text) from public, anon;
grant execute on function public.consume_my_mobile_document_upload(text) to authenticated;
