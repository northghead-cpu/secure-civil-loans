import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { open, link, unlink } from "node:fs/promises";

const ALLOWED_ORIGINS = new Set([
  "https://riverbanc.co.zm",
  "https://www.riverbanc.co.zm",
  "https://riverbanc-tech-git-main-riverbank1.vercel.app",
  "https://riverbanc-tech-riverbank1.vercel.app",
]);
const MAX_MOBILE_BYTES = 5 * 1024 * 1024;
const MAX_MARKETPLACE_BYTES = 7 * 1024 * 1024;
const MAX_READ_BYTES = 12 * 1024 * 1024;
const MOBILE_KINDS = new Set(["nrc-front", "nrc-back", "payslip", "introductory-letter"]);
const DOCUMENT_TYPES = new Set(["NRC", "GOV_ID", "PAYSLIP", "INTRODUCTORY_LETTER", "BANK_STATEMENT"]);
const CONTENT_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const DISPATCH_DIR = "/run/riverbanc-kyc-dispatch";
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function json(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json",
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function corsHeaders(request) {
  const origin = request.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) return null;
  return {
    ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-document-kind, x-pay-period",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

export async function enqueueKycProcessingRequest(userId, directory = DISPATCH_DIR) {
  if (!UUID.test(userId ?? "")) throw new Error("INVALID_PROCESSING_REQUEST");
  const requestId = randomUUID();
  const target = directory + "/request.json";
  const temporary = directory + "/." + requestId + ".tmp";
  const payload = JSON.stringify({
    request_id: requestId,
    user_id: userId,
    requested_at: new Date().toISOString(),
  });
  let handle;
  try {
    handle = await open(temporary, "wx", 0o640);
    await handle.writeFile(payload, { encoding: "utf8" });
    // The service runs with UMask=0077. Explicitly widen only this opaque
    // request marker so the dedicated KYC service supplementary group can read it.
    await handle.chmod(0o640);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporary, target);
    return { accepted: true, request_id: requestId };
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error("PROCESSING_ALREADY_QUEUED");
    throw new Error("PROCESSING_DISPATCH_UNAVAILABLE");
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b) && left.length === right.length;
}

function bearer(request) {
  const value = request.headers.get("authorization") ?? "";
  return /^Bearer [A-Za-z0-9._~-]+$/.test(value) ? value : null;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validContent(bytes, mime) {
  if (mime === "application/pdf") {
    return bytes.length >= 8 && Buffer.from(bytes.subarray(0, 5)).toString("ascii") === "%PDF-";
  }
  if (mime === "image/jpeg") {
    return bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216
      && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
  }
  if (mime === "image/png") {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    return bytes.length >= 33 && signature.every((value, index) => bytes[index] === value);
  }
  return false;
}

async function readBoundedBytes(request, limit) {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    throw new Error("SIZE_LIMIT");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error("EMPTY_BODY");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("SIZE_LIMIT");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readJson(request, limit) {
  const bytes = await readBoundedBytes(request, limit);
  if (!bytes.length) throw new Error("INVALID_REQUEST");
  let value;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("INVALID_REQUEST");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
  return value;
}

function validMarketplaceKey(owner, key) {
  if (typeof owner !== "string" || !UUID.test(owner) || typeof key !== "string"
    || !key.startsWith(owner + "/") || key.length > 512 || key.includes("..")
    || key.includes("\\") || key.split("/").length !== 2) return false;
  return /^(nrc|nrc-front|nrc-back|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}\.(pdf|png|jpe?g)$/i
    .test(key.split("/")[1]);
}

function contentTypeForExtension(key) {
  const extension = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "pdf") return "application/pdf";
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  return null;
}

function validPeriod(value) {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])-01$/.test(value);
}

function publicKey(env) {
  return env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || "";
}

