# Riverbanc financial-analysis dispatcher

This Worker is intended to replace only the PostgreSQL scheduled HTTP
dispatcher. It calls the existing Supabase Edge Function once per minute.
Supabase remains authoritative for queue state, customer documents,
analysis, affordability, audit history and lender handoff.

## Deployment prerequisites

1. Confirm the existing Edge Function and financial_cron_authorized RPC.
2. Deploy this Worker to the correct Cloudflare account.
3. Set the secret separately:
   wrangler secret put RIVERBANC_CRON_SECRET
4. Verify scheduled execution and queue processing using a test job.
5. Keep the existing PostgreSQL cron enabled until the new dispatcher has
   passed verification and duplicate-processing behaviour is checked.
6. Disable the old scheduled database job only in a separately reviewed
   change after successful verification.

## Security

- Sends no customer identifiers or document contents.
- Requires HTTPS and an allowlisted Supabase hostname and function path.
- Uses a Cloudflare secret binding, never a plain-text variable.
- Does not log response bodies or secret values.
- Does not perform underwriting or access Supabase tables.
