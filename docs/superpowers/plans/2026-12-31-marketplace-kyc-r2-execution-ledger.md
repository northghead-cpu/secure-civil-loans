# Marketplace KYC R2 execution ledger

Plan: docs/superpowers/plans/2026-12-31-marketplace-kyc-r2.md
Spec: docs/superpowers/specs/2026-12-31-marketplace-kyc-r2-design.md
Branch: feature/marketplace-kyc-r2-integration
Base: main

## Operating loop
- Continue tasks in plan order; do not repeat completed inspection.
- Keep production deployment and the live 31-object migration gated until the integrated release passes.
- No changes to mobile endpoints, unreferenced Supabase objects, financial cron state, or unrelated app areas.
- Record evidence for each verification and remediation iteration here.

## Current checkpoint
- [x] Approved scope/spec/plan recovered from repository.
- [x] Existing Worker source retrieved from deployed Cloudflare Worker API.
- [x] Confirmed deployed Worker name is riverbanc-mobile-document-gateway.
- [x] Confirmed deployed R2 binding MOBILE_DOCUMENTS uses riverbanc-marketplace-documents-primary.
- [x] Confirmed repository has no tracked mobile gateway Worker source; cloudflare/financial-analysis-dispatcher is a different Worker and must not be overwritten.
- [x] Read-only production KYC inventory reconfirmed: 31 rows; 31 Supabase-backed; 0 R2-backed; 6 REJECTED; 1 PENDING. No live KYC records modified.
- [x] Read-only source inventory preflight: all 31 objects exist; all are 1 byte–5 MB; largest 1,689,726 bytes; total 12,543,819 bytes.
- [x] Task 1 implementation drafted: exact deployed Worker source anchored; isolated marketplace routes and security tests added.
- [x] Task 2 implementation drafted: existing upload validation retained; future uploads call the private R2 gateway and attach R2 metadata through DB triggers.
- [x] Task 3 implementation drafted: staged/committed R2 scanner reads; ClamAV runner integration; clean evidence required before pointer commit; stale/infected/error states fail closed.
- [x] Task 4 implementation drafted: provider-aware financial analysis, payslip forensics, staff document reads and lender release/validation.
- [x] Task 5 implementation drafted: default dry-run, explicit execute, exact 31-row inventory, stable source version/hash check, R2 readback, fresh malware scan, pointer commit, post-commit verification and retained Supabase originals.
- [ ] Task 6: local repository tests, lint, typecheck, build, DB migration simulation, and end-to-end integration verification.
- [ ] Production secret provisioning, Edge Function/Worker deployment, migration dry-run report, live scan and 31-object migration. Production release gate remains closed.

## Latest read-only preflight evidence
- Production KYC inventory: 31 rows, all storage_provider='supabase'.
- Referenced source objects: 31/31 present in kyc-documents.
- Size range: 18,377–1,689,726 bytes; none exceed the 5 MB destination cap.
- Total source bytes: 12,543,819.
- No R2 KYC objects or live KYC pointer changes detected.

## Verification status
- SQL static structure review before the latest trigger/MIME additions: 88 statements, 29 unique function definitions, no duplicate function definitions, balanced dollar-function delimiters, and no malformed statement starts. The latest additions still require the same recheck. This is not a PostgreSQL execution test.
- Repository tests/build/lint/typecheck have not run in this session because a local repository checkout/runtime is not available through the current GitHub connector.
- No Edge Function secrets have been configured. No new Worker deployment or Supabase migration has been applied by this work; the pre-existing gateway Worker remains deployed.
- No document has been copied to R2, scanned, or migrated.
- Do not mark implementation complete or unlock production deployment until Task 6 and the production end-to-end gate pass.