function validateEnvironment(env) {
  if (env?.SUPABASE_URL !== "https://zdpeaxkormwjrgllwalq.supabase.co"
    || !publicKey(env)
    || !env.MARKETPLACE_KYC_SERVICE_TOKEN
    || env.MARKETPLACE_KYC_SERVICE_TOKEN.length < 43
    || env.MARKETPLACE_KYC_SERVICE_TOKEN.length > 128
    || env.R2_BUCKET !== "riverbanc-marketplace-documents-primary") {
    throw new Error("MARKETPLACE_GATEWAY_NOT_CONFIGURED");
  }
}

async function supabaseRpc(env, fetcher, name, token, body = {}) {
  const response = await fetcher(
    new URL("/rest/v1/rpc/" + name, env.SUPABASE_URL),
    {
      method: "POST",
      headers: {
        apikey: publicKey(env),
        authorization: token,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      cache: "no-store",
    },
  );
  if (!response.ok) throw new Error("SUPABASE_RPC_FAILED");
  return response.json();
}

async function userFor(env, fetcher, token) {
  const response = await fetcher(new URL("/auth/v1/user", env.SUPABASE_URL), {
    headers: { apikey: publicKey(env), authorization: token },
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) return null;
  const user = await response.json();
  return user && typeof user.id === "string" && UUID.test(user.id) ? user : null;
}

async function marketplaceRegistry(env, fetcher, body) {
  const response = await fetcher(
    new URL("/functions/v1/marketplace-kyc-r2-registry", env.SUPABASE_URL),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        apikey: publicKey(env),
        "x-marketplace-token": env.MARKETPLACE_KYC_SERVICE_TOKEN,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
      redirect: "error",
      cache: "no-store",
    },
  );
  if (!response.ok) throw new Error("REGISTRY_OPERATION_FAILED");
  return response.json();
}

function jsonRequest(request) {
  return (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() === "application/json";
}

async function mobileRoute(request, env, fetcher, store, url, headers) {
  if (request.method === "GET" && url.pathname === "/health") {
    return json({ service: "riverbanc-marketplace-storage-gateway", status: "ok" }, 200, headers);
  }

  const token = bearer(request);
  if (!token) return json({ error: "AUTH_REQUIRED" }, 401, headers);
  const user = await userFor(env, fetcher, token).catch(() => null);
  if (!user) return json({ error: "AUTH_REQUIRED" }, 401, headers);

  if (request.method === "GET" && url.pathname === "/documents") {
    try {
      const documents = await supabaseRpc(env, fetcher, "list_my_mobile_documents", token);
      return json({ documents }, 200, headers);
    } catch {
      return json({ error: "DOCUMENT_STATUS_UNAVAILABLE" }, 503, headers);
    }
  }

  if (request.method !== "POST" || url.pathname !== "/upload") {
    return json({ error: "NOT_FOUND" }, 404, headers);
  }

  const kind = request.headers.get("x-document-kind") ?? "";
  const mime = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const period = request.headers.get("x-pay-period");
  if (!MOBILE_KINDS.has(kind)) return json({ error: "INVALID_DOCUMENT_KIND" }, 400, headers);
  if (!CONTENT_TYPES.has(mime)) return json({ error: "UNSUPPORTED_DOCUMENT_TYPE" }, 415, headers);
  if (kind === "payslip" ? !validPeriod(period) : period !== null) {
    return json({ error: "INVALID_PAY_PERIOD" }, 400, headers);
  }
  const encoding = request.headers.get("content-encoding");
  if (encoding && encoding !== "identity") return json({ error: "UNSUPPORTED_CONTENT_ENCODING" }, 415, headers);

  let quota;
  try {
    quota = await supabaseRpc(env, fetcher, "consume_my_mobile_document_upload", token, {
      p_nonce: randomUUID(),
    });
  } catch {
    return json({ error: "UPLOAD_UNAVAILABLE" }, 503, headers);
  }
  if (!quota || quota.allowed !== true) return json({ error: "UPLOAD_RATE_LIMIT" }, 429, headers);

  let bytes;
  let created = false;
  let key = null;
  try {
    bytes = await readBoundedBytes(request, MAX_MOBILE_BYTES);
  } catch (error) {
    return json(
      { error: error.message === "SIZE_LIMIT" ? "DOCUMENT_SIZE_LIMIT" : "INVALID_DOCUMENT_BODY" },
      error.message === "SIZE_LIMIT" ? 413 : 400,
      headers,
    );
  }
  try {
    if (!validContent(bytes, mime)) return json({ error: "INVALID_DOCUMENT_CONTENT" }, 422, headers);
    const digest = sha256(bytes);
    key = "quarantine/" + user.id + "/" + randomUUID();
    const metadata = {
      owner_id: user.id,
      document_kind: kind,
      pay_period: period || "",
      sha256: digest,
      scan_status: "pending",
    };
    const stored = await store.put(key, bytes, metadata, mime, { ifNoneMatch: "*" });
    created = true;
    const readback = await store.get(key, MAX_MOBILE_BYTES);
    if (!readback || readback.etag !== stored.etag || readback.size !== bytes.byteLength
      || readback.bytes.byteLength !== bytes.byteLength || sha256(readback.bytes) !== digest) {
      throw new Error("R2_READBACK_MISMATCH");
    }
    const latest = await store.head(key);
    if (!latest || latest.etag !== stored.etag) throw new Error("R2_VERSION_CHANGED");
    const document = await supabaseRpc(env, fetcher, "register_mobile_document", token, {
      p_object_key: key,
      p_document_kind: kind,
      p_content_type: mime,
      p_byte_size: bytes.byteLength,
      p_etag: stored.etag,
      p_sha256: digest,
      p_pay_period: period || null,
    });
    return json({
      document: Array.isArray(document) ? document[0] ?? document : document,
      scan_status: "pending",
      message: "Document received. It remains quarantined until security scanning is complete.",
    }, 202, headers);
  } catch {
    if (created && key) await store.delete(key).catch(() => {});
    return json({ error: "DOCUMENT_UPLOAD_UNAVAILABLE" }, 503, headers);
  } finally {
    bytes?.fill(0);
  }
}

async function marketplaceUpload(body, env, fetcher, store, headers) {
  const {
    owner_id: owner,
    document_type: documentType,
    content_type: contentType,
    storage_path: storagePath,
    bytes_base64: encoded,
    pay_period: period,
    document_side: side,
    document_id: documentId,
    migration,
  } = body;
  if (!validMarketplaceKey(owner, storagePath)
    || !DOCUMENT_TYPES.has(documentType)
    || !CONTENT_TYPES.has(contentType)
    || typeof encoded !== "string"
    || encoded.length > Math.ceil(MAX_MOBILE_BYTES * 4 / 3) + 4
    || !BASE64.test(encoded)
    || (migration !== true && documentId != null)
    || (migration === true && (typeof documentId !== "string" || !UUID.test(documentId)))) {
    return json({ error: "INVALID_UPLOAD" }, 400, headers);
  }
  if (contentTypeForExtension(storagePath) !== contentType) {
    return json({ error: "DOCUMENT_EXTENSION_MIME_MISMATCH" }, 415, headers);
  }
  if (documentType === "PAYSLIP"
    ? period != null && !validPeriod(period)
    : period != null) {
    return json({ error: "INVALID_PAY_PERIOD" }, 400, headers);
  }
  if (documentType === "NRC"
    ? side != null && !["FRONT", "BACK"].includes(side)
    : side != null) {
    return json({ error: "INVALID_DOCUMENT_SIDE" }, 400, headers);
  }

  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.byteLength > MAX_MOBILE_BYTES || bytes.toString("base64") !== encoded) {
    bytes.fill(0);
    return json({ error: "DOCUMENT_SIZE_LIMIT" }, 413, headers);
  }
  const digest = sha256(bytes);
  let created = false;
  let reservation = false;
  try {
    if (!validContent(bytes, contentType)) return json({ error: "INVALID_DOCUMENT_CONTENT" }, 422, headers);
    const reservationResult = await marketplaceRegistry(env, fetcher, {
      action: "authorize-upload",
      owner_id: owner,
      document_type: documentType,
      document_side: side ?? null,
      storage_path: storagePath,
      pay_period: period ?? null,
      content_type: contentType,
      byte_length: bytes.byteLength,
      sha256: digest,
      document_id: migration === true ? documentId : null,
      migration: migration === true,
    });
    if (reservationResult?.authorized !== true) return json({ error: "UPLOAD_NOT_AUTHORIZED" }, 403, headers);
    reservation = true;

    const metadata = {
      owner_id: owner,
      document_type: documentType,
      document_side: side ?? "",
      pay_period: period ?? "",
      storage_path: storagePath,
      document_id: documentId ?? "",
      sha256: digest,
      scan_status: "pending",
    };

    let current = await store.head(storagePath);
    if (current) {
      if (current.metadata?.owner_id !== owner
        || current.metadata?.storage_path !== storagePath
        || current.metadata?.sha256 !== digest
        || (current.metadata?.document_id ?? "") !== (documentId ?? "")
        || current.size !== bytes.byteLength) {
        throw new Error("R2_KEY_ALREADY_EXISTS");
      }
    } else {
      try {
        const stored = await store.put(storagePath, bytes, metadata, contentType, { ifNoneMatch: "*" });
        created = true;
        current = await store.head(storagePath);
        if (!current || current.etag !== stored.etag) throw new Error("R2_VERSION_CHANGED");
      } catch (error) {
        if (error.status !== 412 && error.status !== 409) throw error;
        current = await store.head(storagePath);
        if (!current
          || current.metadata?.owner_id !== owner
          || current.metadata?.storage_path !== storagePath
          || current.metadata?.sha256 !== digest
          || (current.metadata?.document_id ?? "") !== (documentId ?? "")
          || current.size !== bytes.byteLength) throw new Error("R2_KEY_ALREADY_EXISTS");
      }
    }

    const readback = await store.get(storagePath, MAX_MOBILE_BYTES, current.etag);
    if (!readback || readback.etag !== current.etag
      || readback.size !== bytes.byteLength || readback.bytes.byteLength !== bytes.byteLength
      || readback.metadata?.owner_id !== owner
      || readback.metadata?.storage_path !== storagePath
      || readback.metadata?.sha256 !== digest
      || (readback.metadata?.document_id ?? "") !== (documentId ?? "")
      || sha256(readback.bytes) !== digest) {
      throw new Error("R2_READBACK_MISMATCH");
    }
    const latest = await store.head(storagePath);
    if (!latest || latest.etag !== current.etag) throw new Error("R2_VERSION_CHANGED");

    await marketplaceRegistry(env, fetcher, {
      action: "register-upload",
      owner_id: owner,
      document_type: documentType,
      document_side: side ?? null,
      storage_path: storagePath,
      pay_period: period ?? null,
      content_type: contentType,
      byte_length: bytes.byteLength,
      etag: current.etag,
      sha256: digest,
    });

    return json({
      path: storagePath,
      storage_provider: "cloudflare_r2",
      storage_bucket: env.R2_BUCKET,
      storage_version: current.etag,
      storage_etag: current.etag,
      sha256: digest,
      size: bytes.byteLength,
    }, 201, headers);
  } catch {
    if (created) {
      await store.delete(storagePath).catch(() => {});
      await marketplaceRegistry(env, fetcher, {
        action: "cancel-upload", owner_id: owner, storage_path: storagePath,
      }).catch(() => {});
    } else if (reservation && !await store.head(storagePath).catch(() => null)) {
      await marketplaceRegistry(env, fetcher, {
        action: "cancel-upload", owner_id: owner, storage_path: storagePath,
      }).catch(() => {});
    }
    return json({ error: "MARKETPLACE_STORAGE_UNAVAILABLE" }, 503, headers);
  } finally {
    bytes.fill(0);
  }
}

async function marketplaceRead(body, env, fetcher, store, path, headers) {
  const { document_id: documentId, owner_id: owner, storage_path: storagePath, version } = body;
  if (!UUID.test(documentId ?? "") || !validMarketplaceKey(owner, storagePath)
    || typeof version !== "string" || !version || version.length > 128) {
    return json({ error: "INVALID_DOCUMENT_REFERENCE" }, 400, headers);
  }
  const action = path === "/marketplace/verify"
    ? "authorize-verify"
    : path === "/marketplace/scan-read"
      ? "authorize-scan-read"
      : "authorize-read";
  const authorized = await marketplaceRegistry(env, fetcher, {
    action, document_id: documentId, owner_id: owner, storage_path: storagePath, version,
  });
  if (authorized?.authorized !== true) return json({ error: "DOCUMENT_NOT_AUTHORIZED" }, 404, headers);
  if (!SHA256.test(authorized.sha256 ?? "")
    || !Number.isSafeInteger(authorized.byte_length)
    || authorized.byte_length < 1 || authorized.byte_length > MAX_READ_BYTES) {
    return json({ error: "REGISTRY_INTEGRITY_METADATA_INVALID" }, 409, headers);
  }

  const before = await store.head(storagePath);
  if (!before || before.etag !== version
    || before.metadata?.owner_id !== owner
    || before.metadata?.storage_path !== storagePath) {
    return json({ error: "SOURCE_CHANGED" }, 409, headers);
  }
  if (before.size !== authorized.byte_length || before.size < 1 || before.size > MAX_READ_BYTES) {
    return json({ error: "INVALID_SOURCE_SIZE" }, 409, headers);
  }
  const object = await store.get(storagePath, MAX_READ_BYTES, version);
  if (!object || object.etag !== version || object.size !== before.size
    || object.bytes.byteLength !== before.size || object.bytes.byteLength !== authorized.byte_length) {
    return json({ error: "INVALID_SOURCE_SIZE" }, 409, headers);
  }
  const digest = sha256(object.bytes);
  if (digest !== before.metadata?.sha256 || digest !== authorized.sha256) {
    object.bytes.fill(0);
    return json({ error: "SOURCE_INTEGRITY_FAILED" }, 409, headers);
  }
  const latest = await store.head(storagePath);
  if (!latest || latest.etag !== version) {
    object.bytes.fill(0);
    return json({ error: "SOURCE_CHANGED" }, 409, headers);
  }
  if (path === "/marketplace/verify") {
    object.bytes.fill(0);
    return json({
      document_id: documentId,
      version,
      sha256: digest,
      byte_length: object.size,
      verified: true,
    }, 200, headers);
  }
  return new Response(object.bytes, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Document-SHA256": digest,
      "X-Document-Version": version,
    },
  });
}

