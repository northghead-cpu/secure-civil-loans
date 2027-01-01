import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayHandler, enqueueKycProcessingRequest } from "./gateway.mjs";

const OWNER = "f3090000-0000-4000-8000-000000000001";
const DOC = "f3090000-0000-4000-8000-000000000002";
const TOKEN = "marketplace-service-token-for-test-only-".padEnd(56, "x");
const PNG_PATH = OWNER + "/nrc-front-1760000000001.png";
const PNG = Uint8Array.from([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,
  0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137
]);

function env(overrides = {}) {
  return {
    SUPABASE_URL: "https://zdpeaxkormwjrgllwalq.supabase.co",
    SUPABASE_ANON_KEY: "public-test-key",
    MARKETPLACE_KYC_SERVICE_TOKEN: TOKEN,
    R2_ACCOUNT_ID: "4935df3da5f38d2176bf5c6e8bb0a42a",
    R2_BUCKET: "riverbanc-marketplace-documents-primary",
    ...overrides,
  };
}

function fakeStore() {
  const objects = new Map();
  let seq = 0;
  return {
    objects,
    async put(key, bytes, metadata, contentType) {
      if (objects.has(key)) {
        const error = new Error("PRECONDITION_FAILED");
        error.status = 412;
        throw error;
      }
      const entry = {
        bytes: new Uint8Array(bytes),
        size: bytes.byteLength,
        etag: "etag-" + (++seq),
        metadata: { ...metadata },
        contentType,
      };
      objects.set(key, entry);
      return { etag: entry.etag };
    },
    async get(key) {
      const entry = objects.get(key);
      return entry ? { ...entry, bytes: new Uint8Array(entry.bytes) } : null;
    },
    async head(key) {
      const entry = objects.get(key);
      return entry ? { etag: entry.etag, size: entry.bytes.byteLength, metadata: { ...entry.metadata }, contentType: entry.contentType } : null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function request(path, body, token = TOKEN, extra = {}) {
  return new Request("https://gateway.test" + path, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

function setup({ envOverrides = {}, store = fakeStore(), fetcher, enqueueProcessing } = {}) {
  const calls = [];
  const registryByPath = new Map();
  const fetchMock = fetcher ?? vi.fn(async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: url.toString(), body, headers: new Headers(init.headers) });
    if (url.pathname === "/functions/v1/marketplace-kyc-r2-registry") {
      if (body.action === "authorize-upload") {
        registryByPath.set(body.storage_path, { sha256: body.sha256, byte_length: body.byte_length });
        return response({ authorized: true });
      }
      if (body.action === "register-upload") return response({ registered: true });
      if (body.action === "authorize-read" || body.action === "authorize-scan-read" || body.action === "authorize-verify") {
        const metadata = registryByPath.get(body.storage_path);
        return response(metadata
          ? { authorized: true, ...metadata }
          : { authorized: false });
      }
      if (body.action === "authorize-orphan-delete") return response({ authorized: true, is_linked: false });
      if (body.action === "cancel-upload") return response({ cancelled: true });
      return response({ authorized: false });
    }
    if (url.pathname === "/auth/v1/user") return response({ id: OWNER });
    if (url.pathname === "/rest/v1/rpc/consume_my_mobile_document_upload") return response({ allowed: true });
    if (url.pathname === "/rest/v1/rpc/register_mobile_document") return response([{ id: DOC }]);
    if (url.pathname === "/rest/v1/rpc/list_my_mobile_documents") return response([]);
    return response({ error: "NOT_FOUND" }, 404);
  });
  return {
    store,
    calls,
    fetchMock,
    handler: createGatewayHandler({ env: env(envOverrides), store, fetcher: fetchMock, enqueueProcessing }),
  };
}

const baseUpload = {
  owner_id: OWNER,
  document_type: "NRC",
  document_side: "FRONT",
  content_type: "image/png",
  storage_path: PNG_PATH,
  bytes_base64: Buffer.from(PNG).toString("base64"),
};

describe("EC2 Marketplace storage gateway", () => {
  it("atomically creates one protected request marker and rejects duplicates", async () => {
    const directory = await mkdtemp(join(tmpdir(), "riverbanc-kyc-dispatch-"));
    try {
      const accepted = await enqueueKycProcessingRequest(OWNER, directory);
      expect(accepted.accepted).toBe(true);
      expect(accepted.request_id).toMatch(/^[0-9a-f-]{36}$/i);
      const markerPath = join(directory, "request.json");
      const marker = JSON.parse(await readFile(markerPath, "utf8"));
      expect(marker).toEqual({
        request_id: accepted.request_id,
        user_id: OWNER,
        requested_at: expect.any(String),
      });
      expect((await stat(markerPath)).mode & 0o777).toBe(0o640);
      await expect(enqueueKycProcessingRequest(OWNER, directory))
        .rejects.toThrow("PROCESSING_ALREADY_QUEUED");
      expect(await readdir(directory)).toEqual(["request.json"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when its privileged service token is missing", async () => {
    const { handler, store, calls } = setup({ envOverrides: { MARKETPLACE_KYC_SERVICE_TOKEN: "" } });
    const res = await handler(request("/marketplace/read", {}));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "MARKETPLACE_GATEWAY_NOT_CONFIGURED" });
    expect(store.objects.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("pins Supabase access to the production Marketplace project", async () => {
    const { handler, store, calls } = setup({
      envOverrides: { SUPABASE_URL: "https://attacker-project.supabase.co" },
    });
    const res = await handler(request("/marketplace/read", {}));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "MARKETPLACE_GATEWAY_NOT_CONFIGURED" });
    expect(store.objects.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("rejects invalid tokens and browser-originated privileged calls before registry or R2 access", async () => {
    const { handler, store, calls } = setup();
    const invalid = await handler(request("/marketplace/read", {}, "invalid"));
    expect(invalid.status).toBe(401);
    const browser = await handler(request("/marketplace/read", {}, TOKEN, { origin: "https://riverbanc.co.zm" }));
    expect(browser.status).toBe(403);
    expect(store.objects.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("rejects cross-owner object keys before the registry is called", async () => {
    const { handler, store, calls } = setup();
    const res = await handler(request("/marketplace/upload", {
      ...baseUpload,
      storage_path: "f3090000-0000-4000-8000-000000000099/nrc-front-1760000000001.png",
    }));
    expect(res.status).toBe(400);
    expect(store.objects.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("reserves before writing, verifies exact bytes and registers the R2 etag", async () => {
    const { handler, store, calls } = setup();
    const res = await handler(request("/marketplace/upload", baseUpload));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.storage_provider).toBe("cloudflare_r2");
    expect(body.storage_bucket).toBe("riverbanc-marketplace-documents-primary");
    expect(body.storage_version).toBe(body.storage_etag);
    expect(body.size).toBe(PNG.byteLength);
    expect(body.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.map(call => call.body.action)).toEqual(["authorize-upload", "register-upload"]);
    expect(store.objects.size).toBe(1);
  });

  it("does not write when the registry denies the reservation", async () => {
    const fetcher = vi.fn(async () => response({ authorized: false }));
    const { handler, store } = setup({ fetcher });
    const res = await handler(request("/marketplace/upload", baseUpload));
    expect(res.status).toBe(403);
    expect(store.objects.size).toBe(0);
  });

  it("returns bytes only after owner, version and SHA-256 are verified", async () => {
    const store = fakeStore();
    const { handler, calls } = setup({ store });
    const put = await handler(request("/marketplace/upload", baseUpload));
    const pointer = await put.json();
    const read = await handler(request("/marketplace/read", {
      document_id: DOC,
      owner_id: OWNER,
      storage_path: PNG_PATH,
      version: pointer.storage_version,
    }));
    expect(read.status).toBe(200);
    expect(read.headers.get("x-document-version")).toBe(pointer.storage_version);
    expect(read.headers.get("x-document-sha256")).toBe(pointer.sha256);
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(PNG);
    expect(calls.at(-1).body.action).toBe("authorize-read");
  });

  it("denies stale object versions after a valid registry authorization", async () => {
    const store = fakeStore();
    const fetcher = vi.fn(async () => response({
      authorized: true,
      sha256: createHash("sha256").update(PNG).digest("hex"),
      byte_length: PNG.byteLength,
    }));
    const { handler } = setup({ store, fetcher });
    await store.put(PNG_PATH, PNG, { owner_id: OWNER, storage_path: PNG_PATH, sha256: createHash("sha256").update(PNG).digest("hex"), document_id: DOC }, "image/png");
    const res = await handler(request("/marketplace/verify", {
      document_id: DOC, owner_id: OWNER, storage_path: PNG_PATH, version: "stale-etag",
    }));
    expect(res.status).toBe(409);
  });

  it("deletes only objects explicitly authorized as unlinked orphans", async () => {
    const store = fakeStore();
    const { handler, calls } = setup({ store });
    await store.put(PNG_PATH, PNG, { owner_id: OWNER, storage_path: PNG_PATH, sha256: "a".repeat(64), document_id: "" }, "image/png");
    const res = await handler(request("/marketplace/delete", { owner_id: OWNER, storage_path: PNG_PATH }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, storage_path: PNG_PATH });
    expect(store.objects.size).toBe(0);
    expect(calls.map(call => call.body.action)).toEqual(["authorize-orphan-delete", "cancel-upload"]);
  });

  it("keeps the one-shot marker group-readable when the service umask is 0077", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kyc-dispatch-mode-"));
    const previousUmask = process.umask(0o077);
    try {
      const result = await enqueueKycProcessingRequest(OWNER, directory);
      expect(result.accepted).toBe(true);
      const marker = await stat(join(directory, "request.json"));
      expect(marker.mode & 0o777).toBe(0o640);
    } finally {
      process.umask(previousUmask);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("queues a one-shot KYC run only for a valid borrower id", async () => {
    const enqueueProcessing = vi.fn(async () => ({
      accepted: true,
      request_id: "f3090000-0000-4000-8000-000000000099",
    }));
    const { handler } = setup({ enqueueProcessing });
    const res = await handler(request("/marketplace/process-kyc", { user_id: OWNER }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      accepted: true,
      request_id: "f3090000-0000-4000-8000-000000000099",
    });
    expect(enqueueProcessing).toHaveBeenCalledOnce();
    expect(enqueueProcessing).toHaveBeenCalledWith(OWNER);
  });

  it("rejects malformed borrower ids, browser origins and unauthenticated process dispatches", async () => {
    const enqueueProcessing = vi.fn();
    const { handler } = setup({ enqueueProcessing });
    const malformed = await handler(request("/marketplace/process-kyc", { user_id: "not-a-uuid" }));
    const browser = await handler(request("/marketplace/process-kyc", { user_id: OWNER }, TOKEN, {
      origin: "https://riverbanc.co.zm",
    }));
    const unauthenticated = await handler(request("/marketplace/process-kyc", { user_id: OWNER }, "wrong-token"));
    expect(malformed.status).toBe(400);
    expect(browser.status).toBe(403);
    expect(unauthenticated.status).toBe(401);
    expect(enqueueProcessing).not.toHaveBeenCalled();
  });

  it("returns conflict while a previous one-shot request marker is present", async () => {
    const enqueueProcessing = vi.fn(async () => { throw new Error("PROCESSING_ALREADY_QUEUED"); });
    const { handler } = setup({ enqueueProcessing });
    const res = await handler(request("/marketplace/process-kyc", { user_id: OWNER }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "PROCESSING_ALREADY_QUEUED" });
  });

  it("preserves mobile health and requires borrower authentication for document listing", async () => {
    const { handler } = setup();
    const health = await handler(new Request("https://gateway.test/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      service: "riverbanc-marketplace-storage-gateway",
      status: "ok",
    });
    const unauthenticated = await handler(new Request("https://gateway.test/documents"));
    expect(unauthenticated.status).toBe(401);
    const authenticated = await handler(new Request("https://gateway.test/documents", {
      headers: { authorization: "Bearer user-session-token" },
    }));
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toEqual({ documents: [] });
  });
});
