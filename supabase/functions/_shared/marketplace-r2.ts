export interface R2DocumentReadInput {
  gatewayUrl: string;
  serviceToken: string;
  documentId: string;
  ownerId: string;
  storagePath: string;
  version: string;
  maxBytes: number;
  expectedSha256?: string | null;
  purpose?: "scan" | "read";
}

export interface R2DocumentReadResult {
  bytes: Uint8Array;
  sha256: string;
  version: string;
}

function validGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
}
function arrayBufferFor(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", arrayBufferFor(bytes)).then((digest) =>
    Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("")
  );
}
export async function readR2KycDocument(
  input: R2DocumentReadInput,
  fetcher: typeof fetch = fetch,
): Promise<R2DocumentReadResult> {
  if (!validGatewayUrl(input.gatewayUrl) || input.serviceToken.length < 43
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.documentId)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.ownerId)
    || !input.storagePath.startsWith(input.ownerId + "/") || input.version.length < 1
    || input.version.length > 128 || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1) {
    throw new Error("DOCUMENT_PATH_BINDING_FAILED");
  }
  const endpoint = input.purpose === "scan" ? "/marketplace/scan-read" : "/marketplace/read";
  const response = await fetcher(new URL(endpoint, input.gatewayUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.serviceToken}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({
      document_id: input.documentId,
      owner_id: input.ownerId,
      storage_path: input.storagePath,
      version: input.version,
    }),
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(response.status === 409 ? "DOCUMENT_SOURCE_CHANGED" : "DOCUMENT_DOWNLOAD_FAILED");
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > input.maxBytes)) {
    throw new Error("DOCUMENT_TOO_LARGE");
  }
  const version = response.headers.get("x-document-version");
  const shaHeader = response.headers.get("x-document-sha256");
  if (version !== input.version || !shaHeader || !/^[0-9a-f]{64}$/.test(shaHeader)) {
    throw new Error("DOCUMENT_SOURCE_CHANGED");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.byteLength > input.maxBytes
    || (contentLength !== null && bytes.byteLength !== Number(contentLength))) {
    throw new Error("DOCUMENT_TOO_LARGE");
  }
  const digest = await sha256Hex(bytes);
  if (digest !== shaHeader || (input.expectedSha256 && digest !== input.expectedSha256)) {
    throw new Error("DOCUMENT_SOURCE_INTEGRITY_FAILED");
  }
  return { bytes, sha256: digest, version };
}
