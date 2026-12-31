import { afterEach, describe, expect, it, vi } from "vitest";
import Worker from "./index.js";

const OWNER = "f3090000-0000-4000-8000-000000000001";
const DOC = "f3090000-0000-4000-8000-000000000002";
const TOKEN = "marketplace-service-token-for-test-only-".padEnd(56, "x");
const PATH = OWNER + "/nrc-front-1760000000001.png";
const PNG = Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137]);

function fakeEnv() {
  const objects = new Map();
  return {
    SUPABASE_URL: "https://zdpeaxkormwjrgllwalq.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "public-test-key",
    MARKETPLACE_KYC_SERVICE_TOKEN: TOKEN,
    MOBILE_DOCUMENTS: {
      async put(key, bytes, options) {
        if (objects.has(key)) return null;
        const etag = "etag-" + (objects.size + 1);
        objects.set(key, { bytes: new Uint8Array(bytes), etag, customMetadata: options.customMetadata, httpMetadata: options.httpMetadata });
        return { etag };
      },
      async get(key) {
        const value = objects.get(key);
        return value ? { etag: value.etag, size: value.bytes.byteLength, customMetadata: value.customMetadata,
          httpMetadata: value.httpMetadata, async arrayBuffer() { return value.bytes.slice().buffer; } } : null;
      },
      async head(key) {
        const value = objects.get(key);
        return value ? { etag: value.etag, size: value.bytes.byteLength } : null;
      },
      async delete(key) { objects.delete(key); return true; }
    },
    objects
  };
}
function post(path, body, token = TOKEN, extraHeaders = {}) {
  return new Request("https://gateway.test" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body)
  });
}
const asBase64 = bytes => btoa(String.fromCharCode(...bytes));
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

describe("marketplace routes on the existing mobile gateway", () => {
  it("rejects invalid service credentials before registry or R2 access", async () => {
    const env = fakeEnv(), fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    const response = await Worker.fetch(post("/marketplace/read", {}, "invalid"), env);
    expect(response.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(env.objects.size).toBe(0);
  });
  it("rejects browser-originated privileged calls", async () => {
    const env = fakeEnv();
    const response = await Worker.fetch(post("/marketplace/read", {}, TOKEN, { origin: "https://evil.example" }), env);
    expect(response.status).toBe(403);
  });
  it("rejects a cross-owner key before calling the registry", async () => {
    const env = fakeEnv(), fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    const response = await Worker.fetch(post("/marketplace/upload", {
      owner_id: OWNER, document_type: "NRC", document_side: "FRONT", content_type: "image/png",
      storage_path: "f3090000-0000-4000-8000-000000000099/nrc-front-1760000000001.png",
      bytes_base64: asBase64(PNG)
    }), env);
    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(env.objects.size).toBe(0);
  });
  it("rejects a filename extension that does not match the declared content type", async () => {
    const env = fakeEnv();
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    const response = await Worker.fetch(post("/marketplace/upload", {
      owner_id: OWNER, document_type: "NRC", document_side: "FRONT",
      content_type: "image/png",
      storage_path: OWNER + "/nrc-front-1760000000001.pdf",
      bytes_base64: asBase64(PNG)
    }), env);
    expect(response.status).toBe(415);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(env.objects.size).toBe(0);
  });

  it("rejects unsupported content types and invalid image signatures", async () => {
    const env = fakeEnv();
    const wrongType = await Worker.fetch(post("/marketplace/upload", {
      owner_id: OWNER, document_type: "NRC", document_side: "FRONT", content_type: "text/plain",
      storage_path: PATH, bytes_base64: asBase64(PNG)
    }), env);
    expect(wrongType.status).toBe(400);
    const invalidImage = await Worker.fetch(post("/marketplace/upload", {
      owner_id: OWNER, document_type: "NRC", document_side: "FRONT", content_type: "image/png",
      storage_path: PATH, bytes_base64: asBase64(new Uint8Array(40))
    }), env);
    expect(invalidImage.status).toBe(422);
    expect(env.objects.size).toBe(0);
  });
  it("writes only after reservation and verifies the stored bytes", async () => {
    const env = fakeEnv(), actions = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)); actions.push(body.action);
      return new Response(JSON.stringify(body.action === "authorize-upload" ? { authorized: true } : { registered: true }), { status: 200 });
    });
    const response = await Worker.fetch(post("/marketplace/upload", {
      owner_id: OWNER, document_type: "NRC", document_side: "FRONT", content_type: "image/png",
      storage_path: PATH, bytes_base64: asBase64(PNG)
    }), env);
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.storage_provider).toBe("cloudflare_r2");
    expect(result.storage_bucket).toBe("riverbanc-marketplace-documents-primary");
    expect(result.storage_version).toBe(result.storage_etag);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(actions).toEqual(["authorize-upload", "register-upload"]);
    expect(env.objects.size).toBe(1);
  });
  it("denies reads when registry ownership authorization fails", async () => {
    const env = fakeEnv();
    env.objects.set(PATH, { bytes: PNG, etag: "actual-etag", customMetadata: { owner_id: OWNER, storage_path: PATH, sha256: "a".repeat(64) } });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ authorized: false })));
    const response = await Worker.fetch(post("/marketplace/read", {
      document_id: DOC, owner_id: OWNER, storage_path: PATH, version: "actual-etag"
    }), env);
    expect(response.status).toBe(404);
  });
  it("denies stale object versions even after registry authorization", async () => {
    const env = fakeEnv();
    env.objects.set(PATH, { bytes: PNG, etag: "actual-etag", customMetadata: { owner_id: OWNER, storage_path: PATH, sha256: "a".repeat(64) } });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ authorized: true })));
    const response = await Worker.fetch(post("/marketplace/verify", {
      document_id: DOC, owner_id: OWNER, storage_path: PATH, version: "stale-etag"
    }), env);
    expect(response.status).toBe(409);
  });
  it("preserves the mobile health route and keeps mobile document endpoints authenticated", async () => {
    const env = fakeEnv();
    const health = await Worker.fetch(new Request("https://gateway.test/health"), env);
    expect(health.status).toBe(200);
    const documents = await Worker.fetch(new Request("https://gateway.test/documents"), env);
    expect(documents.status).toBe(401);
  });
});
