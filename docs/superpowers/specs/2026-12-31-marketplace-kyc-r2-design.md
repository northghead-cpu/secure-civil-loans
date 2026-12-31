# Marketplace KYC R2 Integration Design

**Date:** 2026-12-31
**Repository:** northghead-cpu/secure-civil-loans

## Intent

Move the marketplace's registered KYC documents to the existing EU-restricted Cloudflare R2 bucket and route future marketplace KYC uploads directly to R2. Preserve document ownership, validation state, metadata, privacy, auditability, malware scanning, and financial-analysis behavior throughout the transition.

## Goals

- Preserve the existing mobile-document gateway endpoints and behavior.
- Add a marketplace-specific interface to the existing `riverbanc-mobile-document-gateway` Worker, using the existing EU R2 binding.
- Authenticate marketplace operations independently and authorize every object against the authoritative `kyc_documents.user_id`.
- Keep R2 objects private; do not expose public object URLs.
- Preserve the current upload validation, PDF password handling, normalization, quota checks, and bank-statement registration behavior.
- Update scanning and financial analysis to read both Supabase Storage and R2 during transition.
- Migrate exactly the 31 objects referenced by `public.kyc_documents`, preserving all statuses and metadata.
- Verify each migrated object using SHA-256, size, and R2 read-back before updating its database reference.
- Retain Supabase source objects until all migration and end-to-end checks pass.

## Non-goals

- Do not migrate the 105 unreferenced objects in the `kyc-documents` bucket.
- Do not delete Supabase source objects during the migration.
- Do not change mobile-document endpoints or their data model.
- Do not broaden this work into unrelated marketplace, HRIS, or mobile features.
- Do not enable or reactivate continuous financial-analysis cron processing as part of this work.
- Do not deploy a partial feature set to production.

## Existing System Constraints

- Supabase project: `zdpeaxkormwjrgllwalq`.
- Existing EU R2 bucket: `riverbanc-marketplace-documents-primary`.
- Existing Worker: `riverbanc-mobile-document-gateway`, with R2 binding `MOBILE_DOCUMENTS`.
- The Worker currently authenticates mobile requests using Supabase Auth and a publishable key. That mechanism alone is not sufficient authorization for privileged marketplace operations.
- Marketplace uploads currently pass through `supabase/functions/upload-kyc-document/index.ts` and write to Supabase Storage bucket `kyc-documents`.
- Scanning currently reads Supabase Storage through `supabase/functions/marketplace-storage-worker/index.ts` and `handler.mjs`.
- Financial analysis currently downloads documents from Supabase Storage in `supabase/functions/analyse-financial-documents/index.ts`.
- The 31 referenced source objects all exist in Supabase Storage. There are 105 additional unreferenced objects outside this migration's scope.
- `kyc_documents.user_id` is the authoritative owner. Do not depend on `storage.objects.owner_id`.
- Existing statuses, rejection reasons, OCR metadata, pay-period metadata, uploader identity, intake source, and document-side information must remain unchanged.
- The six rejected and one pending bank statements remain part of the 31-document migration; migration must not silently omit them.
- Existing production data must not be overwritten or deleted.

## Approaches Considered

1. **Extend the existing Cloudflare Worker (selected).** Add separately authenticated marketplace operations while keeping mobile routes unchanged. This reuses the existing EU R2 binding and avoids another service, while requiring strict route and authorization separation.
2. **Create a separate marketplace Worker.** This offers stronger service-level isolation but adds another production service and configuration surface despite an existing suitable EU R2 gateway.
3. **Connect Supabase Edge Functions directly to R2.** This would require introducing and managing R2 credentials in the Supabase environment and a second access model. It is not preferred while the existing Worker already has the required R2 binding.

## Design

### 1. Marketplace gateway and authorization

Extend `riverbanc-mobile-document-gateway` with marketplace-specific routes that do not alter existing mobile routes. Validate the Supabase user bearer token against Supabase Auth, then perform server-side authorization for the requested document and operation. Use a dedicated server-to-server authentication mechanism for trusted service calls; do not treat the publishable key or a user token as a privileged worker credential. Never accept an arbitrary R2 key as sufficient proof of ownership.

