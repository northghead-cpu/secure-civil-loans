-- READ-ONLY PRE-FLIGHT. This script must never mutate KYC records or storage objects.
-- It reports the registered inventory only; unreferenced storage objects are not candidates.

with registered as (
  select
    d.id,
    d.user_id,
    d.document_type,
    d.document_side,
    d.storage_path,
    d.validation_status,
    coalesce(d.storage_provider,'supabase') as storage_provider,
    d.storage_bucket,
    d.storage_version,
    d.storage_etag,
    o.id as source_object_id,
    o.version as source_version,
    coalesce((o.metadata->>'size')::bigint,0) as source_byte_length,
    r.etag as registry_etag,
    r.sha256 as registry_sha256,
    r.byte_length as registry_byte_length,
    r.status as registry_status
  from public.kyc_documents d
  left join storage.objects o
    on o.bucket_id='kyc-documents'
   and o.name=d.storage_path
  left join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id
   and r.object_key=d.storage_path
   and r.document_id=d.id
)
select
  count(*) as registered_documents,
  count(*) filter (where storage_provider='supabase') as supabase_backed,
  count(*) filter (where storage_provider='cloudflare_r2') as r2_backed,
  count(*) filter (where validation_status='VALID') as valid_documents,
  count(*) filter (where validation_status='PENDING') as pending_documents,
  count(*) filter (where validation_status='REVIEW') as review_documents,
  count(*) filter (where validation_status='REJECTED') as rejected_documents,
  count(*) filter (
    where storage_provider='supabase' and source_object_id is not null
      and source_byte_length between 1 and 5242880
  ) as valid_supabase_sources,
  count(*) filter (
    where storage_provider='cloudflare_r2'
      and storage_bucket='riverbanc-marketplace-documents-primary'
      and storage_version is not null and storage_etag=storage_version
      and registry_status='linked' and registry_etag=storage_version
      and registry_sha256 ~ '^[0-9a-f]{64}$'
      and registry_byte_length between 1 and 5242880
  ) as valid_r2_references,
  min(source_byte_length) filter (where storage_provider='supabase') as smallest_supabase_bytes,
  max(source_byte_length) filter (where storage_provider='supabase') as largest_supabase_bytes,
  sum(source_byte_length) filter (where storage_provider='supabase') as total_supabase_bytes
from registered;

-- Per-document audit rows, with identifiers and state only; never selects document contents.
select
  d.id as document_id,
  d.user_id as owner_id,
  d.document_type,
  d.document_side,
  d.validation_status,
  coalesce(d.storage_provider,'supabase') as storage_provider,
  d.storage_bucket,
  d.storage_version,
  d.storage_etag,
  case
    when coalesce(d.storage_provider,'supabase')='supabase'
      then exists(select 1 from storage.objects o
        where o.bucket_id='kyc-documents' and o.name=d.storage_path)
    when d.storage_provider='cloudflare_r2'
      then exists(select 1 from private.marketplace_kyc_r2_upload_objects r
        where r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
          and r.status='linked' and r.etag=d.storage_version
          and r.sha256 ~ '^[0-9a-f]{64}$'
          and r.byte_length between 1 and 5242880)
    else false
  end as registered_object_reference_valid
from public.kyc_documents d
order by d.created_at,d.id;

-- Count unreferenced Supabase objects for visibility only. They are never selected for transfer.
select count(*) as unreferenced_kyc_storage_objects
from storage.objects o
where o.bucket_id='kyc-documents'
  and not exists (
    select 1 from public.kyc_documents d where d.storage_path=o.name
  );
