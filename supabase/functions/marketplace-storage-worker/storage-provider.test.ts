import { afterEach, describe, expect, it, vi } from "vitest";
import { makeHandler } from "./handler.mjs";
const TOKEN = "marketplace-worker-test-token-".padEnd(48, "x");
const ID = "f3090000-0000-4000-8000-000000000001";
const OWNER = "f3090000-0000-4000-8000-000000000002";
const VERSION = "r2-version-2026-12";
const SIZE = 12;
const objectFor = (overrides = {}) => ({
  id: ID, bucket_id: "riverbanc-marketplace-documents-primary",
  name: OWNER + "/payslip-1760000000001.pdf", version: VERSION,
  metadata: { size: SIZE, owner_id: OWNER, sha256: "a".repeat(64), storage_provider: "cloudflare_r2" },
  ...overrides
});
const request = body => new Request("https://scanner.test/", {
  method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" },
  body: JSON.stringify(body)
});
function build(overrides = {}) {
  const object = vi.fn(async () => objectFor());
  const read = vi.fn(async () => new Uint8Array(SIZE));
  const record = vi.fn(async () => null);
  const page = vi.fn(async () => []);
  return { fetch: makeHandler({ token: TOKEN, object, read, record, page, ...overrides }), object, read, record, page };
}
afterEach(() => vi.restoreAllMocks());
describe("marketplace scanner provider resolver", () => {
  it("reads registered R2 objects through the provider adapter", async () => {
    const h = build();
    const response = await h.fetch(request({ action: "read", id: ID, version: VERSION }));
    expect(response.status).toBe(200);
    expect(h.object).toHaveBeenCalledTimes(1);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.read.mock.calls[0][0].bucket_id).toBe("riverbanc-marketplace-documents-primary");
  });
  it("rejects stale R2 versions before reading bytes", async () => {
    const h = build({ object: vi.fn(async () => objectFor({ version: "stale-version" })) });
    const response = await h.fetch(request({ action: "read", id: ID, version: VERSION }));
    expect(response.status).toBe(409);
    expect(h.read).not.toHaveBeenCalled();
  });
  it("rechecks source version after download", async () => {
    const object = vi.fn().mockResolvedValueOnce(objectFor()).mockResolvedValueOnce(objectFor({ version: "replacement-version" }));
    const h = build({ object });
    const response = await h.fetch(request({ action: "read", id: ID, version: VERSION }));
    expect(response.status).toBe(409);
    expect(h.read).toHaveBeenCalledTimes(1);
  });
  it("retains the existing Supabase Storage read path", async () => {
    const h = build({ object: vi.fn(async () => objectFor({
      bucket_id: "kyc-documents", name: OWNER + "/nrc-1760000000001.pdf", metadata: { size: SIZE }
    })) });
    const response = await h.fetch(request({ action: "read", id: ID, version: VERSION }));
    expect(response.status).toBe(200);
  });
  it("rejects oversized source bodies", async () => {
    const h = build({ read: vi.fn(async () => new Uint8Array(10 * 1024 * 1024 + 1)) });
    const response = await h.fetch(request({ action: "read", id: ID, version: VERSION }));
    expect(response.status).toBe(409);
  });
  it("does not certify a source when the authoritative recorder rejects its version", async () => {
    const h = build({ record: vi.fn(async () => { throw Error("SOURCE_CHANGED"); }) });
    const response = await h.fetch(request({
      action: "scan", id: ID, version: VERSION, sha256: "a".repeat(64),
      verdict: "clean", engine: "clamav-test-1", definitions_at: new Date().toISOString()
    }));
    expect(response.status).toBe(503);
  });
});
