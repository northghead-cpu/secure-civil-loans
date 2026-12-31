import { describe, expect, it } from "vitest";
import {
  selectRegisteredDocuments,
  classifyMigrationRow,
  verifyR2PointerReceipt,
  assertBusinessMetadataUnchanged,
  assertCleanScanEvidence,
} from "./migrate-marketplace-kyc-to-r2.mjs";

const owner = "f3090000-0000-4000-8000-000000000001";
function row(overrides = {}) {
  return {
    id: "f3090000-0000-4000-8000-000000000002",
    user_id: owner,
    document_type: "NRC",
    document_side: "FRONT",
    storage_path: owner + "/nrc-front-1760000000001.png",
    pay_period: null,
    ocr_period: null,
    ocr_confidence: 99,
    validation_status: "VALID",
    rejection_reason: null,
    created_at: "2026-12-01T00:00:00Z",
    uploaded_by: owner,
    intake_source: "borrower",
    storage_provider: "supabase",
    storage_bucket: null,
    storage_version: null,
    storage_etag: null,
    ...overrides,
  };
}
function inventory(overrides = {}) {
  return Array.from({ length: 31 }, (_, i) => row({
    id: `f3090000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    storage_path: owner + `/nrc-front-176000000${String(i + 1).padStart(3, "0")}.png`,
    ...overrides(i),
  }));
}

describe("marketplace KYC R2 migration inventory and verification", () => {
  it("requires exactly the 31 registered KYC rows", () => {
    expect(() => selectRegisteredDocuments(inventory().slice(0, 30)))
      .toThrow("REGISTERED_KYC_INVENTORY_MUST_EQUAL_31");
    expect(selectRegisteredDocuments(inventory())).toHaveLength(31);
  });

  it("rejects duplicate document ids and duplicate storage paths", () => {
    const duplicateIds = inventory().map((entry, i) => i === 1 ? { ...entry, id: "f3090000-0000-4000-8000-000000000001" } : entry);
    const duplicatePaths = inventory().map((entry, i) => i === 1 ? { ...entry, storage_path: owner + "/nrc-front-176000000001.png" } : entry);
    expect(() => selectRegisteredDocuments(duplicateIds)).toThrow("REGISTERED_KYC_INVENTORY_INVALID");
    expect(() => selectRegisteredDocuments(duplicatePaths)).toThrow("REGISTERED_KYC_INVENTORY_INVALID");
  });

  it("rejects document types outside the KYC inventory contract", () => {
    const invalid = inventory().map((entry, i) => i === 0 ? { ...entry, document_type: "UNRELATED" } : entry);
    expect(() => selectRegisteredDocuments(invalid)).toThrow("REGISTERED_KYC_INVENTORY_INVALID");
  });

  it("keeps rejected and pending statuses unchanged during provider selection", () => {
    const rows = inventory(i => ({ validation_status: i === 0 ? "REJECTED" : i === 1 ? "PENDING" : "VALID" }));
    const selected = selectRegisteredDocuments(rows);
    expect(selected).toHaveLength(31);
    expect(selected[0].validation_status).toBe("REJECTED");
    expect(selected[1].validation_status).toBe("PENDING");
  });

  it("classifies existing R2 rows for verify-only without reading Supabase Storage", () => {
    const r2 = row({
      storage_provider: "cloudflare_r2",
      storage_bucket: "riverbanc-marketplace-documents-primary",
      storage_version: "etag-1",
      storage_etag: "etag-1",
    });
    expect(classifyMigrationRow(r2, true)).toBe("verify_r2");
    expect(classifyMigrationRow(r2, false)).toBe("already_r2");
  });

  it("rejects malformed R2 database pointers", () => {
    const invalid = row({
      storage_provider: "cloudflare_r2",
      storage_bucket: "wrong-bucket",
      storage_version: "etag-1",
      storage_etag: "stale-etag",
    });
    expect(() => classifyMigrationRow(invalid, true)).toThrow("REGISTERED_R2_METADATA_INVALID");
  });

  it("accepts only read-back receipts matching the registered R2 version and bounded size", () => {
    const r2 = row({
      storage_provider: "cloudflare_r2",
      storage_bucket: "riverbanc-marketplace-documents-primary",
      storage_version: "etag-1",
      storage_etag: "etag-1",
    });
    const receipt = {
      verified: true,
      version: "etag-1",
      sha256: "a".repeat(64),
      byte_length: 1024,
    };
    expect(verifyR2PointerReceipt(receipt, r2)).toEqual({ sha256: receipt.sha256, byteLength: 1024 });
    expect(() => verifyR2PointerReceipt({ ...receipt, version: "stale" }, r2))
      .toThrow("R2_READBACK_VERIFICATION_FAILED");
    expect(() => verifyR2PointerReceipt({ ...receipt, byte_length: 6 * 1024 * 1024 }, r2))
      .toThrow("R2_READBACK_VERIFICATION_FAILED");
  });

  it("checks business fields rather than changing KYC validation or document metadata", () => {
    const before = row({ validation_status: "REJECTED", rejection_reason: "Unreadable" });
    expect(() => assertBusinessMetadataUnchanged(before, { ...before, storage_provider: "cloudflare_r2" })).not.toThrow();
    expect(() => assertBusinessMetadataUnchanged(before, { ...before, validation_status: "VALID" }))
      .toThrow("KYC_METADATA_CHANGED_VALIDATION_STATUS");
  });

  it("rejects absent, stale or non-clean R2 scan evidence", () => {
    const r2 = row({
      storage_provider: "cloudflare_r2",
      storage_bucket: "riverbanc-marketplace-documents-primary",
      storage_version: "etag-1",
      storage_etag: "etag-1",
    });
    const evidence = {
      allowed: true,
      verdict: "clean",
      sha256: "a".repeat(64),
      byte_length: 1024,
      scanned_at: new Date().toISOString(),
      engine_version: "ClamAV/1.4.2",
    };
    expect(() => assertCleanScanEvidence(evidence, r2, evidence.sha256, 1024)).not.toThrow();
    expect(() => assertCleanScanEvidence({ ...evidence, verdict: "infected" }, r2, evidence.sha256, 1024))
      .toThrow("R2_CLEAN_SCAN_EVIDENCE_INVALID");
    expect(() => assertCleanScanEvidence({ ...evidence, scanned_at: "2000-01-01T00:00:00Z" }, r2, evidence.sha256, 1024))
      .toThrow("R2_CLEAN_SCAN_EVIDENCE_STALE");
  });
});
