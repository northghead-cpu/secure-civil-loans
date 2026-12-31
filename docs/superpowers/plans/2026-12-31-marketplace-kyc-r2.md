# Marketplace KYC R2 Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route future marketplace KYC uploads to private EU Cloudflare R2, migrate exactly 31 registered documents with checksum verification, and preserve secure scanning and financial analysis.

**Architecture:** Extend the existing `riverbanc-mobile-document-gateway` Worker with separately authenticated marketplace operations while preserving mobile routes. Keep the current Supabase upload function as the validation and authorization entry point, add provider-aware reads to scanning and financial analysis, then run an idempotent 31-record migration with read-back verification before changing each database reference.

**Tech Stack:** Cloudflare Workers and R2, Supabase Edge Functions and Postgres, Deno/TypeScript, Node.js scripts, existing Vitest and repository security-test scripts.

**Spec:** `docs/superpowers/specs/2026-12-31-marketplace-kyc-r2-design.md`

## Global Constraints

- Work only in `northghead-cpu/secure-civil-loans`.
- Preserve existing mobile Worker routes and behavior.
- Use the existing EU bucket `riverbanc-marketplace-documents-primary` and existing `MOBILE_DOCUMENTS` R2 binding.
- Keep R2 objects private; never expose public object URLs.
- Use `kyc_documents.user_id` as authoritative ownership.
- Do not migrate the 105 unreferenced objects.
- Do not delete Supabase source objects.
- Preserve all 31 records' business metadata and validation statuses, including rejected and pending records.
- Do not place service-role or R2 credentials in client code.
- Do not reactivate the disabled financial-analysis cron.
- Do not deploy any partial feature set to production.
- Do not change production database references until each R2 object has passed read-back SHA-256 and byte-length verification.
- Inspect current database constraints, triggers, and provider metadata semantics before any schema or row changes.

## Review Focus

1. **Cross-user access:** a valid user token must not authorize access to another user's object; test owner mismatch on upload, read, and delete.
2. **Credential and replay failures:** missing, invalid, expired, or replayed service credentials must fail closed; do not log credential values.
3. **Stale or replaced objects:** a mismatched version/etag or changed source must stop scan/analysis and must not update the database pointer.
4. **Partial migration and retries:** failed uploads, interrupted runs, duplicate retries, and database-update failures must not create false success or delete originals.
5. **Unscanned/rejected/pending documents:** migration must preserve validation state and must not promote missing/non-clean malware scan results to clean.

---

### Task 1: Establish the gateway source and secure marketplace contract

**Files:**
- Create or adopt the canonical tracked source for the existing Worker at `cloudflare/mobile-document-gateway/index.js` (only after confirming this is the same deployed Worker source; do not create a second Worker).
- Create: `cloudflare/mobile-document-gateway/index.test.mjs`
- Modify: `wrangler.jsonc` only if required to represent the existing Worker name, entrypoint, and EU R2 binding without changing deployment targets.

**Interfaces:**
- Produces marketplace Worker routes for authenticated upload, read, and object verification.
- Existing `/health`, `/documents`, and `/upload` mobile routes remain behaviorally unchanged.
- The marketplace contract accepts document identity and operation intent, not arbitrary caller-authorized R2 keys.

- [ ] **Step 1: Capture and compare the deployed Worker source** against the repository's Cloudflare assets and verify the existing Worker name, bindings, routes, and deployment settings. Do not overwrite a different source or alter the deployed Worker.
- [ ] **Step 2: Write failing Worker tests** for marketplace route authentication, ownership enforcement, invalid key rejection, unsupported content type, size limit, stale version, private reads, and mobile route compatibility.
- [ ] **Step 3: Run the focused tests** and confirm they fail for the missing marketplace contract.
- [ ] **Step 4: Implement the marketplace route contract** in the canonical Worker source, preserving existing mobile route behavior and using a dedicated service authentication mechanism separate from mobile user authentication.
- [ ] **Step 5: Run the Worker test suite** and confirm all security and compatibility tests pass.
- [ ] **Step 6: Verify Worker configuration** points to the existing EU R2 bucket and does not add a public route or a new Worker service.

### Task 2: Route future marketplace uploads to R2

**Files:**
- Modify: `supabase/functions/upload-kyc-document/index.ts`
- Create: `supabase/functions/upload-kyc-document/storage-client.mjs` (or follow the existing local module convention if one is already present)
- Create: `supabase/functions/upload-kyc-document/storage-client.test.mjs`

