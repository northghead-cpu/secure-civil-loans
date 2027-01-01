import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { makeHandler } from "./handler.mjs";
import { createWorkerRpc } from "./worker-rpc.mjs";

function validGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
}
async function readR2KycDocument(input: {
  gatewayUrl: string;
  serviceToken: string;
  documentId: string;
  ownerId: string;
  storagePath: string;
  version: string;
  maxBytes: number;
  expectedSha256?: string | null;
}) {
  if (
    !validGatewayUrl(input.gatewayUrl) ||
    input.serviceToken.length < 43 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.documentId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.ownerId) ||
    !input.storagePath.startsWith(input.ownerId + "/") ||
    !input.version ||
    input.version.length > 128 ||
    !Number.isSafeInteger(input.maxBytes) ||
    input.maxBytes < 1
  ) {
    throw Error("DOCUMENT_PATH_BINDING_FAILED");
  }
  const response = await fetch(new URL("/marketplace/scan-read", input.gatewayUrl), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + input.serviceToken,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({
      document_id: input.documentId,
      owner_id: input.ownerId,
      storage_path: input.storagePath,
      version: input.version,
    }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) {
    throw Error(response.status === 409 ? "DOCUMENT_SOURCE_CHANGED" : "DOCUMENT_DOWNLOAD_FAILED");
  }
  const contentLength = response.headers.get("content-length");
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > input.maxBytes)
  ) {
    throw Error("DOCUMENT_TOO_LARGE");
  }
  const version = response.headers.get("x-document-version");
  const shaHeader = response.headers.get("x-document-sha256");
  if (version !== input.version || !shaHeader || !/^[0-9a-f]{64}$/.test(shaHeader)) {
    throw Error("DOCUMENT_SOURCE_CHANGED");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (
    !bytes.length ||
    bytes.byteLength > input.maxBytes ||
    (contentLength !== null && bytes.byteLength !== Number(contentLength))
  ) {
    bytes.fill(0);
    throw Error("DOCUMENT_TOO_LARGE");
  }
  const digestBuffer = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  const digest = Array.from(
    new Uint8Array(digestBuffer),
    (value) => value.toString(16).padStart(2, "0"),
  ).join("");
  if (digest !== shaHeader || (input.expectedSha256 && digest !== input.expectedSha256)) {
    bytes.fill(0);
    throw Error("DOCUMENT_SOURCE_INTEGRITY_FAILED");
  }
  return bytes;
}

const url = Deno.env.get("SUPABASE_URL")!;
if (url !== "https://zdpeaxkormwjrgllwalq.supabase.co") {
  throw new Error("MARKETPLACE_PROJECT_REQUIRED");
}
const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
});
const rpc = createWorkerRpc(admin);

// SHA-256 verifier for the Gateway-managed service token.
// The token itself stays in Gateway and the VPS EnvironmentFile.
const KYC_WORKER_TOKEN_SHA256 =
  "fe4e4040d84673ab9081bfd5aefd003d2e983fe62d46e95cfe205a867a66bd8a";

Deno.serve(
  makeHandler({
    token: Deno.env.get("MARKETPLACE_KYC_WORKER_TOKEN"),
    tokenHash: KYC_WORKER_TOKEN_SHA256,
    page: (after: string | null, before: string) =>
      rpc("marketplace_security_source_page", { p_after: after, p_before: before }),
    kycPage: (after: string | null, before: string, userId: string) =>
      rpc("marketplace_kyc_storage_worker_source_page_for_user", {
        p_user_id: userId,
        p_after: after,
        p_before: before,
      }),
    object: (id: string) =>
      rpc("marketplace_security_source_object", { p_id: id }),
    async read(item: {
      id: string;
      bucket_id: string;
      name: string;
      version: string;
      metadata?: Record<string, unknown>;
    }) {
      if (item.bucket_id === "riverbanc-marketplace-documents-primary") {
        const gatewayUrl = Deno.env.get("MARKETPLACE_KYC_GATEWAY_URL") ?? "https://mobile-gateway.riverbanc.co.zm";
        const serviceToken = Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN") ?? "";
        const ownerId = typeof item.metadata?.owner_id === "string" ? item.metadata.owner_id : "";
        if (!gatewayUrl || !serviceToken || !ownerId || !item.version) {
          throw Error("R2_SOURCE_UNAVAILABLE");
        }
        return await readR2KycDocument({
          gatewayUrl,
          serviceToken,
          documentId: item.id,
          ownerId,
          storagePath: item.name,
          version: item.version,
          maxBytes: 10 * 1024 * 1024,
          expectedSha256: typeof item.metadata?.sha256 === "string" ? item.metadata.sha256 : null,
        });
      }
      if (!["kyc-documents", "payslips", "payment-receipts"].includes(item.bucket_id)) {
        throw Error("BUCKET_DENIED");
      }
      const { data, error } = await admin.storage.from(item.bucket_id).download(item.name);
      if (error || !data || data.size > 10 * 1024 * 1024) {
        throw Error("SOURCE_UNAVAILABLE");
      }
      return new Uint8Array(await data.arrayBuffer());
    },
    record: (body: {
      id: string;
      version: string;
      sha256: string;
      verdict: string;
      engine: string;
      definitions_at: string;
    }) =>
      rpc("record_marketplace_storage_scan", {
        p_id: body.id,
        p_version: body.version,
        p_sha256: body.sha256,
        p_verdict: body.verdict,
        p_engine: body.engine,
        p_definitions_at: body.definitions_at,
      }),
    recordExtraction: (body: {
      document_id: string;
      storage_object_id: string;
      object_version: string;
      sha256: string;
      fields: Record<string, unknown>;
      confidence: number;
      status: string;
      issues: string[];
      engine: string;
    }) =>
      rpc("marketplace_kyc_record_extraction", {
        p_document_id: body.document_id,
        p_storage_object_id: body.storage_object_id,
        p_object_version: body.object_version,
        p_sha256: body.sha256,
        p_fields: body.fields,
        p_confidence: body.confidence,
        p_status: body.status,
        p_issues: body.issues,
        p_engine: body.engine,
      }),
    mobilePage: (after: string | null, before: string) =>
      rpc("marketplace_mobile_storage_worker_source_page", {
        p_after: after,
        p_before: before,
      }),
    mobileObject: (id: string, version: string) =>
      rpc("marketplace_mobile_storage_worker_source_object", {
        p_id: id,
        p_version: version,
      }),
    recordMobile: (body: {
      id: string;
      version: string;
      sha256: string;
      verdict: string;
      engine: string;
      definitions_at: string;
    }) =>
      rpc("marketplace_mobile_storage_worker_record_scan", {
        p_id: body.id,
        p_version: body.version,
        p_sha256: body.sha256,
        p_verdict: body.verdict,
        p_engine: body.engine,
        p_definitions_at: body.definitions_at,
      }),
  }),
);
