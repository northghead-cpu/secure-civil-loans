import { afterEach, describe, expect, it, vi } from "vitest";
import { createMarketplaceStorageServer } from "./server.mjs";

const REQUIRED_ENV = {
  SUPABASE_URL: "https://zdpeaxkormwjrgllwalq.supabase.co",
  SUPABASE_ANON_KEY: "public-test-key",
  MARKETPLACE_KYC_SERVICE_TOKEN: "marketplace-service-token-for-test-only-".padEnd(56, "x"),
  R2_ACCOUNT_ID: "4935df3da5f38d2176bf5c6e8bb0a42a",
  R2_BUCKET: "riverbanc-marketplace-documents-primary",
  R2_ACCESS_KEY_ID: "test-access",
  R2_SECRET_ACCESS_KEY: "test-secret",
};

const PNG = Uint8Array.from([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,
  0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137
]);
function fakeStore() {
  const objects = new Map();
  return {
    objects,
    async put(key, bytes, metadata) {
      const item = { bytes: new Uint8Array(bytes), size: bytes.byteLength, etag: "etag-mobile", metadata };
      objects.set(key, item);
      return { etag: item.etag };
    },
    async get(key) {
      const item = objects.get(key);
      return item ? { ...item, bytes: new Uint8Array(item.bytes) } : null;
    },
    async head(key) {
      const item = objects.get(key);
      return item ? { etag: item.etag, size: item.size, metadata: item.metadata } : null;
    },
    async delete(key) { objects.delete(key); },
  };
}

const servers = new Set();
afterEach(async () => {
  await Promise.all([...servers].map(server => new Promise(resolve => server.close(resolve))));
  servers.clear();
});

describe("loopback HTTP server wrapper", () => {
  it("requires all credentials without printing their values", () => {
    expect(() => createMarketplaceStorageServer({ env: {}, logger: { error: vi.fn() } }))
      .toThrow("GATEWAY_ENV_REQUIRED:SUPABASE_URL,MARKETPLACE_KYC_SERVICE_TOKEN,R2_ACCOUNT_ID,R2_BUCKET,R2_ACCESS_KEY_ID,R2_SECRET_ACCESS_KEY,SUPABASE_PUBLISHABLE_KEY_OR_SUPABASE_ANON_KEY");
  });

  it("refuses any R2 bucket other than the approved EU primary bucket", () => {
    expect(() => createMarketplaceStorageServer({
      env: { ...REQUIRED_ENV, R2_BUCKET: "riverbanc-marketplace-kyc-backup" },
    })).toThrow("GATEWAY_R2_BUCKET_MISMATCH");
  });

  it("preserves HTTP health handling through a local listener", async () => {
    const server = createMarketplaceStorageServer({
      env: REQUIRED_ENV,
      fetcher: vi.fn(),
      logger: { error: vi.fn() },
    });
    servers.add(server);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const response = await fetch("http://127.0.0.1:" + address.port + "/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      service: "riverbanc-marketplace-storage-gateway",
      status: "ok",
    });
  });

  it("streams a signed-in borrower upload through HTTP and registers the object", async () => {
    const store = fakeStore();
    const fetcher = vi.fn(async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({
        id: "f3090000-0000-4000-8000-000000000001",
      }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname === "/rest/v1/rpc/consume_my_mobile_document_upload") return new Response(
        JSON.stringify({ allowed: true }), { status: 200, headers: { "content-type": "application/json" } }
      );
      if (url.pathname === "/rest/v1/rpc/register_mobile_document") return new Response(
        JSON.stringify([{ id: "f3090000-0000-4000-8000-000000000002" }]),
        { status: 200, headers: { "content-type": "application/json" } }
      );
      return new Response("not found", { status: 404 });
    });
    const server = createMarketplaceStorageServer({
      env: REQUIRED_ENV,
      fetcher,
      store,
      logger: { error: vi.fn() },
    });
    servers.add(server);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const response = await fetch("http://127.0.0.1:" + address.port + "/upload", {
      method: "POST",
      headers: {
        authorization: "Bearer borrower-session",
        "content-type": "image/png",
        "x-document-kind": "nrc-front",
      },
      body: PNG,
    });
    expect(response.status).toBe(202);
    expect((await response.json()).scan_status).toBe("pending");
    expect(store.objects.size).toBe(1);
    expect(fetcher.mock.calls.map(call => new URL(String(call[0])).pathname)).toContain(
      "/rest/v1/rpc/register_mobile_document",
    );
  });
});
