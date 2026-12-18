# Riverbanc financial-analysis dispatcher

This Worker replaces only the PostgreSQL scheduled HTTP dispatcher. It calls
the existing Supabase Edge Function once per minute. Supabase remains
authoritative for queue state, customer documents, analysis, affordability,
audit history and lender handoff.

## Safe cutover sequence

Do not run the PostgreSQL and Cloudflare minute schedules together. The
financial-analysis queue uses row locking and leases to prevent two workers
from claiming the same job, but concurrent dispatchers can claim different
jobs and increase database and document-processing load.

1. Confirm the existing `analyse-financial-documents` Edge Function and
   `financial_cron_authorized` RPC are active.
2. Confirm `SUPABASE_FUNCTION_URL` points to the active Marketplace project.
3. Deploy this Worker **without enabling its Cron Trigger**.
4. Set `RIVERBANC_CRON_SECRET` as a Cloudflare secret binding. Its value must
   exactly match the Supabase Vault secret `riverbanc_cron_secret`. Do not
   put either secret value in source control, logs or chat.
5. Verify the Worker deployment. Its fetch response is only a deployment
   health check; it does not prove that financial jobs are being dispatched.
6. Pause PostgreSQL cron job 15 and read back its state. Proceed only after
   `active = false` is confirmed.
7. Enable the Cloudflare Cron Trigger `* * * * *`.
8. Verify a scheduled invocation reaches the Edge Function and successfully
   processes a controlled test job. Check both Cloudflare and Supabase logs.
9. Keep PostgreSQL job 15 inactive. If verification fails, disable the
   Cloudflare trigger first, then reactivate PostgreSQL job 15 and verify it.

Do not delete the PostgreSQL job until the Cloudflare dispatcher has remained
stable through the agreed observation period.

## Security

- Sends no customer identifiers or document contents.
- Requires HTTPS and an allowlisted Supabase hostname and function path.
- Uses a Cloudflare secret binding, never a plain-text variable.
- Does not log response bodies or secret values.
- Does not perform underwriting or access Supabase tables.
