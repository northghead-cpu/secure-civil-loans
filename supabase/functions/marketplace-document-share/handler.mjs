import {
  sha,
  sign,
  verify,
  UUID,
  bounded,
} from "../kyc-package-export/protocol.mjs";

const requestText = (timestamp, raw) => `v1.kyc-share.${timestamp}.${raw}`;
const responseText = (body, payload) =>
  `v1.kyc-share-response.${body.request_id}.${body.operation}.${sha(new TextEncoder().encode(payload))}`;

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

function safeJson(status, payload, headers, signature) {
  const body = JSON.stringify(payload);
  return new Response(body, {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json",
      ...(signature ? { "X-Riverbanc-Share-Signature": signature } : {}),
    },
  });
}

export function makeDocumentShare({
  secret,
  tenantMap,
  context,
  read,
  issue,
  validate,
  recordEvent,
  now = Date.now,
}) {
  return async (req) => {
    const headers = {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Vary": "Origin",
    };
    const fail = (status, code) => safeJson(status, { error: code }, headers);
    if (!secret || secret.length < 32 || !tenantMap || typeof tenantMap !== "object")
      return fail(503, "DOCUMENT_SHARE_NOT_CONFIGURED");
    if (req.method !== "POST" || req.headers.has("origin"))
      return fail(403, "SERVER_ONLY");
    if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
      return fail(415, "JSON_REQUIRED");

    try {
      const raw = new TextDecoder("utf8", { fatal: true }).decode(await bounded(req.body, 4096));
      const timestamp = req.headers.get("x-riverbanc-timestamp") || "";
      if (
        !/^\d{10}$/.test(timestamp) ||
        Math.abs(now() / 1000 - Number(timestamp)) > 60 ||
        !verify(secret, requestText(timestamp, raw), req.headers.get("x-riverbanc-signature"))
      ) return fail(401, "SIGNATURE_REQUIRED");

      const body = JSON.parse(raw);
      if (!body || typeof body.operation !== "string" || !UUID.test(body.request_id || ""))
        return fail(400, "INVALID_REQUEST");

      let result;
      if (body.operation === "authorize") {
        if (!exactKeys(body, ["operation", "request_id", "reference", "tenant_short_name", "access_channel"]) ||
          !/^RBH-[0-9a-f-]{36}$/.test(body.reference || "") ||
          !UUID.test(body.reference.slice(4)) ||
          !["portal", "api"].includes(body.access_channel) ||
          typeof body.tenant_short_name !== "string" ||
          !/^[a-z0-9][a-z0-9-]{1,62}$/.test(body.tenant_short_name)
        ) return fail(400, "INVALID_REQUEST");

        const lenders = Object.keys(tenantMap).filter((name) => tenantMap[name] === body.tenant_short_name);
        if (lenders.length !== 1) return fail(403, "LENDER_MAPPING_REQUIRED");

        const handoffId = body.reference.slice(4);
        const source = await context(handoffId, lenders[0]);
        if (!source || !Array.isArray(source.documents) || source.documents.length !== 7 ||
          !/^[a-f0-9]{64}$/.test(source.source_fingerprint || "")
        ) return fail(409, "VERIFIED_SOURCE_REQUIRED");

        const ownerPrefix = source.documents[0]?.path?.split("/")[0] || "";
        if (!UUID.test(ownerPrefix)) return fail(409, "DOCUMENT_OWNERSHIP_INVALID");

        const seenDocuments = new Set();
        const seenObjects = new Set();
        const items = [];
        let totalBytes = 0;
        for (const document of source.documents) {
          if (
            !UUID.test(document.document_id || "") ||
            !UUID.test(document.id || "") ||
            !["NRC", "BANK_STATEMENT", "PAYSLIP", "INTRODUCTORY_LETTER"].includes(document.type) ||
            (document.type === "NRC" ? !["FRONT", "BACK"].includes(document.side) : document.side !== null && document.side !== undefined) ||
            typeof document.path !== "string" ||
            !document.path.startsWith(ownerPrefix + "/") ||
            !/\.(pdf|png|jpe?g)$/.test(document.path) ||
            typeof document.version !== "string" || !document.version ||
            !Number.isSafeInteger(document.size) || document.size < 1 || document.size > 5242880
          ) return fail(409, "DOCUMENT_SOURCE_INVALID");
          if (seenDocuments.has(document.document_id) || seenObjects.has(document.id))
            return fail(409, "DUPLICATE_DOCUMENT_SOURCE");
          seenDocuments.add(document.document_id);
          seenObjects.add(document.id);

          if (!["supabase","cloudflare_r2"].includes(document.storage_provider || "supabase")
            || (document.storage_provider === "cloudflare_r2"
              && document.storage_bucket !== "riverbanc-marketplace-documents-primary")
            || (document.storage_provider !== "cloudflare_r2"
              && (document.storage_bucket ?? "kyc-documents") !== "kyc-documents")
            || document.owner_id !== ownerPrefix) return fail(409, "DOCUMENT_SOURCE_INVALID");
          const bytes = await read(document);
          if (!(bytes instanceof Uint8Array) || bytes.byteLength !== document.size)
            return fail(409, "DOCUMENT_BYTES_CHANGED");
          totalBytes += bytes.byteLength;
          if (totalBytes > 20971520) return fail(413, "DOCUMENT_PACKAGE_TOO_LARGE");
          const digest = sha(bytes);
          if (!document.sha256 || document.sha256 !== digest)
            return fail(409, "DOCUMENT_HASH_MISMATCH");

          items.push({
            document_id: document.document_id,
            storage_object_id: document.id,
            storage_object_version: document.version,
            sha256: digest,
            document_type: document.type,
            document_side: document.side ?? null,
            pay_period: document.period,
            size_bytes: document.size,
            storage_provider: document.storage_provider || "supabase",
            storage_bucket: document.storage_bucket || "kyc-documents",
            owner_id: document.owner_id,
          });
        }

        const counts = items.reduce((acc, item) => {
          acc[item.document_type] = (acc[item.document_type] || 0) + 1;
          return acc;
        }, {});
        if (counts.NRC !== 2 || counts.BANK_STATEMENT !== 1 || counts.INTRODUCTORY_LETTER !== 1 || counts.PAYSLIP !== 3 ||
          items.filter((item) => item.document_type === "NRC" && item.document_side === "FRONT").length !== 1 ||
          items.filter((item) => item.document_type === "NRC" && item.document_side === "BACK").length !== 1)
          return fail(409, "DOCUMENT_INVENTORY_INCOMPLETE");

        result = await issue(
          handoffId,
          lenders[0],
          body.access_channel,
          body.request_id,
          source.source_fingerprint,
          items,
        );
      } else if (body.operation === "validate") {
        if (!exactKeys(body, ["operation", "request_id", "grant_id", "access_channel"]) ||
          !UUID.test(body.grant_id || "") ||
          !["portal", "api"].includes(body.access_channel)
        ) return fail(400, "INVALID_REQUEST");
        result = await validate(body.grant_id, body.access_channel);
      } else if (body.operation === "event") {
        if (!exactKeys(body, [
          "operation", "request_id", "grant_id", "access_channel", "event_type",
          "actor_type", "actor_reference", "item_id", "metadata",
        ]) || !UUID.test(body.grant_id || "") ||
          !["portal", "api"].includes(body.access_channel) ||
          !["document_viewed", "document_downloaded", "access_denied", "grant_revoked",
            "grant_expired", "grant_consumed", "source_revalidation_failed"].includes(body.event_type) ||
          !["marketplace_service", "handshake_staff", "lender_api", "system"].includes(body.actor_type) ||
          (body.actor_reference !== null && !UUID.test(body.actor_reference) &&
            !["marketplace-document-share", "system"].includes(body.actor_reference)) ||
          (body.item_id !== null && !UUID.test(body.item_id)) ||
          !body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata)
        ) return fail(400, "INVALID_REQUEST");
        await recordEvent(body);
        result = { recorded: true };
      } else {
        return fail(400, "INVALID_OPERATION");
      }

      const responseBody = JSON.stringify(result);
      return safeJson(
        200,
        result,
        headers,
        sign(secret, responseText(body, responseBody)),
      );
    } catch {
      return fail(403, "DOCUMENT_SHARE_UNAVAILABLE");
    }
  };
}
