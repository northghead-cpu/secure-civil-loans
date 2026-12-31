# Riverbanc payslip-forensics dispatcher (Workers Free)

This Worker is a scheduler and authenticated dispatcher only. It does not download,
parse or store borrower documents. The Supabase database remains the durable job
queue and source of truth. The private Infratel host runs the Python forensic
engine; Cloudflare Free only signs a small dispatch request.

## Free-plan fit

- One Cron Trigger every 15 minutes (96 invocations/day).
- The existing financial-analysis dispatcher is a separate Worker. Cloudflare currently reports no Cron schedules or Worker secrets configured for it; this forensic change does not enable or alter that separate workflow.
- The forensic Worker itself would make 96 scheduled invocations/day once activated, below the Workers Free allowance of 100,000 requests/day.
- The Worker performs a small HMAC operation and one outbound HTTPS request. It
  must remain below the 10 ms CPU limit; all document processing stays off Worker.
- No Cloudflare Queue is added. Supabase already has a durable, leased database
  queue. This avoids duplicating job state and avoids the Free Queue's 24-hour
  retention ceiling.

## Private scanner endpoint

Set the Worker variable RIVERBANC_FORENSICS_RUN_URL to the private Tunnel URL,
for example https://scanner.riverbanc.co.zm/run.

Set the Worker secret with: wrangler secret put RIVERBANC_FORENSICS_DISPATCH_SECRET

The secret must be a randomly generated 32-byte base64url value. The same secret
is installed in the VPS service environment as
RIVERBANC_FORENSICS_DISPATCH_SECRET. Never put it in source control or chat.

The Worker signs timestamp.nonce.raw-body with HMAC-SHA256. The VPS verifies
the signature, enforces a five-minute timestamp window, and records nonces in
SQLite to reject replay. Requests contain only a bounded batch size, never a
borrower identifier, document path or document content.

## Safe cutover

1. Prepare the VPS Python runtime, pinned forensic dependencies and upstream
   source; run synthetic-only tests.
2. Install the loopback-only dispatch service and expose it through Cloudflare
   Tunnel. Verify that unauthenticated, stale, malformed and replayed requests
   are rejected.
3. Configure the Worker URL and HMAC secret.
4. Deploy the Worker to a non-production/preview environment first. Trigger it
   manually and verify a synthetic job completes in Supabase.
5. Verify leases, retries, source-version binding, hash matching and no evidence
   in logs. Confirm the forensic result remains advisory.
6. Only after the complete end-to-end round trip passes, cut over from the
   GitHub scheduled workflow to the Cloudflare Cron Trigger. Do not run both
   schedulers concurrently.
7. Keep all release components in preview until the complete agreed release set
   passes. No partial production deployment.

The current repository does not contain the live VPS hostname, installed runtime,
Tunnel route or deployed secrets. Those must be provisioned through approved
infrastructure access before activation.
