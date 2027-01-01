import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { makeHandler } from "./handler.mjs";

const token = "worker-token-".repeat(4);
const hash = createHash("sha256").update(token).digest("hex");
function request(body, supplied = token) {
  return new Request("https://worker.test", {
    method: "POST",
    headers: { Authorization: `Bearer ${supplied}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
const base = { object: async () => null, read: async () => new Uint8Array(), record: async () => {} };

test("accepts the stored service token by its SHA-256 digest", async () => {
  let called = false;
  const handler = makeHandler({ ...base, tokenHash: hash, page: async () => { called = true; return []; } });
  const response = await handler(request({ action: "page", after: null, before: "2027-01-01T00:00:00.000Z" }));
  assert.equal(response.status, 200);
  assert.equal(called, true);
});

test("rejects a different token even when the configured digest is valid", async () => {
  const handler = makeHandler({ ...base, tokenHash: hash, page: async () => [] });
  const response = await handler(request({ action: "page", after: null, before: "2027-01-01T00:00:00.000Z" }, "wrong-worker-token-".repeat(3)));
  assert.equal(response.status, 401);
});

test("fails closed when neither a legacy token nor valid digest is configured", async () => {
  const handler = makeHandler({ ...base, tokenHash: "not-a-hash" });
  const response = await handler(request({ action: "page", after: null, before: "2027-01-01T00:00:00Z" }));
  assert.equal(response.status, 503);
});

test("routes the KYC-only source page", async () => {
  let received = false;
  const handler = makeHandler({
    ...base,
    tokenHash: hash,
    kycPage: async (after, before, userId) => {
      received = after === null && before === "2027-01-01T00:00:00.000Z"
        && userId === "22222222-2222-4222-8222-222222222222";
      return [];
    },
  });
  const response = await handler(request({
    action: "kyc-page",
    after: null,
    before: "2027-01-01T00:00:00.000Z",
    user_id: "22222222-2222-4222-8222-222222222222",
  }));
  assert.equal(response.status, 200);
  assert.equal(received, true);
});

test("rejects a KYC source page without a borrower UUID", async () => {
  let called = false;
  const handler = makeHandler({
    ...base,
    tokenHash: hash,
    kycPage: async () => { called = true; return []; },
  });
  const response = await handler(request({
    action: "kyc-page",
    after: null,
    before: "2027-01-01T00:00:00.000Z",
  }));
  assert.equal(response.status, 400);
  assert.equal(called, false);
});

test("accepts structured extraction metadata without persisting OCR text", async () => {
  let recorded;
  const item = {
    id: "11111111-1111-4111-8111-111111111111",
    version: "object-v1",
    document_id: "22222222-2222-4222-8222-222222222222",
    storage_object_id: "11111111-1111-4111-8111-111111111111",
    object_version: "object-v1",
    sha256: "a".repeat(64),
    fields: { employee_number: "008712", net_pay: 17000 },
    confidence: 92,
    status: "extracted",
    issues: [],
    engine: "Tesseract 5.5.0",
  };
  const handler = makeHandler({
    ...base,
    tokenHash: hash,
    recordExtraction: async (body) => { recorded = body; },
  });
  const response = await handler(request({ action: "extract", ...item }));
  assert.equal(response.status, 200);
  assert.deepEqual(recorded, { action: "extract", ...item });
});

test("rejects raw OCR text and never sends it to the database callback", async () => {
  let called = false;
  const handler = makeHandler({
    ...base,
    tokenHash: hash,
    recordExtraction: async () => { called = true; },
  });
  const response = await handler(request({
    action: "extract",
    id: "11111111-1111-4111-8111-111111111111",
    version: "object-v1",
    document_id: "22222222-2222-4222-8222-222222222222",
    storage_object_id: "11111111-1111-4111-8111-111111111111",
    object_version: "object-v1",
    sha256: "a".repeat(64),
    fields: { raw_text: "complete private document text" },
    confidence: 95,
    status: "extracted",
    issues: [],
    engine: "Tesseract 5.5.0",
  }));
  assert.equal(response.status, 400);
  assert.equal(called, false);
});
