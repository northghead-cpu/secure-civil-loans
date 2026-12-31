# Marketplace KYC R2 migration-history reconciliation

## Scope

This note records a read-only comparison between the Riverbanc Marketplace production migration ledger and the migration files on `feature/marketplace-kyc-r2-integration`.

No migration-history rows were inserted, removed or rewritten.

## Observed production state

- Supabase project: `zdpeaxkormwjrgllwalq`.
- Production migration ledger contains 213 recorded versions.
- Latest recorded version: `20261231090531`.
- Version `20261217130000` is absent from the production ledger.
- Proposed R2 migration `20261231110000` is absent from the production ledger.
- Production exposes the seven-document, two-sided NRC lender release checks, but its security-source scanner RPCs remain Supabase-storage-only.
- Production KYC inventory remains 31 registered Supabase-backed rows; no R2 pointers or R2 registry rows were observed at preflight.

## Required reconciliation decision

The absent `20261217130000` version must not be inserted into Supabase migration history merely because its effects appear present in the live schema. The repository migration-history guard rejects out-of-order missing versions, and a blind history insert would falsely certify that the exact SQL file ran.

Before release, compare every DDL, function, trigger, index and policy effect of `20261217130000_two_sided_nrc_and_release_inventory.sql` with the live schema. Record each verified object and its definition hash. If all effects are present, use a separately reviewed, forward-only reconciliation migration that asserts those effects before application. Do not forge the historical version. If any effects differ, prepare a minimal additive repair with explicit rollback notes.

The new R2 migration remains pending until its SQL is statically reviewed and applied only as part of the coherent release.

## Current release blockers

1. The deployed private scanner RPCs are Supabase-storage-only. The branch migration contains R2-aware branches; the Edge Function must invoke those RPCs through the private PostgREST schema profile.
2. The R2 registry Edge Function and its service token are not deployed/configured.
3. Worker and Edge Function deployment configuration is not yet verified end-to-end.
4. Full migration tests, PostgreSQL migration execution tests and integration verification remain outstanding.

## Safety

- This is a reconciliation record, not an instruction to mutate production.
- Do not migrate the 31 registered objects in this step.
- Do not modify the 105 unreferenced objects.
- Do not alter validation states or delete Supabase originals.
- Keep production deployment closed until the complete acceptance suite passes.
