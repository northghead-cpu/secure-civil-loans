-- Server-controlled inventory for mobile uploads stored in the private EU R2 bucket.
create schema if not exists private;

create table if not exists private.mobile_document_objects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  bucket_name text not null default 'riverbanc-marketplace-documents-primary',
  object_key text not null unique,
  document_kind text not null check (document_kind in (
    'nrc-front','nrc-back','payslip','introductory-letter','bank-statement'
  )),
  content_type text not null check (content_type in (
    'application/pdf','image/jpeg','image/png'
  )),
  byte_size bigint not null check (byte_size >= 1 and byte_size <= 5242880),
  etag text,
  object_version text,
  sha256 text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  scan_status text not null default 'pending' check (scan_status in (
    'pending','clean','infected','error'
  )),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table private.mobile_document_objects enable row level security;
revoke all on table private.mobile_document_objects from public, anon, authenticated;
grant usage on schema private to service_role;
grant all on table private.mobile_document_objects to service_role;

create index if not exists mobile_document_objects_user_created_idx
  on private.mobile_document_objects(user_id, created_at desc);

comment on table private.mobile_document_objects is
  'Server-controlled registry for mobile documents stored in the private EU-jurisdiction Cloudflare R2 bucket. Client access is through ownership-scoped RPCs only.';
