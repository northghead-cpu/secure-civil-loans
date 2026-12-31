export type MarketplaceDocumentKind =
  | "nrc" | "nrc-front" | "nrc-back" | "gov-id"
  | "payslip" | "introductory-letter" | "bank-statement";

export interface MarketplaceUploadInput {
  gatewayUrl: string;
  serviceToken: string;
  ownerId: string;
  kind: MarketplaceDocumentKind;
  storagePath: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface MarketplaceUploadResult {
  path: string;
  storage_provider: "cloudflare_r2";
  storage_bucket: "riverbanc-marketplace-documents-primary";
  storage_version: string;
  storage_etag: string;
  sha256: string;
  size: number;
}

export function mapMarketplaceDocumentKind(kind: MarketplaceDocumentKind): {
  document_type: "NRC" | "GOV_ID" | "PAYSLIP" | "INTRODUCTORY_LETTER" | "BANK_STATEMENT";
  document_side: "FRONT" | "BACK" | null;
} {
  if (kind === "nrc-front") return { document_type: "NRC", document_side: "FRONT" };
  if (kind === "nrc-back") return { document_type: "NRC", document_side: "BACK" };
  if (kind === "nrc") return { document_type: "NRC", document_side: null };
  if (kind === "gov-id") return { document_type: "GOV_ID", document_side: null };
  if (kind === "payslip") return { document_type: "PAYSLIP", document_side: null };
  if (kind === "introductory-letter") return { document_type: "INTRODUCTORY_LETTER", document_side: null };
  return { document_type: "BANK_STATEMENT", document_side: null };
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

function validGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export async function putMarketplaceDocument(
  input: MarketplaceUploadInput,
  fetcher: typeof fetch = fetch,
): Promise<MarketplaceUploadResult> {
  if (!validGatewayUrl(input.gatewayUrl) || input.serviceToken.length < 43
    || input.bytes.length < 1 || input.bytes.length > 5 * 1024 * 1024
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.ownerId)) {
    throw new Error("MARKETPLACE_R2_UPLOAD_CONFIGURATION_INVALID");
  }
  const identity = mapMarketplaceDocumentKind(input.kind);
  const response = await fetcher(new URL("/marketplace/upload", input.gatewayUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.serviceToken}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({
      owner_id: input.ownerId,
      document_type: identity.document_type,
      document_side: identity.document_side,
      content_type: input.contentType,
      storage_path: input.storagePath,
      bytes_base64: encodeBase64(input.bytes),
    }),
    signal: AbortSignal.timeout(20_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("MARKETPLACE_R2_UPLOAD_FAILED");
  const result = await response.json() as Partial<MarketplaceUploadResult>;
  if (result.path !== input.storagePath || result.storage_provider !== "cloudflare_r2"
    || result.storage_bucket !== "riverbanc-marketplace-documents-primary"
    || typeof result.storage_version !== "string" || !result.storage_version
    || result.storage_etag !== result.storage_version
    || result.size !== input.bytes.byteLength
    || typeof result.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(result.sha256)) {
    throw new Error("MARKETPLACE_R2_UPLOAD_RESPONSE_INVALID");
  }
  return result as MarketplaceUploadResult;
}

export async function deleteMarketplaceOrphan(
  input: { gatewayUrl: string; serviceToken: string; ownerId: string; storagePath: string },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!validGatewayUrl(input.gatewayUrl) || input.serviceToken.length < 43) {
    throw new Error("MARKETPLACE_R2_DELETE_CONFIGURATION_INVALID");
  }
  const response = await fetcher(new URL("/marketplace/delete", input.gatewayUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.serviceToken}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({ owner_id: input.ownerId, storage_path: input.storagePath }),
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("MARKETPLACE_R2_ORPHAN_CLEANUP_FAILED");
  const result = await response.json() as { deleted?: boolean };
  if (result.deleted !== true) throw new Error("MARKETPLACE_R2_ORPHAN_CLEANUP_FAILED");
}
