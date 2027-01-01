-- EC2 payslip forensics worker contract.
-- The Edge Function authenticates the dedicated EC2 bearer token before using service_role.
-- Only registered Supabase payslip objects are claimed; other storage providers remain untouched.
create or replace function public.payslip_forensics_worker(
  p_action text, p_job_id uuid default null, p_lease uuid default null, p_result jsonb default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare
  j private.payslip_forensics_jobs;
  obj storage.objects;
  d public.kyc_documents;
  valid_doc boolean;
  source_size bigint;
  requested_hash text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Worker only' using errcode='42501';
  end if;

  if p_action='claim' then
    update private.payslip_forensics_jobs
      set status='error',lease=null,lease_until=null
      where status='processing' and lease_until<now() and attempts>=3;

    select q.* into j
    from private.payslip_forensics_jobs q
    join public.kyc_documents doc
      on doc.id=q.document_id and doc.document_type='PAYSLIP' and doc.storage_path=q.storage_path
     and doc.storage_provider='supabase'
     and coalesce(doc.storage_bucket,'kyc-documents')='kyc-documents'
     and doc.validation_status<>'REJECTED'
    join storage.objects stored on stored.bucket_id='kyc-documents' and stored.name=q.storage_path
    where (q.status='pending' or (q.status='processing' and q.lease_until<now() and q.attempts<3))
      and lower(q.storage_path) like '%.pdf'
      and coalesce(stored.metadata->>'size','') ~ '^[0-9]{1,9}$'
      and (stored.metadata->>'size')::bigint between 1 and 5242880
    order by q.created_at
    for update of q skip locked limit 1;

    if not found then return null; end if;
    select * into obj from storage.objects where bucket_id='kyc-documents' and name=j.storage_path;
    source_size:=case when coalesce(obj.metadata->>'size','')~'^[0-9]{1,9}$'
      then (obj.metadata->>'size')::bigint else 0 end;
    select exists(
      select 1 from public.kyc_documents doc
      where doc.id=j.document_id and doc.document_type='PAYSLIP' and doc.storage_path=j.storage_path
        and doc.storage_provider='supabase'
        and coalesce(doc.storage_bucket,'kyc-documents')='kyc-documents'
        and doc.validation_status<>'REJECTED'
    ) into valid_doc;

    if not valid_doc or obj.id is null or source_size not between 1 and 5242880 then
      update private.payslip_forensics_jobs set status='error',lease=null,lease_until=null where id=j.id;
      return jsonb_build_object('skip',true);
    end if;

    update private.payslip_forensics_jobs
      set status='processing',attempts=attempts+1,lease=gen_random_uuid(),
          lease_until=now()+interval '10 minutes',source_id=obj.id,
          source_version=coalesce(obj.version,obj.updated_at::text),
          sha256=null,result=null,checked_at=null
      where id=j.id returning * into j;
    return jsonb_build_object('id',j.id,'lease',j.lease);
  end if;

  select * into j from private.payslip_forensics_jobs
    where id=p_job_id and lease=p_lease and status='processing' and lease_until>now()
    for update;
  if not found then raise exception 'Lease unavailable' using errcode='40001'; end if;

  select * into obj from storage.objects
    where id=j.source_id and bucket_id='kyc-documents' and name=j.storage_path;
  select * into d from public.kyc_documents
    where id=j.document_id and document_type='PAYSLIP' and storage_path=j.storage_path
      and storage_provider='supabase'
      and coalesce(storage_bucket,'kyc-documents')='kyc-documents'
      and validation_status<>'REJECTED';

  if obj.id is null or d.id is null
    or coalesce(obj.version,obj.updated_at::text) is distinct from j.source_version then
    raise exception 'Source changed' using errcode='40001';
  end if;

  source_size:=case when coalesce(obj.metadata->>'size','')~'^[0-9]{1,9}$'
    then (obj.metadata->>'size')::bigint else 0 end;
  if source_size not between 1 and 5242880 then
    raise exception 'Source size invalid' using errcode='22023';
  end if;

  if p_action='read' then
    return jsonb_build_object(
      'path',j.storage_path,'size',source_size,'version',j.source_version,
      'sha256',j.sha256,'document_id',j.document_id,'owner_id',d.user_id,
      'provider',d.storage_provider,'bucket',coalesce(d.storage_bucket,'kyc-documents')
    );
  elsif p_action='bind_hash' then
    requested_hash:=coalesce(p_result->>'sha256','');
    if requested_hash !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid source hash' using errcode='22023';
    end if;
    if j.sha256 is not null and j.sha256 is distinct from requested_hash then
      raise exception 'Source hash changed' using errcode='40001';
    end if;
    update private.payslip_forensics_jobs set sha256=requested_hash
      where id=j.id and lease=p_lease and status='processing';
    return jsonb_build_object('bound',true,'sha256',requested_hash);
  elsif p_action='complete' then
    if p_result is null
      or coalesce(p_result->>'status','') not in ('review_required','no_indicators_detected','error')
      or coalesce(p_result->>'sha256','') !~ '^[0-9a-f]{64}$'
      or j.sha256 is null or p_result->>'sha256' is distinct from j.sha256
      or coalesce(p_result->'authenticity_verified','null'::jsonb)<>'false'::jsonb
      or jsonb_typeof(p_result->'findings') is distinct from 'array'
      or jsonb_array_length(p_result->'findings')>100
      or octet_length(p_result::text)>32768
      or (p_result->>'status'='no_indicators_detected' and (
        jsonb_array_length(p_result->'findings')<>0
        or jsonb_typeof(p_result->'textless_pages') is distinct from 'array'
        or jsonb_array_length(p_result->'textless_pages')<>0
      )) then
      raise exception 'Invalid or unbound result' using errcode='22023';
    end if;
    update private.payslip_forensics_jobs
      set status=p_result->>'status',result=p_result,checked_at=now(),lease=null,lease_until=null
      where id=j.id and lease=p_lease and status='processing';
    return jsonb_build_object('recorded',true);
  end if;
  raise exception 'Invalid action' using errcode='22023';
end;
$function$;
revoke all on function public.payslip_forensics_worker(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.payslip_forensics_worker(text,uuid,uuid,jsonb) to service_role;
