begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
begin
  if to_regclass('public.application_handoffs') is null then
    raise exception 'Required Marketplace table public.application_handoffs is missing';
  end if;
  if to_regclass('public.kyc_documents') is null then
    raise exception 'Required Marketplace table public.kyc_documents is missing';
  end if;
  if not exists (select 1 from pg_namespace where nspname = 'private') then
    raise exception 'Required private schema is missing';
  end if;
end
$$;

-- Keep an immutable assessment snapshot per processing generation and scope.
-- The current financial_analysis_jobs row remains the queue/current-state record.
create table private.financial_assessment_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  source_generation bigint not null check (source_generation > 0),
  assessment_kind text not null check (assessment_kind in ('customer_preview', 'lender_handoff')),
  application_handoff_id uuid references public.application_handoffs(id) on delete restrict,
  status text not null check (status in ('preliminary', 'review_required', 'extracted', 'failed', 'superseded')),
  parser_version text not null check (length(btrim(parser_version)) between 1 and 80),
  calculation_version text not null check (length(btrim(calculation_version)) between 1 and 80),
  is_preliminary boolean not null default true,
  source_fingerprint text not null check (source_fingerprint ~ '^[a-f0-9]{64}$'),
  result_summary jsonb not null default '{}'::jsonb check (jsonb_typeof(result_summary) = 'object'),
  result_sha256 text check (result_sha256 is null or result_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  superseded_at timestamptz,
  constraint financial_assessment_runs_scope_check check (
    (assessment_kind = 'customer_preview' and application_handoff_id is null)
    or (assessment_kind = 'lender_handoff' and application_handoff_id is not null)
  ),
  constraint financial_assessment_runs_superseded_check check (
    (status = 'superseded') = (superseded_at is not null)
  )
);

create unique index financial_assessment_runs_generation_scope_uidx
  on private.financial_assessment_runs (
    user_id,
    source_generation,
    assessment_kind,
    coalesce(application_handoff_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create index financial_assessment_runs_user_created_idx
  on private.financial_assessment_runs(user_id, created_at desc);
create index financial_assessment_runs_handoff_created_idx
  on private.financial_assessment_runs(application_handoff_id, created_at desc)
  where application_handoff_id is not null;
create index financial_assessment_runs_status_idx
  on private.financial_assessment_runs(status, created_at);

-- Evidence binds every assessment to the exact source document and Storage version.
create table private.financial_assessment_evidence (
  id uuid primary key default gen_random_uuid(),
  assessment_id uuid not null references private.financial_assessment_runs(id) on delete restrict,
  document_id uuid not null references public.kyc_documents(id) on delete restrict,
  storage_object_id uuid not null,
  storage_object_version text not null check (length(storage_object_version) between 1 and 255),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  document_type text not null check (length(btrim(document_type)) between 1 and 80),
  pay_period date,
  validation_status text not null check (validation_status in ('PENDING', 'VALID', 'REJECTED', 'REVIEW')),
  captured_at timestamptz not null default clock_timestamp(),
  constraint financial_assessment_evidence_document_unique unique (assessment_id, document_id),
  constraint financial_assessment_evidence_object_unique unique (assessment_id, storage_object_id)
);

create index financial_assessment_evidence_document_idx
  on private.financial_assessment_evidence(document_id, captured_at desc);
create index financial_assessment_evidence_object_version_idx
  on private.financial_assessment_evidence(storage_object_id, storage_object_version);

alter table private.financial_assessment_runs enable row level security;
alter table private.financial_assessment_evidence enable row level security;

revoke all on private.financial_assessment_runs,
  private.financial_assessment_evidence
  from public, anon, authenticated;

grant usage on schema private to service_role;
grant select, insert, update on private.financial_assessment_runs to service_role;
grant select, insert on private.financial_assessment_evidence to service_role;

comment on table private.financial_assessment_runs is
  'Versioned assessment history. result_summary must contain derived summaries only, never extracted PDF text, account numbers, NRC values, or raw transaction references.';
comment on table private.financial_assessment_evidence is
  'Exact source-document and Storage-version evidence used by a financial assessment. Source files remain in private object storage.';

commit;
