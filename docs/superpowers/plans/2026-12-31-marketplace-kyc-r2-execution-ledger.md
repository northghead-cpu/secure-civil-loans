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
- No Edge Function secrets have been configured. No Worker deployment or Supabase migration has been applied.
- No document has been copied to R2, scanned, or migrated.
- Do not mark implementation complete or unlock production deployment until Task 6 and the production end-to-end gate pass.

## Rulings
- Ruling: repository wrangler.jsonc is the Vite static-site Worker config, not the deployed mobile gateway — do not edit it to target riverbanc-mobile-document-gateway; use the exact existing gateway source/config contract discovered in Cloudflare so the Vite deployment target is unchanged. Cost if wrong: deployment misroutes or changes unrelated web hosting.
- Ruling: preserve Supabase originals and all pending/rejected status values; migration only moves storage reference after SHA-256 and byte-length read-back verification. Cost if wrong: source recoverability or KYC status integrity is lost.
- Ruling: production migration version `20261217130000` is absent although later schema effects are present — do not insert a historical ledger entry. Require object-by-object live definition comparison and a forward-only assertive reconciliation before the R2 migration. Cost if wrong: falsified migration history or duplicate schema side effects.

## Test and remediation evidence
- Regression test added: `supabase/functions/marketplace-storage-worker/worker-rpc.test.mjs` covers private-schema RPC routing, explicit RPC allowlisting and fail-closed errors.
- The hosted connector-only session does not provide a runnable project checkout. The new test and full suite remain unexecuted; no test-pass claim is made.
