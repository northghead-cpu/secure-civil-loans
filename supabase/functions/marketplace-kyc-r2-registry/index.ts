import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";

const encoder = new TextEncoder();
function safeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}
async function readBounded(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const length = req.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new Error("REQUEST_TOO_LARGE");
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length || bytes.length > maxBytes) throw new Error("INVALID_REQUEST");
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_REQUEST");
  return parsed as Record<string, unknown>;
}
function text(value: unknown, max = 512): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}
function uuid(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null;
}
function integer(value: unknown, min: number, max: number): number | null {
  return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max ? Number(value) : null;
}
async function runAction(db: SupabaseClient, body: Record<string, unknown>) {
  const action = text(body.action, 64);
  if (!action) return { status: 400, body: { error: "INVALID_ACTION" } };
  if (action === "authorize-upload") {
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    const documentType = text(body.document_type, 32);
    const contentType = text(body.content_type, 64);
    const byteLength = integer(body.byte_length, 1, 5 * 1024 * 1024);
    const sha256 = text(body.sha256, 64);
    const docId = body.document_id == null ? null : uuid(body.document_id);
    const migration = body.migration === true;
    const period = body.pay_period == null ? null : text(body.pay_period, 10);
    const side = body.document_side == null ? null : text(body.document_side, 8);
    if (!owner || !key || !documentType || !contentType || !byteLength || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)
      || (body.document_id != null && !docId) || (migration !== (docId !== null))) {
      return { status: 400, body: { error: "INVALID_UPLOAD_METADATA" } };
    }
    const { data, error } = await db.rpc("marketplace_kyc_r2_reserve_upload", {
      p_user_id: owner,
      p_object_key: key,
      p_document_type: documentType,
      p_document_side: side,
      p_pay_period: period,
      p_content_type: contentType,
      p_byte_length: byteLength,
      p_sha256: sha256,
      p_document_id: docId,
      p_migration: migration,
    });
    if (error || data !== true) return { status: 409, body: { error: "UPLOAD_NOT_AUTHORIZED" } };
    return { status: 200, body: { authorized: true } };
  }
  if (action === "register-upload") {
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    const contentType = text(body.content_type, 64);
    const byteLength = integer(body.byte_length, 1, 5 * 1024 * 1024);
    const sha256 = text(body.sha256, 64);
    const etag = text(body.etag, 128);
    if (!owner || !key || !contentType || !byteLength || !sha256 || !/^[0-9a-f]{64}$/.test(sha256) || !etag) {
      return { status: 400, body: { error: "INVALID_UPLOAD_RECEIPT" } };
    }
    const { data, error } = await db.rpc("marketplace_kyc_r2_register_upload", {
      p_user_id: owner,
      p_object_key: key,
      p_content_type: contentType,
      p_byte_length: byteLength,
      p_sha256: sha256,
      p_etag: etag,
    });
    if (error || data !== true) return { status: 409, body: { error: "UPLOAD_RECEIPT_NOT_ACCEPTED" } };
    return { status: 200, body: { registered: true } };
  }
  if (action === "authorize-read") {
    const documentId = uuid(body.document_id);
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    const version = text(body.version, 128);
    if (!documentId || !owner || !key || !version) return { status: 400, body: { error: "INVALID_DOCUMENT_REFERENCE" } };
    const { data, error } = await db.rpc("marketplace_kyc_r2_authorize_read", {
      p_document_id: documentId,
      p_user_id: owner,
      p_object_key: key,
      p_version: version,
    });
    return { status: 200, body: {
      authorized: !error && data?.authorized === true,
      sha256: !error ? data?.sha256 ?? null : null,
      byte_length: !error ? data?.byte_length ?? null : null
    } };
  }
  if (action === "authorize-scan-read") {
    const documentId = uuid(body.document_id);
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    const version = text(body.version, 128);
    if (!documentId || !owner || !key || !version) return { status: 400, body: { error: "INVALID_DOCUMENT_REFERENCE" } };
    const { data, error } = await db.rpc("marketplace_kyc_r2_authorize_scan_read", {
      p_document_id: documentId,
      p_user_id: owner,
      p_object_key: key,
      p_version: version,
    });
    return { status: 200, body: {
      authorized: !error && data?.authorized === true,
      sha256: !error ? data?.sha256 ?? null : null,
      byte_length: !error ? data?.byte_length ?? null : null
    } };
  }
  if (action === "authorize-verify") {
    const documentId = uuid(body.document_id);
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    const version = text(body.version, 128);
    if (!documentId || !owner || !key || !version) return { status: 400, body: { error: "INVALID_DOCUMENT_REFERENCE" } };
    const { data, error } = await db.rpc("marketplace_kyc_r2_authorize_verify", {
      p_document_id: documentId,
      p_user_id: owner,
      p_object_key: key,
      p_version: version,
    });
    return { status: 200, body: {
      authorized: !error && data?.authorized === true,
      sha256: !error ? data?.sha256 ?? null : null,
      byte_length: !error ? data?.byte_length ?? null : null
    } };
  }
  if (action === "authorize-orphan-delete") {
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    if (!owner || !key) return { status: 400, body: { error: "INVALID_OBJECT_REFERENCE" } };
    const { data, error } = await db.rpc("marketplace_kyc_r2_authorize_orphan_delete", {
      p_user_id: owner,
      p_object_key: key,
    });
    const row = Array.isArray(data) ? data[0] : data;
    return { status: 200, body: { authorized: !error && row?.authorized === true, is_linked: row?.is_linked === true } };
  }
  if (action === "cancel-upload") {
    const owner = uuid(body.owner_id);
    const key = text(body.storage_path);
    if (!owner || !key) return { status: 400, body: { error: "INVALID_OBJECT_REFERENCE" } };
    const { data, error } = await db.rpc("marketplace_kyc_r2_cancel_upload", {
      p_user_id: owner,
      p_object_key: key,
    });
    return { status: error ? 409 : 200, body: { cancelled: !error && data === true } };
  }
  return { status: 404, body: { error: "UNKNOWN_ACTION" } };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST" || req.headers.has("origin")) return json(403, { error: "SERVER_ONLY" });
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return json(415, { error: "JSON_REQUIRED" });
  }
  const expected = Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN") ?? "";
  const received = req.headers.get("x-marketplace-token") ?? "";
  if (expected.length < 43 || expected.length > 128 || !safeEqual(received, expected)) {
    return json(401, { error: "AUTH_REQUIRED" });
  }
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return json(503, { error: "REGISTRY_NOT_CONFIGURED" });
  try {
    const body = await readBounded(req, 16 * 1024);
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const result = await runAction(db, body);
    return json(result.status, result.body);
  } catch (error) {
    const code = error instanceof Error ? error.message : "UNKNOWN";
    return json(code === "REQUEST_TOO_LARGE" ? 413 : 400, { error: code === "REQUEST_TOO_LARGE" ? code : "INVALID_REQUEST" });
  }
});
