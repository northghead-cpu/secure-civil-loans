import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

test("financial analysis uses the existing service-only source metadata RPC", async () => {
  const source = await fs.readFile(
    new URL("../supabase/functions/analyse-financial-documents/index.ts", import.meta.url),
    "utf8",
  );
  assert.equal(
    (source.match(/marketplace_security_source_object/g) ?? []).length,
    2,
    "both metadata capture and post-download version checks must use the same protected RPC",
  );
  assert.equal(
    /marketplace_storage_worker_source_object/.test(source),
    false,
    "must not call a non-existent/legacy RPC",
  );
  assert.match(
    source,
    /marketplace_kyc_document_scan_evidence/,
    "scan evidence must still be checked after source metadata resolution",
  );
});
