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

-- One short-lived grant represents one lender/application/request/channel.
-- The exact document versions authorised by the grant are recorded separately.
create table private.marketplace_document_share_grants (
  id uuid primary key default gen_random_uuid(),
  handoff_id uuid not null references public.application_handoffs(id) on delete restrict,
  lender_name text not null check (length(btrim(lender_name)) between 2 and 160),
  access_channel text not null check (access_channel in ('portal', 'api')),
  request_id uuid not null unique,
  authorization_version text not null check (length(btrim(authorization_version)) between 1 and 120),
  authorized_at timestamptz not null,
  source_fingerprint text not null check (source_fingerprint ~ '^[a-f0-9]{64}$'),
  status text not null default 'active' check (status in ('active', 'revoked', 'consumed')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  consumed_at timestamptz,
  constraint marketplace_document_share_grants_expiry_check
    check (expires_at > created_at and expires_at <= created_at + interval '10 minutes'),
  constraint marketplace_document_share_grants_revocation_check
    check ((status = 'revoked') = (revoked_at is not null)),
  constraint marketplace_document_share_grants_consumption_check
    check ((status = 'consumed') = (consumed_at is not null)),
  constraint marketplace_document_share_grants_terminal_state_check
    check (not (revoked_at is not null and consumed_at is not null))
);

create index marketplace_document_share_grants_handoff_idx
  on private.marketplace_document_share_grants(handoff_id, created_at desc);
create index marketplace_document_share_grants_expiry_idx
  on private.marketplace_document_share_grants(status, expires_at);

create table private.marketplace_document_share_items (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references private.marketplace_document_share_grants(id) on delete restrict,
  document_id uuid not null references public.kyc_documents(id) on delete restrict,
  storage_object_id uuid not null,
  storage_object_version text not null check (length(storage_object_version) between 1 and 255),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  document_type text not null check (length(btrim(document_type)) between 1 and 80),
  pay_period date,
  size_bytes bigint not null check (size_bytes between 1 and 5242880),
  created_at timestamptz not null default clock_timestamp(),
  constraint marketplace_document_share_items_grant_document_unique unique (grant_id, document_id),
  constraint marketplace_document_share_items_grant_object_unique unique (grant_id, storage_object_id),
  constraint marketplace_document_share_items_id_grant_unique unique (id, grant_id)
);

create index marketplace_document_share_items_object_version_idx
  on private.marketplace_document_share_items(storage_object_id, storage_object_version);

create table private.marketplace_document_share_events (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references private.marketplace_document_share_grants(id) on delete restrict,
  grant_item_id uuid,
  event_type text not null check (event_type in (
    'grant_issued',
    'document_viewed',
    'document_downloaded',
    'access_denied',
    'grant_revoked',
    'grant_expired',
    'source_revalidation_failed'
  )),
  access_channel text not null check (access_channel in ('portal', 'api')),
  actor_type text not null check (actor_type in ('marketplace_service', 'handshake_staff', 'lender_api', 'system')),
  actor_reference text check (actor_reference is null or length(actor_reference) <= 160),
  request_id uuid not null,
  correlation_id uuid,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  occurred_at timestamptz not null default clock_timestamp(),
  constraint marketplace_document_share_events_item_grant_fk
    foreign key (grant_item_id, grant_id)
    references private.marketplace_document_share_items(id, grant_id)
    on delete restrict
);

create index marketplace_document_share_events_grant_time_idx
  on private.marketplace_document_share_events(grant_id, occurred_at desc);
create index marketplace_document_share_events_request_idx
  on private.marketplace_document_share_events(request_id);

alter table private.marketplace_document_share_grants enable row level security;
alter table private.marketplace_document_share_items enable row level security;
alter table private.marketplace_document_share_events enable row level security;

revoke all on private.marketplace_document_share_grants,
  private.marketplace_document_share_items,
  private.marketplace_document_share_events
  from public, anon, authenticated;

grant usage on schema private to service_role;
grant select, insert, update on private.marketplace_document_share_grants to service_role;
grant select, insert on private.marketplace_document_share_items to service_role;
grant select, insert on private.marketplace_document_share_events to service_role;

comment on table private.marketplace_document_share_grants is
  'Short-lived Marketplace authorisation for one lender, handoff, request and access channel. Revalidate live consent on every retrieval.';
comment on table private.marketplace_document_share_items is
  'Exact KYC document and Storage object versions covered by a document-share grant. Never store document bytes or public URLs here.';
comment on table private.marketplace_document_share_events is
  'Append-only audit evidence for lender document access. Actor references and metadata must not contain customer PII, document bytes or bearer tokens.';

commit;
