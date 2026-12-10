# Riverbanc financial-analysis dispatcher

This Worker replaces only the database-side minute scheduler. It does not
replace the Supabase Edge Function, queue tables, claim/lease RPCs, financial
calculations, KYC storage, lender handoff logic, or audit trail.

## Security and behaviour

- Cron-only: the fetch handler always returns 404.
- Sends POST requests to the existing
  `analyse-financial-documents` Edge Function.
- Uses the existing `x-cron-secret` authentication contract.
- Does not use or expose the Supabase service-role key.
- Does not log request/response bodies or customer data.
- Restricts the destination to the Marketplace Supabase project.
- The existing database claim/lease logic remains responsible for job
  concurrency and idempotency.

## Required configuration

Set Worker secrets/variables:

- `CRON_SECRET`: the exact value already stored in Supabase Vault under
  `riverbanc_cron_secret`. Do not retrieve or print it in logs.
- `SUPABASE_URL`: `https://zdpeaxkormwjrgllwalq.supabase.co`.

The schedule is every minute, matching the current database schedule.

## Cutover safety

Do not disable `riverbanc-financial-document-analysis` in pg_cron until:

1. This Worker is deployed with the matching secret.
2. A controlled test confirms the Edge Function accepts the request.
3. A scheduled invocation is observed completing successfully.
4. The database scheduler is then disabled in a separate, reviewed SQL change.

Keep the old database schedule available for rollback until the new trigger
has been verified. Never run both schedulers indefinitely: they can cause
extra claims and unnecessary processing load.
