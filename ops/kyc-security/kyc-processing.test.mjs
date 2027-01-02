import test from "node:test";
import assert from "node:assert/strict";
import { digest } from "./envelope.mjs";
import { runKycProcessing } from "./worker.mjs";

const NOW = new Date("2027-01-01T10:00:00.000Z");
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const DOC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OBJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function fixture(verdict = "clean", expectedEmployee = "008712") {
  const bytes = Buffer.from("synthetic payslip data only, not a real customer document");
  const savedBytes = Buffer.from(bytes);
  const item = {
    id: OBJECT,
    bucket_id: "kyc-documents",
    name: OWNER + "/payslip-1735689600000.pdf",
    version: "storage-version-1",
    metadata: {
      size: bytes.length,
      document_id: DOC,
      owner_id: OWNER,
      document_type: "PAYSLIP",
      storage_provider: "supabase",
      expected_full_name: "CHANDA CHILUBA",
      expected_employee_number: expectedEmployee,
      expected_nrc_number: "123456/78/1",
      pay_period: "2026-12-01",
    },
  };
  const calls = [];
  const source = {
    async kycPage(after, before, userId) {
      calls.push(["page", after, before, userId]);
      return after === null ? [item] : [];
    },
    async read(current) {
      assert.equal(current.id, OBJECT);
      calls.push(["read"]);
      return Buffer.from(bytes);
    },
    async recordScan(current, sha, scanVerdict, engine) {
      assert.equal(current.id, OBJECT);
      assert.equal(sha, digest(savedBytes));
      calls.push(["scan", scanVerdict, engine.engine_version]);
    },
    async recordExtraction(current, sha, result) {
      assert.equal(current.id, OBJECT);
      assert.equal(sha, digest(savedBytes));
      calls.push(["extract", result.status, result.issues]);
    },
    // The KYC worker must not use the generic all-storage backup stream.
    async page() {
      throw Error("generic page must not be called");
    },
  };
  const scanner = {
    async preflight() {
      return { engine_version: "ClamAV synthetic-test", definitions_at: NOW.toISOString() };
    },
    async scan(input) {
      assert.equal(input.toString(), savedBytes.toString());
      return verdict;
    },
  };
  return { source, scanner, item, calls, savedBytes, bytes };
}

test("processes a clean registered KYC document and stores structured fields only", async () => {
  const f = fixture();
  let extracted = 0;
  const result = await runKycProcessing({
    ...f,
    userId: USER,
    now: () => NOW,
    extract: async (bytes, item) => {
      extracted++;
      assert.equal(bytes.toString(), f.savedBytes.toString());
      assert.equal(item.metadata.document_type, "PAYSLIP");
      return {
        fields: { full_name: "CHANDA CHILUBA", employee_number: "008712", net_pay: 17000 },
        confidence: 93,
        status: "extracted",
        issues: [],
        engine: "Tesseract 5.5.0",
      };
    },
  });
  assert.equal(result.selected, 1);
  assert.equal(result.processed, 1);
  assert.equal(result.clean, 1);
  assert.equal(result.extracted, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.processing_complete, true);
  assert.equal(extracted, 1);
  assert.ok(f.calls.some((call) => call[0] === "scan" && call[1] === "clean"));
  assert.ok(f.calls.some((call) => call[0] === "extract" && call[1] === "extracted"));
});

test("blocks OCR for an infected file and records an infected outcome", async () => {
  const f = fixture("infected");
  let extracted = false;
  const result = await runKycProcessing({
    ...f,
    userId: USER,
    now: () => NOW,
    extract: async () => { extracted = true; throw Error("OCR must not run"); },
  });
  assert.equal(extracted, false);
  assert.equal(result.infected, 1);
  assert.equal(result.processed, 1);
  assert.equal(result.processing_complete, false);
  assert.ok(f.calls.some((call) => call[0] === "extract" && call[1] === "infected"));
});

test("cross-checks payslip employee numbers against the registered profile", async () => {
  const f = fixture("clean", "008712");
  let saved;
  f.source.recordExtraction = async (_item, _sha, result) => { saved = result; };
  const result = await runKycProcessing({
    ...f,
    userId: USER,
    now: () => NOW,
    extract: async () => ({
      fields: { employee_number: "998877", pay_period: "2026-12-01", net_pay: 17000 },
      confidence: 93,
      status: "extracted",
      issues: [],
      engine: "Tesseract 5.5.0",
    }),
  });
  assert.equal(result.review_required, 1);
  assert.equal(saved.status, "review_required");
  assert.ok(saved.issues.includes("EMPLOYEE_NUMBER_MISMATCH"));
  assert.equal(result.processing_complete, true);
});

test("rejects any source outside the registered KYC bucket or owner path", async () => {
  const f = fixture();
  f.item.bucket_id = "payslips";
  await assert.rejects(
    runKycProcessing({ ...f, userId: USER, now: () => NOW, extract: async () => ({}) }),
    /KYC_SOURCE_SNAPSHOT_CHANGED/,
  );
  assert.equal(f.calls.some((call) => call[0] === "read"), false);
});


test("treats an empty KYC page as a successful no-op so queued payslip forensics can be dispatched", async () => {
  const f = fixture();
  f.source.kycPage = async (_after, _before, userId) => {
    assert.equal(userId, USER);
    return [];
  };
  const result = await runKycProcessing({
    ...f,
    userId: USER,
    now: () => NOW,
    extract: async () => { throw Error("No document should be extracted"); },
  });
  assert.equal(result.selected, 0);
  assert.equal(result.processed, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.processing_complete, true);
});
