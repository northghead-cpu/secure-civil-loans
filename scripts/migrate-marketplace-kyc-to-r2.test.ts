import { describe, expect, it } from "vitest";
import {
  assertBusinessMetadataUnchanged,
  selectRegisteredDocuments,
  verifyR2Receipt,
  assertCleanScanEvidence
} from "./migrate-marketplace-kyc-to-r2.mjs";

const USER = "f3090000-0000-4000-8000-000000000001";
const BASE = {
  id: "f3090000-0000-4000-8000-000000000002",
  user_id: USER,
  document_type: "PAYSLIP",
  document_side: null,
  storage_path: USER + "/payslip-1760000000001.pdf",
  pay_period: "2026-11-01",
  ocr_period: "November 2026",
  ocr_confidence: 99,
  validation_status: "REJECTED",
  rejection_reason: "Source rejected before migration",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-02T00:00:00Z",
  uploaded_by: null,
  intake_source: "borrower_upload",
  storage_provider: "supabase",
  storage_bucket: null,
  storage_version: null,
  storage_etag: null
};
function inventory() {
  return Array.from({length:31},(_,i)=>({...BASE,id:"f3090000-0000-4000-8000-"+String(i+1).padStart(12,"0")}));
}
describe("31-record Marketplace KYC R2 migration",()=>{
  it("selects only registered Supabase records and ignores all unreferenced storage objects",()=>{
    const rows=inventory();
    rows[0]={...rows[0],storage_provider:"cloudflare_r2",storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:"etag",storage_etag:"etag"};
    const selected=selectRegisteredDocuments(rows);
    expect(rows).toHaveLength(31);
    expect(selected).toHaveLength(30);
    expect(selected.every(row=>row.storage_provider==="supabase")).toBe(true);
  });
  it("requires exactly 31 registered records, not a storage bucket listing",()=>{
    expect(()=>selectRegisteredDocuments(inventory().slice(1))).toThrow("REGISTERED_KYC_INVENTORY_MUST_EQUAL_31");
  });
  it("does not silently discard rejected or pending documents",()=>{
    const rows=inventory();
    rows[0]={...rows[0],validation_status:"PENDING"};
    rows[1]={...rows[1],validation_status:"REJECTED"};
    const selected=selectRegisteredDocuments(rows);
    expect(selected).toHaveLength(31);
    expect(selected.some(row=>row.validation_status==="PENDING")).toBe(true);
    expect(selected.some(row=>row.validation_status==="REJECTED")).toBe(true);
  });
  it("fails on owner path mismatches and unsupported provider states",()=>{
    const rows=inventory();
    rows[0]={...rows[0],storage_path:"other-user/payslip-1760000000001.pdf"};
    expect(()=>selectRegisteredDocuments(rows)).toThrow("REGISTERED_KYC_INVENTORY_INVALID");
    const rows2=inventory();
    rows2[0]={...rows2[0],storage_provider:"unknown"};
    expect(()=>selectRegisteredDocuments(rows2)).toThrow("REGISTERED_KYC_PROVIDER_INVALID");
  });
  it("detects changes to business metadata during storage migration",()=>{
    const before={...BASE};
    const after={...BASE,storage_provider:"cloudflare_r2",storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:"etag",storage_etag:"etag",updated_at:"2026-12-31T00:00:00Z"};
    expect(()=>assertBusinessMetadataUnchanged(before,after)).not.toThrow();
    expect(()=>assertBusinessMetadataUnchanged(before,{...after,validation_status:"VALID"})).toThrow("KYC_METADATA_CHANGED_VALIDATION_STATUS");
  });
  it("requires clean scan evidence to match the exact R2 pointer",()=>{
    const row={...BASE,storage_provider:"cloudflare_r2",storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:"etag",storage_etag:"etag"};
    const evidence={allowed:true,verdict:"clean",sha256:"a".repeat(64),byte_length:12,scanned_at:new Date().toISOString(),engine_version:"ClamAV synthetic test"};
    expect(()=>assertCleanScanEvidence(evidence,row,"a".repeat(64),12)).not.toThrow();
    expect(()=>assertCleanScanEvidence({...evidence,verdict:"infected"},row,"a".repeat(64),12)).toThrow("R2_CLEAN_SCAN_EVIDENCE_INVALID");
    expect(()=>assertCleanScanEvidence({...evidence,sha256:"b".repeat(64)},row,"a".repeat(64),12)).toThrow("R2_CLEAN_SCAN_EVIDENCE_INVALID");
    expect(()=>assertCleanScanEvidence({...evidence,scanned_at:"2020-01-01T00:00:00Z"},row,"a".repeat(64),12)).toThrow("R2_CLEAN_SCAN_EVIDENCE_STALE");
  });
  it("requires R2 read-back to match exact id, version, checksum and byte length",()=>{
    const row={...BASE,storage_provider:"cloudflare_r2",storage_version:"etag"};
    const good={document_id:row.id,version:"etag",sha256:"a".repeat(64),byte_length:12,verified:true};
    expect(()=>verifyR2Receipt(good,row,"a".repeat(64),12)).not.toThrow();
    expect(()=>verifyR2Receipt({...good,sha256:"b".repeat(64)},row,"a".repeat(64),12)).toThrow("R2_READBACK_VERIFICATION_FAILED");
  });
});