## Rulings
- Ruling: repository wrangler.jsonc is the Vite static-site Worker config, not the deployed mobile gateway — do not edit it to target riverbanc-mobile-document-gateway; use the exact existing gateway source/config contract discovered in Cloudflare so the Vite deployment target is unchanged. Cost if wrong: deployment misroutes or changes unrelated web hosting.
- Ruling: preserve Supabase originals and all pending/rejected status values; migration only moves storage reference after SHA-256 and byte-length read-back verification. Cost if wrong: source recoverability or KYC status integrity is lost.
- Ruling: production migration version `20261217130000` is absent although later schema effects are present — do not insert a historical ledger entry. Require object-by-object live definition comparison and a forward-only assertive reconciliation before the R2 migration. Cost if wrong: falsified migration history or duplicate schema side effects.

## Test and remediation evidence
- Regression test added: `supabase/functions/marketplace-storage-worker/worker-rpc.test.mjs` covers private-schema RPC routing, explicit RPC allowlisting and fail-closed errors.
- The hosted connector-only session does not provide a runnable project checkout. The new test and full suite remain unexecuted; no test-pass claim is made.

## 2026-12-31 continuation checkpoint (latest PR head: 014b1e6f)

### Branch work completed in this continuation
- Added narrow public scanner wrappers to the R2 migration for the service-role worker. Each wrapper checks the service-role JWT, delegates to the corresponding private function, revokes all other roles and grants only service_role.
- Updated marketplace-storage-worker to call only the three scanner wrappers through its RPC allowlist. Added tests covering wrapper allowlisting and fail-closed errors.
- Fixed the migration runner's mixed-provider resume path. Already-R2 rows are verified through R2 gateway version/hash and scan evidence and are no longer incorrectly read from Supabase Storage during verify-only. Supabase rows still require source version/hash validation, R2 read-back, malware scanning, pointer commit, metadata re-read, and retained-original verification.
- Added migration inventory validation for exactly 31 rows, unique IDs/paths, supported KYC document types, owner-scoped paths and allowed validation statuses.
- Added migration runner tests covering exact inventory size, rejected/pending preservation, R2 verification classification, pointer/receipt integrity, metadata preservation and clean/fresh scan evidence.
- Added read-only preflight and post-migration verification SQL. Both report the registered inventory and unreferenced object counts separately; neither mutates data.
- Added the production migration-history reconciliation note. It expressly avoids inserting a fabricated 20261217130000 history row and requires object-by-object live schema comparison before a forward-only reconciliation.
- Fixed financial analysis compilation: replaced the undefined documentPathFor call with the exact KYC row storage_path, moved SHA-256 to the shared ArrayBuffer-safe helper, and retained the existing hex encoder for handoff signature generation. Added a SHA-256 regression test for sliced Uint8Array input.

### Current branch review/CI evidence
- Draft PR #141 targets main. It remains draft and unmerged.
- Latest PR head: 014b1e6f336fdc6006482df630912803061b7594.
- Earlier CI run at 571260ee passed the full Vitest run and Marketplace migration-history, RBAC, database foundation, document sharing, KYC source authorization, private storage, KYC export, encrypted backup/recovery and assessment request-security regressions. Its financial-analysis Deno check caught an undefined path helper and ArrayBuffer typing issues; those were repaired in later commits.
- Deno check on the subsequent commit ba9bb179 found one remaining missing hex encoder reference. The encoder has now been restored in 014b1e6f.
- Latest runs triggered for 014b1e6f are still in progress; no final pass is claimed here. Vercel's GitHub status is failing with the provider build-rate-limit URL. CI's production dependency audit has also failed on 35 vulnerabilities (2 critical, 12 high, 18 moderate, 3 low) in the existing dependency tree. The KYC branch has not changed package manifests or lockfiles.
- A full PR reviewer submission/thread has not yet appeared. The gh-review-loop hosted helper could not be run in this connector-only environment because its local gh/Python script runtime and saved verification profile were unavailable; no reviewer feedback is fabricated.