**Interfaces:**
- Storage client exposes `putMarketplaceDocument(input)` and returns the verified private object key, version/etag, byte length, and SHA-256.
- Existing `upload-kyc-document` request and response contract remains compatible with current callers unless a verified response extension is required.
- Existing RPC `record_manual_bank_statement` remains the registration authority for manual bank statements.

- [ ] **Step 1: Write failing tests** proving the upload handler preserves authentication, upload-session checks, assisted-target checks, bank-statement checks, validation, PDF unlock, normalization, and quota behavior while routing the final write to R2.
- [ ] **Step 2: Run focused tests** and confirm the new storage path is not implemented.
- [ ] **Step 3: Implement the authenticated Worker client** with bounded request/response handling, timeout behavior, and no secret exposure.
- [ ] **Step 4: Replace the final Supabase Storage write** with the Worker upload call; persist the returned R2 metadata only after successful object verification and existing registration authorization.
- [ ] **Step 5: Implement safe failure cleanup** for newly created R2 objects when database registration fails, ensuring cleanup can never remove an existing object.
- [ ] **Step 6: Run focused tests and existing KYC upload security tests**; verify legacy validation-only and extraction-only paths do not write to R2.

### Task 3: Add provider-aware malware scanning

**Files:**
- Modify: `supabase/functions/marketplace-storage-worker/index.ts`
- Modify: `supabase/functions/marketplace-storage-worker/handler.mjs`
- Create: `supabase/functions/marketplace-storage-worker/storage-provider.test.mjs`
- Modify: `scripts/test-marketplace-storage.mjs` if required to include R2 provider cases.

**Interfaces:**
- Extend the current read adapter so it can resolve a source by registered document identity and provider.
- Supabase-backed sources continue to use the existing allowlisted buckets.
- R2-backed sources are read through the authenticated marketplace Worker and are checked against owner, key, version/etag, size, and SHA-256.

- [ ] **Step 1: Write failing tests** for Supabase and R2 reads, owner mismatch, invalid provider, version mismatch, oversized object, unavailable R2 gateway, and non-clean/missing scan state.
- [ ] **Step 2: Run focused tests** and confirm R2 reads are unsupported.
- [ ] **Step 3: Implement provider-aware read resolution** without weakening the existing scan token or source-version checks.
- [ ] **Step 4: Preserve existing scan recording semantics** and ensure migration does not itself mark an object clean.
- [ ] **Step 5: Run storage security tests** and verify both providers follow the same fail-closed scan policy.

### Task 4: Add provider-aware financial analysis reads

**Files:**
- Modify: `supabase/functions/analyse-financial-documents/index.ts`
- Create: `supabase/functions/analyse-financial-documents/document-storage.mjs`
- Create: `supabase/functions/analyse-financial-documents/document-storage.test.mjs`

**Interfaces:**
- Provider-aware metadata capture returns `storage_object_id`, `storage_object_version`, and verified content bytes for a document.
- Supabase and R2 sources produce the same internal evidence shape consumed by the existing parser and history code.
- Existing `PARSER_VERSION`, `CALCULATION_VERSION`, financial job lease checks, assessment history, and authorization logic remain unchanged.

- [ ] **Step 1: Write failing tests** for Supabase reads, R2 reads, owner-prefix enforcement, version mismatch, missing scan evidence, oversized documents, and unavailable gateway behavior.
- [ ] **Step 2: Run focused tests** and confirm R2-backed analysis is unsupported.
- [ ] **Step 3: Implement provider-aware source metadata and download logic** using the authenticated Worker for R2-backed documents.
- [ ] **Step 4: Keep analysis blocked** when malware scan state is missing or non-clean under the existing policy.
- [ ] **Step 5: Run financial-analysis tests** and confirm parser versions, calculation versions, evidence shape, and lease checks are unchanged.

### Task 5: Build the resumable 31-record migration

**Files:**
- Create: `scripts/migrate-marketplace-kyc-to-r2.mjs`
- Create: `scripts/migrate-marketplace-kyc-to-r2.test.mjs`
- Create: `supabase/operations/marketplace-kyc-r2-preflight.sql`
- Create: `supabase/operations/marketplace-kyc-r2-verify.sql`
- Add a database migration under `supabase/migrations/` only if inspection proves a minimal schema change is required. Do not add speculative schema changes.

