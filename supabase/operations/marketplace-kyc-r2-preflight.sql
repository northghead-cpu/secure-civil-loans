-- READ-ONLY PRE-FLIGHT. This script must never mutate KYC records or storage objects.
-- Run BEFORE the R2 registry migration. It intentionally references only objects
-- already present in production; the private R2 registry is created by the migration.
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
    case
      when coalesce(o.metadata->>'size','') ~ '^[0-9]+$'
        then (o.metadata->>'size')::bigint
      else null
    end as source_byte_length
  from public.kyc_documents d
  left join storage.objects o
    on o.bucket_id='kyc-documents'
   and o.name=d.storage_path
)
select
  count(*) as registered_documents,
  count(*)=31 as expected_inventory_count_matches,
  count(*) filter (where storage_provider='supabase') as supabase_backed,
  count(*) filter (where storage_provider='cloudflare_r2') as r2_backed,
  count(*) filter (where validation_status='VALID') as valid_documents,
  count(*) filter (where validation_status='PENDING') as pending_documents,
  count(*) filter (where validation_status='REVIEW') as review_documents,
  count(*) filter (where validation_status='REJECTED') as rejected_documents,
  count(*) filter (
    where storage_provider='supabase'
      and source_object_id is not null
      and source_byte_length between 1 and 5242880
  ) as valid_supabase_sources,
  count(*) filter (
    where storage_provider='supabase'
      and (source_object_id is null or source_byte_length is null
        or source_byte_length not between 1 and 5242880)
  ) as invalid_supabase_sources,
  count(*) filter (
    where split_part(storage_path,'/',1)<>user_id::text
  ) as owner_path_mismatches,
  min(source_byte_length) filter (where storage_provider='supabase') as smallest_supabase_bytes,
  max(source_byte_length) filter (where storage_provider='supabase') as largest_supabase_bytes,
  sum(source_byte_length) filter (where storage_provider='supabase') as total_supabase_bytes
from registered;

-- Per-document audit rows, with identifiers and metadata only; never selects document contents.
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
  o.id as source_object_id,
  o.version as source_version,
  case
    when coalesce(o.metadata->>'size','') ~ '^[0-9]+$'
      then (o.metadata->>'size')::bigint
    else null
  end as source_byte_length,
  split_part(d.storage_path,'/',1)=d.user_id::text as owner_path_valid,
  o.id is not null as registered_object_reference_valid
from public.kyc_documents d
left join storage.objects o
  on o.bucket_id='kyc-documents'
 and o.name=d.storage_path
order by d.created_at,d.id;

-- Duplicate registered storage paths must be zero.
select count(*) as duplicate_registered_storage_paths
from (
  select storage_path
  from public.kyc_documents
  group by storage_path
  having count(*)>1
) duplicates;

-- Count unreferenced Supabase objects for visibility only. They are never selected for transfer.
select count(*) as unreferenced_kyc_storage_objects
from storage.objects o
where o.bucket_id='kyc-documents'
  and not exists (
    select 1 from public.kyc_documents d where d.storage_path=o.name
  );
