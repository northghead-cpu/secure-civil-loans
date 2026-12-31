-- READ-ONLY POST-MIGRATION VERIFICATION.
-- This script does not alter database rows, scan state, or storage objects.

with registered as (
  select
    d.id,
    d.user_id,
    d.document_type,
    d.document_side,
    d.storage_path,
    d.validation_status,
    d.storage_provider,
    d.storage_bucket,
    d.storage_version,
    d.storage_etag,
    r.status as registry_status,
    r.etag as registry_etag,
    r.sha256 as registry_sha256,
    r.byte_length as registry_byte_length,
    s.object_version as scan_version,
    s.sha256 as scan_sha256,
    s.verdict as scan_verdict,
    s.scanned_at,
    s.engine_version,
    s.definitions_at,
    o.id as source_object_id,
    o.version as source_version
  from public.kyc_documents d
  left join private.marketplace_kyc_r2_upload_objects r
    on r.user_id=d.user_id
   and r.object_key=d.storage_path
   and r.document_id=d.id
  left join private.marketplace_storage_scans s
    on s.object_id=d.id
  left join storage.objects o
    on o.bucket_id='kyc-documents'
   and o.name=d.storage_path
)
select
  count(*) as registered_documents,
  count(*) filter (where storage_provider='cloudflare_r2') as r2_backed_documents,
  count(*) filter (where storage_provider='supabase') as supabase_backed_documents,
  count(*) filter (
    where storage_provider='cloudflare_r2'
      and storage_bucket='riverbanc-marketplace-documents-primary'
      and storage_version is not null
      and storage_etag=storage_version
      and registry_status='linked'
      and registry_etag=storage_version
      and registry_sha256 ~ '^[0-9a-f]{64}$'
      and registry_byte_length between 1 and 5242880
  ) as valid_r2_registry_pointers,
  count(*) filter (
    where storage_provider='cloudflare_r2'
      and scan_version=storage_version
      and scan_sha256=registry_sha256
      and scan_verdict='clean'
      and definitions_at>=statement_timestamp()-interval '48 hours'
      and definitions_at<=statement_timestamp()+interval '5 minutes'
  ) as current_clean_r2_scans,
  count(*) filter (
    where storage_provider='supabase'
      and source_object_id is not null
  ) as supabase_source_objects_retained,
  count(*) filter (
    where storage_provider='cloudflare_r2'
      and (storage_bucket is distinct from 'riverbanc-marketplace-documents-primary'
        or storage_version is null
        or storage_etag is distinct from storage_version
        or registry_status is distinct from 'linked'
        or registry_etag is distinct from storage_version
        or registry_sha256 is null
        or registry_byte_length not between 1 and 5242880
        or scan_version is distinct from storage_version
        or scan_sha256 is distinct from registry_sha256
        or scan_verdict is distinct from 'clean'
        or definitions_at<statement_timestamp()-interval '48 hours'
        or definitions_at>statement_timestamp()+interval '5 minutes')
  ) as r2_records_with_verification_failures
from registered;

-- Per-record integrity and retention evidence. No document content is selected.
select
  d.id as document_id,
  d.user_id as owner_id,
  d.document_type,
  d.document_side,
  d.validation_status,
  d.storage_provider,
  d.storage_bucket,
  d.storage_version,
  d.storage_etag,
  r.status as registry_status,
  r.sha256 as registered_sha256,
  r.byte_length as registered_byte_length,
  s.verdict as scan_verdict,
  s.object_version as scan_version,
  s.scanned_at,
  s.engine_version,
  (o.id is not null) as supabase_original_retained
from public.kyc_documents d
left join private.marketplace_kyc_r2_upload_objects r
  on r.user_id=d.user_id and r.object_key=d.storage_path and r.document_id=d.id
left join private.marketplace_storage_scans s
  on s.object_id=d.id
left join storage.objects o
  on o.bucket_id='kyc-documents' and o.name=d.storage_path
order by d.created_at,d.id;

-- Unreferenced objects are reported independently and must not be deleted by this workflow.
select count(*) as unreferenced_supabase_objects_remaining
from storage.objects o
where o.bucket_id='kyc-documents'
  and not exists (
    select 1 from public.kyc_documents d where d.storage_path=o.name
  );
