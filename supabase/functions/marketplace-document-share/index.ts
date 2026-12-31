import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { makeDocumentShare } from "./handler.mjs";
import { readR2KycDocument } from "../_shared/marketplace-r2.ts";


const url = Deno.env.get("SUPABASE_URL");
if (url !== "https://zdpeaxkormwjrgllwalq.supabase.co") {
  throw Error("MARKETPLACE_REQUIRED");
}
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!serviceKey) throw Error("SERVICE_CONFIGURATION_REQUIRED");

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

let tenantMap: Record<string, string> | null = null;
try {
  const parsed = JSON.parse(Deno.env.get("RIVERBANC_HANDSHAKE_TENANT_MAP") || "null");
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) tenantMap = parsed;
} catch {
  tenantMap = null;
}

async function rpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await admin.rpc(name, args);
  if (error) throw Error("DOCUMENT_SHARE_RPC_FAILED");
  return data;
}

Deno.serve(
  makeDocumentShare({
    secret: Deno.env.get("RIVERBANC_HANDSHAKE_HMAC_SECRET"),
    tenantMap,
    async context(handoffId: string, lenderName: string) {
      return await rpc("marketplace_kyc_release_context", {
        p_handoff_id: handoffId,
        p_lender_name: lenderName,
        p_nonce: null,
      });
    },
    async read(document: Record<string, unknown>) {
      const ownerId = typeof document.owner_id === "string" ? document.owner_id : "";
      const path = typeof document.path === "string" ? document.path : "";
      const version = typeof document.version === "string" ? document.version : "";
      const documentId = typeof document.document_id === "string" ? document.document_id : "";
      if (!ownerId || !path.startsWith(ownerId + "/") || !version || !documentId) {
        throw Error("DOCUMENT_SOURCE_INVALID");
      }
      if (document.storage_provider === "cloudflare_r2") {
        const gatewayUrl = Deno.env.get("MARKETPLACE_KYC_GATEWAY_URL") ?? "";
        const serviceToken = Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN") ?? "";
        if (!gatewayUrl || !serviceToken) throw Error("DOCUMENT_READ_FAILED");
        const result = await readR2KycDocument({
          gatewayUrl, serviceToken, documentId, ownerId, storagePath: path,
          version, maxBytes: 5 * 1024 * 1024,
          expectedSha256: typeof document.sha256 === "string" ? document.sha256 : null,
        });
        return result.bytes;
      }
      if (document.storage_provider !== "supabase" && document.storage_provider != null) {
        throw Error("DOCUMENT_SOURCE_INVALID");
      }
      const { data, error } = await admin.storage.from("kyc-documents").download(path);
      if (error || !data || data.size < 1 || data.size > 5 * 1024 * 1024) {
        throw Error("DOCUMENT_READ_FAILED");
      }
      const bytes = new Uint8Array(await data.arrayBuffer());
      if (bytes.byteLength !== document.size) throw Error("DOCUMENT_LENGTH_MISMATCH");
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        value => value.toString(16).padStart(2,"0")).join("");
      if (digest !== document.sha256) throw Error("DOCUMENT_HASH_MISMATCH");
      return bytes;
    },
    async issue(
      handoffId: string,
      lenderName: string,
      accessChannel: string,
      requestId: string,
      sourceFingerprint: string,
      items: unknown[],
    ) {
      return await rpc("issue_marketplace_document_share_grant", {
        p_handoff_id: handoffId,
        p_lender_name: lenderName,
        p_access_channel: accessChannel,
        p_request_id: requestId,
        p_source_fingerprint: sourceFingerprint,
        p_items: items,
      });
    },
    async validate(grantId: string, accessChannel: string) {
      return await rpc("validate_marketplace_document_share_grant", {
        p_grant_id: grantId,
        p_access_channel: accessChannel,
      });
    },
    async recordEvent(body: Record<string, unknown>) {
      await rpc("record_marketplace_document_share_event", {
        p_grant_id: body.grant_id,
        p_event_type: body.event_type,
        p_access_channel: body.access_channel,
        p_actor_type: body.actor_type,
        p_actor_reference: body.actor_reference,
        p_request_id: body.request_id,
        p_item_id: body.item_id,
        p_metadata: body.metadata,
      });
    },
  }),
);
