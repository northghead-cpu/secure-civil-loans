begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
alter table private.application_handoff_secrets enable row level security;
create policy application_handoff_secrets_postgres_only on private.application_handoff_secrets as permissive for all to public using (current_user='postgres') with check (current_user='postgres');
alter table private.kyc_requirement_exceptions enable row level security;
create policy kyc_requirement_exceptions_postgres_only on private.kyc_requirement_exceptions as permissive for all to public using (current_user='postgres') with check (current_user='postgres');
commit;