async function marketplaceRoute(request, env, fetcher, store, url, headers, enqueueProcessing) {
  const expected = env.MARKETPLACE_KYC_SERVICE_TOKEN ?? "";
  if (expected.length < 43 || expected.length > 128) {
    return json({ error: "MARKETPLACE_GATEWAY_NOT_CONFIGURED" }, 503, headers);
  }
  if (!safeEqual(request.headers.get("authorization") ?? "", "Bearer " + expected)) {
    return json({ error: "AUTH_REQUIRED" }, 401, headers);
  }
  if (request.headers.has("origin")) return json({ error: "SERVER_WORKER_ONLY" }, 403, headers);
  if (request.method !== "POST") return json({ error: "POST_REQUIRED" }, 405, headers);
  if (!jsonRequest(request)) return json({ error: "JSON_REQUIRED" }, 415, headers);

  let body;
  try {
    body = await readJson(request, MAX_MARKETPLACE_BYTES);
  } catch (error) {
    return json(
      { error: error.message === "SIZE_LIMIT" ? "REQUEST_TOO_LARGE" : "INVALID_REQUEST" },
      error.message === "SIZE_LIMIT" ? 413 : 400,
      headers,
    );
  }

  try {
    if (url.pathname === "/marketplace/process-kyc") {
      if (Object.keys(body).length !== 1 || !UUID.test(body.user_id ?? "")) {
        return json({ error: "INVALID_PROCESSING_REQUEST" }, 400, headers);
      }
      try {
        const accepted = await enqueueProcessing(body.user_id);
        if (accepted?.accepted !== true || !UUID.test(accepted.request_id ?? "")) {
          return json({ error: "PROCESSING_DISPATCH_UNAVAILABLE" }, 503, headers);
        }
        return json(accepted, 202, headers);
      } catch (error) {
        if (error?.message === "PROCESSING_ALREADY_QUEUED") {
          return json({ error: "PROCESSING_ALREADY_QUEUED" }, 409, headers);
        }
        return json({ error: "PROCESSING_DISPATCH_UNAVAILABLE" }, 503, headers);
      }
    }
    if (url.pathname === "/marketplace/upload") {
      return await marketplaceUpload(body, env, fetcher, store, headers);
    }
    if (["/marketplace/read", "/marketplace/scan-read", "/marketplace/verify"].includes(url.pathname)) {
      return await marketplaceRead(body, env, fetcher, store, url.pathname, headers);
    }
    if (url.pathname === "/marketplace/delete") {
      const { owner_id: owner, storage_path: storagePath } = body;
      if (!validMarketplaceKey(owner, storagePath)) {
        return json({ error: "INVALID_OBJECT_REFERENCE" }, 400, headers);
      }
      const permission = await marketplaceRegistry(env, fetcher, {
        action: "authorize-orphan-delete", owner_id: owner, storage_path: storagePath,
      });
      if (permission?.authorized !== true || permission?.is_linked !== false) {
        return json({ error: "DELETE_NOT_AUTHORIZED" }, 403, headers);
      }
      await store.delete(storagePath);
      await marketplaceRegistry(env, fetcher, {
        action: "cancel-upload", owner_id: owner, storage_path: storagePath,
      });
      return json({ deleted: true, storage_path: storagePath }, 200, headers);
    }
    return json({ error: "NOT_FOUND" }, 404, headers);
  } catch (error) {
    const code = error instanceof Error ? error.message : "UNKNOWN";
    return json({
      error: code === "REGISTRY_NOT_CONFIGURED"
        ? "MARKETPLACE_GATEWAY_NOT_CONFIGURED"
        : "MARKETPLACE_STORAGE_UNAVAILABLE",
    }, 503, headers);
  }
}

export function createGatewayHandler({ env, store, fetcher = fetch, enqueueProcessing = enqueueKycProcessingRequest } = {}) {
  if (!env || !store || typeof fetcher !== "function") throw new Error("GATEWAY_DEPENDENCIES_REQUIRED");
  return async function handle(request) {
    const headers = corsHeaders(request);
    if (!headers) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    const url = new URL(request.url);
    if (url.pathname.startsWith("/marketplace/")) {
      try {
        validateEnvironment(env);
      } catch {
        return json({ error: "MARKETPLACE_GATEWAY_NOT_CONFIGURED" }, 503, headers);
      }
      return marketplaceRoute(request, env, fetcher, store, url, headers, enqueueProcessing);
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ service: "riverbanc-marketplace-storage-gateway", status: "ok" }, 200, headers);
    }
    if (url.pathname === "/upload" || url.pathname === "/documents") {
      try {
        validateEnvironment(env);
      } catch {
        return json({ error: "UPLOAD_UNAVAILABLE" }, 503, headers);
      }
      return mobileRoute(request, env, fetcher, store, url, headers);
    }
    return json({ error: "NOT_FOUND" }, 404, headers);
  };
}