R2 keys must be derived or validated against the authoritative owner and document record, using an owner-scoped namespace. The Worker must reject cross-user access, malformed keys, unsupported operations, oversized content, invalid content types, and stale document versions. R2 remains private.

### 2. Future marketplace uploads

Keep `upload-kyc-document` as the marketplace upload entry point so its existing authentication, session checks, assisted-upload checks, manual bank-statement checks, file validation, PDF password unlock, sanitization, and image normalization remain in force. Replace the final storage write with a securely authenticated call to the marketplace Worker. The Worker writes to R2 and returns verified object metadata. Only then should the existing registration path record provider, bucket, key, version/etag, and document metadata in `public.kyc_documents`.

Failures must not leave a database record pointing to a missing or unverified object. If registration fails after an R2 write, perform safe cleanup or record a recoverable orphan for reconciliation; never delete a pre-existing object.

### 3. Scanning and financial analysis

Add a provider-aware read path for the marketplace storage worker and financial analysis. Supabase-backed records continue to read from Supabase Storage; R2-backed records are read through the authenticated marketplace gateway. Validate owner, key, size, version/etag, and content hash before processing. Preserve existing scan recording, evidence, assessment, parser version, calculation version, and audit behavior.

A document must not be treated as clean merely because it was migrated. Malware scan state must be checked independently. Missing or non-clean scan results remain visible and block downstream use according to the existing security policy.

### 4. Migration of the 31 registered documents

Build a resumable, idempotent migration that selects only the 31 registered records whose provider is Supabase. For each record:
1. Read the source object from the expected `kyc-documents` bucket and confirm it matches the registered path.
2. Compute source SHA-256 and byte length.
3. Upload to an owner-scoped private R2 key.
4. Read the R2 object back and verify byte length and SHA-256.
5. Record R2 version/etag and migration evidence.
6. Update that record's storage reference only after successful verification, preserving all unrelated columns.
7. Re-read the database row and R2 object to verify the committed reference.

Retries must be safe. A failed item remains on Supabase and is reported; a partial batch must not be represented as complete. The 105 unreferenced objects are excluded. Do not delete any Supabase source object in this work.

### 5. Verification and release

Test authorization, upload, private retrieval, cross-user denial, invalid content, size limits, stale versions, cleanup behavior, malware scanning, financial analysis, migration retries, and database metadata preservation. Verify all 31 references and hashes, and exercise real end-to-end workflows for new uploads and existing migrated records. Production release is permitted only after the complete agreed scope passes as one coherent release. Do not deploy partial components or re-enable the disabled cron as an incidental side effect.

## Security and Failure Requirements

- No public bucket access or public document URLs.
- No service-role key or R2 secret embedded in client code.
- No authorization based solely on caller-supplied owner IDs or object keys.
- All reads and writes must be bound to authenticated identity and authoritative database ownership.
- Do not update a database reference until R2 read-back verification succeeds.
- Preserve Supabase originals until the entire release passes end-to-end verification.
- Log operational identifiers and outcomes without logging document contents, credentials, or unnecessary PII.
- Migration must be resumable and must report per-record success/failure without hiding failed records.

## Open Implementation Details

The implementation must inspect current database constraints, triggers, and storage metadata semantics before changing provider fields. It must also confirm the existing Worker secret-management mechanism and choose a dedicated authenticated service-call design without exposing credentials. Any schema changes must be minimal, reversible where practical, and tested against the live schema before application.

## Acceptance Criteria

- Existing mobile gateway routes behave unchanged.
- Marketplace uploads are validated by the existing upload function and stored privately in the EU R2 bucket.
- A user cannot read, overwrite, or register another user's object.
- Scanner and financial analysis can securely process both Supabase-backed and R2-backed records.
- Exactly 31 registered records are migrated; all 31 retain their original business metadata and validation statuses.
- Each migrated R2 object matches its source byte length and SHA-256 and can be read back through the authorized path.
- The 105 unreferenced Supabase objects remain untouched.
- Supabase originals remain present.
- New upload, scan, financial-analysis, and user-access workflows pass end-to-end verification.
- No partial production deployment occurs.
