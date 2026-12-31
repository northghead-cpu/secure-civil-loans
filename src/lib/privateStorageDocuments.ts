import { supabase } from "@/integrations/supabase/client";
import { getSupabaseConfig } from "@/integrations/supabase/config";

type Bucket = "kyc-documents" | "payment-receipts";
type Mode = "view" | "download" | "print";
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = ["application/pdf", "image/png", "image/jpeg"];

export async function downloadPrivateKycDocument(documentId: string): Promise<Blob> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("Document access is unavailable. Check your session or contact an administrator.");
  }
  const { data, error } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (error || !token) throw new Error("Your session has expired. Sign in and retry.");
  const { url, publishableKey } = getSupabaseConfig();
  const response = await fetch(`${url}/functions/v1/marketplace-kyc-document-read`, {
    method: "POST",
    headers: {
      apikey: publishableKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({ document_id: documentId }),
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error("Document access is unavailable. Check your session or contact an administrator.");
  const contentType = response.headers.get("content-type")?.split(";")[0]?.toLowerCase() ?? "";
  const length = response.headers.get("content-length");
  if (!ALLOWED_MIME.includes(contentType)
    || (length !== null && (!/^\d+$/.test(length) || Number(length) < 1 || Number(length) > MAX_DOCUMENT_BYTES))) {
    throw new Error("Document content is invalid or exceeds the allowed size.");
  }
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > MAX_DOCUMENT_BYTES
    || (length !== null && bytes.byteLength !== Number(length))) {
    throw new Error("Document content is invalid or exceeds the allowed size.");
  }
  return new Blob([bytes], { type: contentType });
}

/** Fetch using the current JWT/RLS rules; never mint a shareable bearer URL. */
export async function openPrivateStorageDocument(
  bucket: Bucket,
  path: string,
  mode: Mode = "view",
  downloadName = "Riverbanc_document",
  documentId?: string,
) {
  const popup = mode === "download" ? null : window.open("about:blank", "_blank");
  if (mode !== "download" && !popup) throw new Error("Allow pop-ups to view this document.");
  if (popup) {
    popup.opener = null;
    popup.document.body.textContent = "Opening private document…";
  }
  let objectUrl: string | undefined;
  try {
    const result = bucket === "kyc-documents" && documentId
      ? { data: await downloadPrivateKycDocument(documentId), error: null }
      : await supabase.storage.from(bucket).download(path, {}, { cache: "no-store" });
    const data = result.data;
    if (result.error || !data || !data.size || data.size > MAX_DOCUMENT_BYTES || !ALLOWED_MIME.includes(data.type)) {
      throw new Error("Document access is unavailable. Check your session or contact an administrator.");
    }
    if (popup?.closed) return;
    objectUrl = URL.createObjectURL(data);
    if (mode === "download") {
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = downloadName;
      anchor.rel = "noreferrer";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } else if (popup) {
      popup.location.href = objectUrl;
    }
    const temporaryUrl = objectUrl;
    setTimeout(() => URL.revokeObjectURL(temporaryUrl), 60_000);
  } catch (error) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    popup?.close();
    throw error;
  }
}