### Production state unchanged
- No Supabase migration was applied; the proposed R2 migration remains absent from production history.
- No new Edge Function or Cloudflare Worker was deployed by this work. The pre-existing `riverbanc-mobile-document-gateway` Worker remains deployed and bound to the EU R2 bucket; Cloudflare's secret-binding list is empty.
- No KYC document was copied, scanned, deleted or migrated. The 31 registered records remain Supabase-backed, and the 105 unreferenced Supabase objects remain untouched.
- The financial-analysis cron was not enabled or otherwise modified.
- Production rollout remains blocked until all branch CI, SQL execution against a non-production database, secret/deployment configuration, authenticated Worker/Edge Function integration tests and the 31-object dry-run verification are complete.

## 2026-12-31 continuation checkpoint (post-merge follow-up: c7f7c8f0)

### Integration state
- PR #141 was merged to `main`; merge commit: `5de5c605b92fc1e090e127957a97d3ac17d2da38`.
- The later financial-analysis RPC correction is tracked in follow-up draft PR #142 against `main`; current branch head at this checkpoint: `c7f7c8f09f4e5cc580fd2cf2e59fc4b0900b8468`.
- PR #142's net diff is limited to two source RPC name substitutions in `analyse-financial-documents/index.ts` and the corrected pre-migration preflight SQL. The final source file preserves the full analysis pipeline; both source metadata lookup and source-version revalidation use `public.marketplace_storage_worker_source_object`.
- Production schema inspection confirmed the delegated private functions have the exact expected signatures and results: source page and source object return `jsonb`; scan recorder returns `void`. All three private functions are executable by service_role and not executable by anon/authenticated.
- The preflight SQL was corrected to avoid referencing the not-yet-created R2 registry table. It now reads only existing production tables and was executed read-only against production successfully.

### Production preflight evidence
- Project status: `ACTIVE_HEALTHY`; PostgreSQL 17.6.1.
- R2 registry table `private.marketplace_kyc_r2_upload_objects` is absent, confirming the proposed migration has not been applied. Existing `private.marketplace_storage_scans` is present with columns `object_id, object_version, sha256, verdict, engine_version, definitions_at, scanned_at`.
- Registered KYC inventory: 31 documents; all 31 Supabase-backed; 24 VALID, 1 PENDING, 6 REJECTED, 0 REVIEW.
- All 31 registered Supabase sources exist and have byte lengths within the configured 5 MiB cap. Source byte-length range: 18,377 to 1,689,726 bytes; total: 12,543,819 bytes.
- Owner-path mismatches: 0. Duplicate registered storage paths: 0.
- Supabase bucket object count: 136; unreferenced objects: 105. The 105 unreferenced objects are explicitly excluded from migration scope.
- The migration ledger currently ends at `20261231090531`; `20261217130000` remains absent. Do not backfill the missing historical version. Keep the forward-only, object-by-object reconciliation requirement.

### Current checks on c7f7c8f0
- Financial-document analysis workflow passed, including its Deno check.
- Handshake Edge Function type-check passed; web build and unit tests were still running at the time of this checkpoint.
- Direct Customer Sheets workflow passed.
- Main CI Vitest/regression/typecheck/lint/build jobs were still running at the time of this checkpoint; the production dependency audit failed with the pre-existing 35 advisories (2 critical, 12 high, 18 moderate, 3 low). Secret scan passed.
- No independent reviewer submission or review comments have been recorded for PR #142.
- The connector-only environment does not provide the local `gh` CLI/Python reviewer profile required by the dedicated gh-review-loop helper. Do not claim that helper ran.

### Production boundary remains unchanged
- No production migration applied; no registry table created.
- No new Edge Function or Cloudflare Worker was deployed by this work. The pre-existing `riverbanc-mobile-document-gateway` Worker remains deployed and bound to the EU R2 bucket; Cloudflare's secret-binding list is empty.
- No KYC documents copied, scanned, deleted or migrated.
- No KYC pointer or validation state changed.
- Financial-analysis cron remains unchanged.
- Remaining gates: complete current CI; resolve or explicitly disposition the dependency audit before release; obtain independent review; test migration SQL on a non-production database; configure and verify Edge/Worker secrets and deployment; run authenticated end-to-end tests; execute the 31-record dry-run with read-back, clean-scan and source-retention evidence. Production migration remains locked until all gates pass.
