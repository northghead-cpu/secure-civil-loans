import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.50.0";
import { extractText, getDocumentProxy } from "npm:unpdf@2.2.1";
import { analyseDocuments, readPayrollLayout } from "./analysis.mjs";
import { readR2KycDocument, sha256Hex } from "../_shared/marketplace-r2.ts";
import {
  selectFinancialDocuments,
  markPreliminaryAnalysis,
} from "./document-policy.mjs";
const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((v) => v.toString(16).padStart(2, "0")).join("");

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
const PARSER_VERSION = "unpdf-2.2.1+payroll-layout-v1";
const CALCULATION_VERSION = "analysis-mjs-v1";
const captureSourceMetadata = async (
  db: SupabaseClient<any, "public", any>,
  documents: Array<Record<string, any>>,
) => {
  const byId = new Map<string, Record<string, any>>();
  const supabaseDocs = documents.filter((document) => (document.storage_provider ?? "supabase") === "supabase");
  const r2Docs = documents.filter((document) => document.storage_provider === "cloudflare_r2");
  const folders = new Map<string, Array<{ id: string; name: string; path: string }>>();
  for (const document of supabaseDocs) {
    const slash = document.storage_path.lastIndexOf("/");
    const folder = document.storage_path.slice(0, slash);
    const name = document.storage_path.slice(slash + 1);
    if (!folder || !name) throw Error("DOCUMENT_PATH_BINDING_FAILED");
    const entries = folders.get(folder) ?? [];
    entries.push({ id: document.id, name, path: document.storage_path });
    folders.set(folder, entries);
  }
  for (const [folder, expected] of folders) {
    const { data, error } = await db.storage.from("kyc-documents").list(folder, { limit: 1000 });
    if (error || !Array.isArray(data)) throw Error("DOCUMENT_METADATA_UNAVAILABLE");
    for (const item of expected) {
      const object = data.find((candidate) => candidate.name === item.name);
      if (!object?.id) throw Error("DOCUMENT_METADATA_UNAVAILABLE");
      const sourceObject = await db.rpc("marketplace_storage_worker_source_object", { p_id: object.id });
      if (sourceObject.error || sourceObject.data?.id !== object.id
        || sourceObject.data?.bucket_id !== "kyc-documents"
        || sourceObject.data?.name !== item.path
        || typeof sourceObject.data?.version !== "string" || !sourceObject.data.version) {
        throw Error("DOCUMENT_METADATA_UNAVAILABLE");
      }
      byId.set(item.id, {
        storage_object_id: object.id,
        storage_object_version: sourceObject.data.version,
        storage_provider: "supabase",
        storage_bucket: "kyc-documents",
      });
    }
  }
  for (const document of r2Docs) {
    if (document.storage_bucket !== "riverbanc-marketplace-documents-primary"
      || !document.storage_version || document.storage_etag !== document.storage_version
      || !document.storage_path?.startsWith(document.user_id + "/")) {
      throw Error("DOCUMENT_PATH_BINDING_FAILED");
    }
    byId.set(document.id, {
      storage_object_id: document.id,
      storage_object_version: document.storage_version,
      storage_provider: "cloudflare_r2",
      storage_bucket: document.storage_bucket,
    });
  }
  for (const document of documents) {
    const source = byId.get(document.id);
    if (!source) throw Error("DOCUMENT_METADATA_UNAVAILABLE");
    byId.set(document.id, { ...document, ...source });
  }
  return byId;
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "METHOD_NOT_ALLOWED" });
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey) return json(500, { error: "SERVER_CONFIGURATION_ERROR" });
  const db = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  try {
    const body = await req.json();
    const jobId = typeof body?.job_id === "string" ? body.job_id : "";
    if (!jobId) return json(400, { error: "INVALID_REQUEST" });
    const { data: job, error: jobError } = await db.from("financial_analysis_jobs")
      .select("*").eq("id", jobId).maybeSingle();
    if (jobError || !job) return json(404, { error: "JOB_NOT_FOUND" });
    const { data: profile, error: profileError } = await db.from("profiles")
      .select("employee_number").eq("id", job.user_id).maybeSingle();
    if (profileError || !profile) return json(404, { error: "PROFILE_NOT_FOUND" });
    const { data: documents, error: documentsError } = await db.from("kyc_documents")
      .select("*").eq("user_id", job.user_id);
    if (documentsError || !documents) return json(500, { error: "DOCUMENTS_UNAVAILABLE" });
    const selected = selectFinancialDocuments(documents);
    const sourceById = await captureSourceMetadata(db, selected);
    const docs: Array<Record<string, unknown>> = [];
    for (const d of selected) {
      const source = sourceById.get(d.id);
      if (!source?.sha256) throw Error("DOCUMENT_SOURCE_INTEGRITY_FAILED");
      let bytes: Uint8Array;
      if (source.storage_provider === "cloudflare_r2") {
        const gatewayUrl = Deno.env.get("MARKETPLACE_KYC_GATEWAY_URL") ?? "";
        const serviceToken = Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN") ?? "";
        if (!gatewayUrl || !serviceToken) throw Error("DOCUMENT_DOWNLOAD_FAILED");
        const r2 = await readR2KycDocument({
          gatewayUrl,
          serviceToken,
          documentId: d.id,
          ownerId: job.user_id,
          storagePath: d.storage_path,
          version: source.storage_object_version,
          maxBytes: 12 * 1024 * 1024,
          expectedSha256: source.sha256,
        });
        bytes = r2.bytes;
      } else {
        const download = await db.storage.from("kyc-documents").download(d.storage_path);
        if (download.error || !download.data) throw Error("DOCUMENT_DOWNLOAD_FAILED");
        if (download.data.size > 12 * 1024 * 1024) throw Error("DOCUMENT_TOO_LARGE");
        bytes = new Uint8Array(await download.data.arrayBuffer());
        const currentSource = await db.rpc("marketplace_storage_worker_source_object", {
          p_id: source.storage_object_id,
        });
        if (currentSource.error || currentSource.data?.id !== source.storage_object_id
          || currentSource.data?.bucket_id !== "kyc-documents"
          || currentSource.data?.name !== d.storage_path
          || currentSource.data?.version !== source.storage_object_version) {
          throw Error("DOCUMENT_SOURCE_CHANGED");
        }
      }
      if (bytes.byteLength > 12 * 1024 * 1024) throw Error("DOCUMENT_TOO_LARGE");
      const sha256 = await sha256Hex(bytes);
      if (sha256 !== source.sha256) throw Error("DOCUMENT_SOURCE_INTEGRITY_FAILED");
      try {
        const pdf = await getDocumentProxy(bytes, {
          password: profile.employee_number ?? undefined,
        });
        if (pdf.numPages > 40) throw Error("PAGE_LIMIT");
        const layout =
          d.document_type === "PAYSLIP" ? await readPayrollLayout(pdf) : null;
        const extracted = await extractText(pdf, { mergePages: true });
        docs.push({
          id: d.id,
          validation_status: d.validation_status,
          text: extracted.text,
          layout,
          sha256,
          parser_version: PARSER_VERSION,
          calculation_version: CALCULATION_VERSION,
        });
      } catch (error) {
        if (error instanceof Error && error.message === "PAGE_LIMIT") throw error;
        throw Error("DOCUMENT_PARSE_FAILED");
      }
    }
    const result = analyseDocuments(docs);
    const { error: persistError } = await markPreliminaryAnalysis(db, job, result, {
      parser_version: PARSER_VERSION,
      calculation_version: CALCULATION_VERSION,
    });
    if (persistError) throw Error("ANALYSIS_PERSIST_FAILED");
    return json(200, { success: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
    return json(400, { error: message });
  }
});
