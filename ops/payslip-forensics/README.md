# Marketplace payslip manipulation review

This integration is advisory. No result verifies authenticity, approves KYC,
rejects an applicant, changes a referral, or deletes original evidence.

The additive SQL queues PAYSLIP records, including existing inventory. The
Python PDF Forensics Suite runs on the approved private Infratel host. Cloudflare
Workers Free schedules and authenticates dispatch only; it never receives
borrower documents. Supabase remains the system of record and stores the leased
job queue, source object version, hash and advisory result.

## Data flow

1. The KYC interface creates or re-queues a payslip job in the private Supabase
   database queue. Applicants cannot submit or replace scanner verdicts.
2. A Cloudflare Worker Cron Trigger runs every 15 minutes and sends a small
   HMAC-signed dispatch request through the private Cloudflare Tunnel.
3. The VPS dispatch API binds to loopback only. It verifies HMAC-SHA256,
   timestamp, nonce and request bounds; replayed nonces are rejected using a
   local SQLite state file.
4. The dispatch API starts the bounded Python worker. The worker claims jobs
   using the existing service-only RPC, with a random lease bound to the exact
   source object version.
5. The worker retrieves evidence through the Marketplace-only Supabase Edge
   gateway. The Supabase service-role key stays inside Supabase. The VPS holds
   only a revocable worker-specific token, which cannot call arbitrary SQL,
   Auth administration or unrelated buckets.
6. The worker runs the pinned PDF structural analysis in a private temporary
   directory, checks the SHA-256 before and after analysis, removes temporary
   evidence, and submits only bounded advisory findings.
7. The gateway and database reject stale source versions, invalid leases,
   oversized results, unauthenticated calls and any attempt to claim authenticity.
8. Staff with an active first-party session and MFA read results using the
   existing KYC review screen. The private jobs table is not browser-accessible.

No customer evidence is uploaded to GitHub Actions or printed in logs. The
scanner API is not exposed on an unauthenticated public TCP port.

## Cloudflare Free capacity

- The forensic dispatcher runs every 15 minutes (96 requests/day).
- The existing financial-analysis dispatcher is a separate Worker. Cloudflare currently reports no Cron schedules or Worker secrets configured for it; this forensic change does not enable or alter that separate workflow.
- The forensic dispatcher would make 96 scheduled Worker invocations per day once activated, below the Workers Free 100,000-request daily allowance.
- Worker CPU use is limited to HMAC signing and one outbound HTTPS request.
  PDF analysis stays on the VPS and does not consume Worker CPU.
- No Cloudflare Queue is introduced: Supabase already provides durable job
  storage, row locking and leases. Cloudflare Free Queues retain messages for
  only 24 hours, so a second queue would add duplicated state without benefit.

## Required secrets

Configure the following only in protected secret stores:

| Secret | Location | Purpose |
| --- | --- | --- |
| MARKETPLACE_FORENSICS_WORKER_TOKEN | Supabase Edge Function secret and VPS environment | Authorizes the VPS worker to the private Supabase gateway |
| RIVERBANC_FORENSICS_DISPATCH_SECRET | Cloudflare Worker secret and VPS environment | HMAC authentication from Cloudflare to the VPS dispatcher |

Both must be independent random 32-byte base64url values. Never reuse Supabase
service-role keys, user passwords, GitHub tokens or the other worker's secret.

The VPS environment file also sets:
- RIVERBANC_FORENSICS_STATE_DB=/var/lib/riverbanc-payslip-forensics/dispatch.sqlite
- PYTHON_BIN=/usr/bin/python3
- MARKETPLACE_FORENSICS_WORKER_TOKEN=<protected secret>

Cloudflare Worker configuration:
- RIVERBANC_FORENSICS_RUN_URL=https://scanner.riverbanc.co.zm/run
- RIVERBANC_FORENSICS_DISPATCH_SECRET=<Cloudflare secret binding>

The hostname is a proposed Tunnel hostname, not a claim that DNS or the Tunnel
is already configured. Confirm the actual hostname before activation.

## VPS deployment

1. Use the approved private host only. Install Node.js 24+, Python 3 and the
   pinned requirements from requirements.txt.
2. Fetch and verify the pinned upstream PDF Forensics source using
   fetch_upstream.py. Preserve its licence and NOTICE.
3. Install the code under /opt/riverbanc-payslip-forensics and create the
   dedicated riverbanc-kyc user.
4. Create /etc/riverbanc-payslip-forensics/worker.env with mode 0600 and
   root ownership. Never place secrets in Git or chat.
5. Install riverbanc-payslip-forensics.service. The dispatch server binds to
   127.0.0.1:8787 only.
6. Configure Cloudflare Tunnel to route the approved hostname to
   http://127.0.0.1:8787. Do not open port 8787 to the public Internet.
7. Test synthetic requests for missing signatures, incorrect signatures,
   stale timestamps, invalid nonce, replay, invalid body and duplicate runs.

## Safe cutover

1. Validate the new Edge Function token policy and deploy it only to an
   isolated/preview environment first. The gateway must reject requests when
   its worker token is missing or invalid.
2. Configure the same private gateway token on the VPS and in the Supabase
   Edge Function secret store. Do not send it through Cloudflare.
3. Deploy the VPS service and Tunnel route; verify all authorization denials.
4. Deploy the Cloudflare Worker to a preview environment with its HMAC secret.
5. Trigger one synthetic job and verify the complete upload/queue/claim/read/
   analyze/complete/result round trip.
6. Verify source-version binding, hash matching, lease expiry, bounded retries,
   replay protection, no evidence in logs and advisory-only results.
7. Only after the full round trip passes, cut over from the GitHub scheduled
   workflow to the Cloudflare Cron Trigger. Never run both schedulers together.
8. Keep all components in preview until the complete agreed release set passes.
   No partial production deployment.

## Analysis limitations

The upstream analyzer detects structural edits. It misses cleanly fabricated
files and flattened image manipulation. Textless pages require manual review.
The synthetic evaluation is not an accuracy benchmark. Payroll-source
verification remains necessary.

The supplied service file is a deployment template, not an active service.
The VPS deployment, Tunnel route, secrets and live end-to-end test remain
unverified until approved infrastructure access is available.