**Interfaces:**
- Migration reads the registered `public.kyc_documents` inventory and selects only Supabase-backed records in the `kyc-documents` bucket.
- Per-record result is `{ documentId, status, sourceSha256, destinationSha256, byteLength, destinationKey, destinationVersion, errorCode }`.
- A record's database pointer changes only after R2 read-back verification succeeds.

- [ ] **Step 1: Write failing migration tests** for exactly-31 selection, exclusion of unreferenced objects, rejected/pending status preservation, source hash mismatch, R2 hash mismatch, interruption, retry idempotency, and database update failure.
- [ ] **Step 2: Run migration tests** and confirm the migration behavior is not implemented.
- [ ] **Step 3: Inspect live schema constraints, triggers, indexes, and storage metadata semantics** using read-only queries; record whether a schema migration is actually necessary.
- [ ] **Step 4: Implement a dry-run preflight** that reports the 31 eligible rows and confirms no other objects are selected.
- [ ] **Step 5: Implement per-record transfer and verification**: source read, SHA-256, byte length, private R2 upload, R2 read-back, hash/size comparison, then conditional database pointer update preserving every unrelated column.
- [ ] **Step 6: Implement resume and reconciliation behavior** so a retry safely verifies an already-uploaded destination, detects stale source/destination state, and never deletes the Supabase original.
- [ ] **Step 7: Run the migration test suite** against fixtures and a non-production R2 test object; do not run the 31-record production migration until the full feature set is integrated and approved for release.

### Task 6: Full-loop integration verification and release gate

**Files:**
- Modify or create focused tests in the task-owned test paths above.
- Create: `scripts/verify-marketplace-kyc-r2.mjs`
- Create: `scripts/verify-marketplace-kyc-r2.test.mjs`

**Interfaces:**
- Verification report includes per-document provider, status, source/destination hash, byte length, owner check, scan state, and analysis-read result without exposing document contents or unnecessary PII.
- Release gate fails if any registered document is missing, any hash differs, any original is missing, any cross-user access succeeds, or any end-to-end workflow fails.

- [ ] **Step 1: Write failing integration checks** for mobile endpoint compatibility, new marketplace upload, authorized read, cross-user denial, malware scanning, financial analysis, migration metadata preservation, and source-object retention.
- [ ] **Step 2: Run the integration checks** and confirm failures are surfaced individually.
- [ ] **Step 3: Implement the verification runner** with safe, non-sensitive output and explicit failure counts.
- [ ] **Step 4: Run focused unit and security suites**, then `npm test`, `npm run lint`, `npx tsc -b`, and `npm run build`.
- [ ] **Step 5: Verify the complete workflow** against a non-production test object and verify production inventory read-only: exactly 31 referenced records, all original source objects present, and 105 unreferenced objects untouched.
- [ ] **Step 6: Execute the 31-record migration only after all integration checks pass**, then verify all 31 destination hashes, database references, metadata, scan states, and financial-analysis reads.
- [ ] **Step 7: Confirm the entire release is coherent** across Worker, Edge Functions, database changes (if any), configuration, and user workflows. Do not deploy any partial component. Do not enable the disabled cron.
- [ ] **Step 8: Report the evidence and any remaining blockers**; production deployment remains gated until the complete release passes.

---

## Plan Self-Review

- **Spec coverage:** gateway and authorization (Task 1); future uploads and safe cleanup (Task 2); scanning and malware state (Task 3); financial analysis and evidence preservation (Task 4); exact 31-record migration, idempotency, checksums, metadata, and source retention (Task 5); end-to-end verification and no partial release (Task 6).
- **Step scan:** each task has a failing-test-first cycle, a focused implementation step, and explicit verification. Live migration is separated from fixture and non-production tests.
- **Type consistency:** Worker upload metadata is consumed by the upload function; provider-aware reads are used by both scanning and analysis; migration and verification report shapes are aligned.
- **Review focus:** all five high-risk input classes are assigned to tests in the owning tasks.
- **Proportion:** six tasks map to the six distinct deliverables in the approved design; no unrelated feature work is included.
- **Known implementation discovery:** the deployed Worker source must be compared with repository Cloudflare assets before adopting `cloudflare/mobile-document-gateway/index.js`. If that path is not the canonical source location, use the actual existing path; do not duplicate or replace an unrelated Worker.
