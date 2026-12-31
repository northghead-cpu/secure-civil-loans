import { createClient } from "@supabase/supabase-js";
import { sourceFromEnv, clamScanner } from "../ops/kyc-security/adapters.mjs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const EXPECTED_INVENTORY = 31;
const R2_BUCKET = "riverbanc-marketplace-documents-primary";
const SOURCE_BUCKET = "kyc-documents";
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);
const KYC_COLUMNS = [
  "id", "user_id", "document_type", "document_side", "storage_path", "pay_period",
  "ocr_period", "ocr_confidence", "validation_status", "rejection_reason",
  "created_at", "updated_at", "uploaded_by", "intake_source", "storage_provider",
  "storage_bucket", "storage_version", "storage_etag"
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
function contentTypeFor(blob, path) {
  const ext = path.split(".").at(-1)?.toLowerCase();
  const byExt = ext === "pdf" ? "application/pdf"
    : ext === "png" ? "image/png"
    : ["jpg", "jpeg"].includes(ext) ? "image/jpeg" : null;
  if (!byExt) throw new Error("UNSUPPORTED_SOURCE_EXTENSION");
  if (blob.type && ALLOWED_TYPES.has(blob.type) && blob.type !== byExt) {
    throw new Error("SOURCE_CONTENT_TYPE_MISMATCH");
  }
  return blob.type && ALLOWED_TYPES.has(blob.type) ? blob.type : byExt;
}
function validOwnerPath(row) {
  if (!row?.user_id || !row?.storage_path?.startsWith(row.user_id + "/")) return false;
  const name = row.storage_path.slice(row.storage_path.lastIndexOf("/") + 1);
  return /^[a-z0-9-]+-[0-9]{13}\.(pdf|png|jpe?g)$/.test(name);
}
export function selectRegisteredDocuments(rows) {
  if (!Array.isArray(rows) || rows.length !== EXPECTED_INVENTORY) {
    throw new Error("REGISTERED_KYC_INVENTORY_MUST_EQUAL_31");
  }
  const allowedStatuses = new Set(["PENDING", "VALID", "REJECTED", "REVIEW"]);
  const allowedTypes = new Set(["NRC", "GOV_ID", "PAYSLIP", "INTRODUCTORY_LETTER", "BANK_STATEMENT"]);
  const ids = new Set();
  const paths = new Set();
  for (const row of rows) {
    if (!row?.id || ids.has(row.id) || paths.has(row.storage_path)
      || !allowedTypes.has(row.document_type)
      || !validOwnerPath(row) || !allowedStatuses.has(row.validation_status)) {
      throw new Error("REGISTERED_KYC_INVENTORY_INVALID");
    }
    ids.add(row.id);
    paths.add(row.storage_path);
    if (!["supabase", "cloudflare_r2"].includes(row.storage_provider)) {
      throw new Error("REGISTERED_KYC_PROVIDER_INVALID");
    }
    if (row.storage_provider === "cloudflare_r2" &&
        (row.storage_bucket !== R2_BUCKET || !row.storage_version ||
         row.storage_etag !== row.storage_version)) {
      throw new Error("REGISTERED_R2_METADATA_INVALID");
    }
  }
  return rows.filter((row) => row.storage_provider === "supabase");
}
export function classifyMigrationRow(row, verifyOnly = false) {
  if (!row || !["supabase", "cloudflare_r2"].includes(row.storage_provider)) {
    throw new Error("REGISTERED_KYC_PROVIDER_INVALID");
  }
  if (row.storage_provider === "cloudflare_r2") {
    if (row.storage_bucket !== R2_BUCKET || !row.storage_version
      || row.storage_etag !== row.storage_version) {
      throw new Error("REGISTERED_R2_METADATA_INVALID");
    }
    return verifyOnly ? "verify_r2" : "already_r2";
  }
  return "migrate_supabase";
}

export function verifyR2PointerReceipt(receipt, row) {
  if (!receipt || receipt.verified !== true || receipt.version !== row.storage_version
    || !/^[0-9a-f]{64}$/.test(receipt.sha256 || "")
    || !Number.isSafeInteger(receipt.byte_length)
    || receipt.byte_length < 1 || receipt.byte_length > MAX_BYTES) {
    throw new Error("R2_READBACK_VERIFICATION_FAILED");
  }
  return { sha256: receipt.sha256, byteLength: receipt.byte_length };
}

export function assertBusinessMetadataUnchanged(before, after) {
  const fields = [
    "id", "user_id", "document_type", "document_side", "storage_path", "pay_period",
    "ocr_period", "ocr_confidence", "validation_status", "rejection_reason",
    "created_at", "uploaded_by", "intake_source"
  ];
  for (const field of fields) {
    if ((before[field] ?? null) !== (after[field] ?? null)) {
      throw new Error("KYC_METADATA_CHANGED_" + field.toUpperCase());
    }
  }
}
export function verifyR2Receipt(receipt, row, digest, size) {
  if (!receipt || receipt.verified !== true || receipt.document_id !== row.id ||
      receipt.version !== row.storage_version || receipt.sha256 !== digest ||
      receipt.byte_length !== size) {
    throw new Error("R2_READBACK_VERIFICATION_FAILED");
  }
  return true;
}

export function assertCleanScanEvidence(evidence, row, digest, size) {
  if (!evidence || evidence.allowed !== true || evidence.verdict !== "clean"
    || evidence.sha256 !== digest || evidence.byte_length !== size
    || !evidence.scanned_at || !evidence.engine_version) {
    throw new Error("R2_CLEAN_SCAN_EVIDENCE_INVALID");
  }
  const age = Date.now() - Date.parse(evidence.scanned_at);
  if (!Number.isFinite(age) || age < -300000 || age > 48 * 60 * 60 * 1000) {
    throw new Error("R2_CLEAN_SCAN_EVIDENCE_STALE");
  }
  if (row.storage_provider !== "cloudflare_r2" || row.storage_bucket !== R2_BUCKET
    || !row.storage_version || row.storage_etag !== row.storage_version) {
    throw new Error("R2_DATABASE_POINTER_INVALID");
  }
  return true;
}
function jsonHeaders(token) {
  return { authorization: "Bearer " + token, "content-type": "application/json", "cache-control": "no-store" };
}
async function readSource(admin, row) {
  const slash = row.storage_path.lastIndexOf("/");
  const folder = row.storage_path.slice(0, slash);
  const name = row.storage_path.slice(slash + 1);
  if (!folder || !name || !row.storage_path.startsWith(row.user_id + "/")) {
    throw new Error("SOURCE_PATH_INVALID");
  }
  const listed = await admin.storage.from(SOURCE_BUCKET).list(folder, { limit: 1000 });
  if (listed.error || !Array.isArray(listed.data)) throw new Error("SOURCE_OBJECT_MISSING");
  const object = listed.data.find((item) => item.name === name);
  if (!object?.id) throw new Error("SOURCE_OBJECT_MISSING");
  const before = await admin.rpc("marketplace_security_source_object", { p_id: object.id });
  if (before.error || before.data?.id !== object.id || before.data?.bucket_id !== SOURCE_BUCKET
    || before.data?.name !== row.storage_path || typeof before.data?.version !== "string"
    || !before.data.version) throw new Error("SOURCE_VERSION_UNAVAILABLE");
  const { data, error } = await admin.storage.from(SOURCE_BUCKET).download(row.storage_path);
  if (error || !data) throw new Error("SOURCE_OBJECT_MISSING");
  if (data.size < 1 || data.size > MAX_BYTES) throw new Error("SOURCE_SIZE_OUT_OF_RANGE");
  const bytes = new Uint8Array(await data.arrayBuffer());
  if (bytes.byteLength !== data.size) throw new Error("SOURCE_READ_LENGTH_MISMATCH");
  const after = await admin.rpc("marketplace_security_source_object", { p_id: object.id });
  if (after.error || after.data?.id !== object.id || after.data?.bucket_id !== SOURCE_BUCKET
    || after.data?.name !== row.storage_path || after.data?.version !== before.data.version) {
    bytes.fill(0);
    throw new Error("SOURCE_CHANGED_DURING_READ");
  }
  return {
    bytes,
    digest: sha256(bytes),
    size: bytes.byteLength,
    contentType: contentTypeFor(data, row.storage_path),
    sourceObjectId: object.id,
    sourceVersion: before.data.version,
  };
}
async function gatewayRequest(url, token, path, body) {
  const response = await fetch(new URL(path, url), {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
    redirect: "error",
    cache: "no-store"
  });
  if (!response.ok) throw new Error("GATEWAY_" + response.status);
  return response.json();
}
async function uploadToR2(row, source, gatewayUrl, token) {
  const body = Buffer.from(source.bytes).toString("base64");
  return gatewayRequest(gatewayUrl, token, "/marketplace/upload", {
    owner_id: row.user_id,
    document_id: row.id,
    migration: true,
    document_type: row.document_type,
    document_side: row.document_side ?? null,
    pay_period: row.pay_period ?? null,
    content_type: source.contentType,
    storage_path: row.storage_path,
    bytes_base64: body
  });
}
async function verifyR2(row, gatewayUrl, token) {
  return gatewayRequest(gatewayUrl, token, "/marketplace/verify", {
    document_id: row.id,
    owner_id: row.user_id,
    storage_path: row.storage_path,
    version: row.storage_version
  });
}
function assertR2Row(before, after, source) {
  if (after.storage_provider !== "cloudflare_r2" || after.storage_bucket !== R2_BUCKET ||
      !after.storage_version || after.storage_etag !== after.storage_version) {
    throw new Error("R2_DATABASE_POINTER_INVALID");
  }
  assertBusinessMetadataUnchanged(before, after);
  if (source.digest !== sha256(source.bytes) || source.size !== source.bytes.byteLength) {
    throw new Error("SOURCE_HASH_INVALID");
  }
}
async function run() {
  const execute = process.argv.includes("--execute");
  const verifyOnly = process.argv.includes("--verify-only");
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (url !== "https://zdpeaxkormwjrgllwalq.supabase.co" || !key) {
    throw new Error("EXPECTED_PRODUCTION_SUPABASE_CONFIGURATION_REQUIRED");
  }
  const gatewayUrl = process.env.MARKETPLACE_KYC_GATEWAY_URL ?? "";
  const token = process.env.MARKETPLACE_KYC_SERVICE_TOKEN ?? "";
  if (execute && verifyOnly) throw new Error("SELECT_ONE_MIGRATION_MODE");
  if ((execute || verifyOnly) && (!gatewayUrl.startsWith("https://") || token.length < 43)) {
    throw new Error("PRIVATE_R2_GATEWAY_CONFIGURATION_REQUIRED");
  }
  const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: rows, error } = await admin.from("kyc_documents")
    .select(KYC_COLUMNS.join(","))
    .not("storage_path", "is", null)
    .order("created_at", { ascending: true })
    .limit(EXPECTED_INVENTORY + 1);
  if (error || !Array.isArray(rows)) throw new Error("REGISTERED_KYC_INVENTORY_UNAVAILABLE");
  const pending = selectRegisteredDocuments(rows);
  let scanner = null;
  let scanSource = null;
  let scanEngine = null;
  if (execute) {
    scanner = clamScanner();
    scanEngine = await scanner.preflight();
    const definitionsAge = Date.now() - Date.parse(scanEngine.definitions_at);
    if (!Number.isFinite(definitionsAge) || definitionsAge < -300000 || definitionsAge > 48 * 60 * 60 * 1000) {
      throw new Error("CLAMAV_DEFINITIONS_STALE");
    }
    scanSource = sourceFromEnv();
  }
  const report = [];
  for (const row of rows) {
    const entry = {
      document_id: row.id,
      document_type: row.document_type,
      validation_status: row.validation_status,
      initial_provider: row.storage_provider,
      final_provider: row.storage_provider,
      source_present: false,
      source_retention_verified: false,
      destination_verified: false,
      scan_verified: false,
      sha256: null,
      byte_length: null,
      outcome: "pending",
      error_code: null
    };
    try {
      const migrationAction = classifyMigrationRow(row, verifyOnly);
      if (migrationAction === "verify_r2" || migrationAction === "already_r2") {
        if (!verifyOnly) {
          entry.outcome = "r2_present_not_verified";
          report.push(entry);
          continue;
        }
        const destination = await gatewayRequest(gatewayUrl, token, "/marketplace/verify", {
          document_id: row.id,
          owner_id: row.user_id,
          storage_path: row.storage_path,
          version: row.storage_version
        });
        const { data: scanEvidence, error: scanError } = await admin.rpc("marketplace_kyc_document_scan_evidence", {
          p_document_id: row.id,
          p_object_id: row.id,
          p_version: row.storage_version
        });
        if (scanError) throw new Error("R2_SCAN_EVIDENCE_UNAVAILABLE");
        const verifiedReceipt = verifyR2PointerReceipt(destination, row);
        assertCleanScanEvidence(scanEvidence, row, verifiedReceipt.sha256, verifiedReceipt.byteLength);
        entry.sha256 = destination.sha256;
        entry.byte_length = verifiedReceipt.byteLength;
        entry.source_retention_verified = false;
        entry.destination_verified = true;
        entry.scan_verified = true;
        entry.outcome = "verified_r2_pointer";
        report.push(entry);
        continue;
      }

      const source = await readSource(admin, row);
      entry.source_present = true;
      entry.sha256 = source.digest;
      entry.byte_length = source.size;
      if (!execute) {
        entry.outcome = verifyOnly ? "not_migrated" : "dry_run_ready";
        report.push(entry);
        continue;
      }

      const receipt = await uploadToR2(row, source, gatewayUrl, token);
      if (receipt.path !== row.storage_path || receipt.storage_provider !== "cloudflare_r2" ||
          receipt.storage_bucket !== R2_BUCKET || !receipt.storage_version ||
          receipt.storage_etag !== receipt.storage_version || receipt.sha256 !== source.digest ||
          receipt.size !== source.size) {
        throw new Error("R2_UPLOAD_RECEIPT_MISMATCH");
      }
      const secondSource = await readSource(admin, row);
      if (secondSource.digest !== source.digest || secondSource.size !== source.size
        || secondSource.sourceObjectId !== source.sourceObjectId
        || secondSource.sourceVersion !== source.sourceVersion) {
        throw new Error("SOURCE_CHANGED_DURING_MIGRATION");
      }
      const verified = await gatewayRequest(gatewayUrl, token, "/marketplace/verify", {
        document_id: row.id, owner_id: row.user_id,
        storage_path: row.storage_path, version: receipt.storage_version
      });
      if (verified.verified !== true || verified.sha256 !== source.digest ||
          verified.byte_length !== source.size || verified.version !== receipt.storage_version) {
        throw new Error("R2_READBACK_VERIFICATION_FAILED");
      }
      const verdict = await scanner.scan(source.bytes);
      await scanSource.recordScan({
        id: row.id,
        bucket_id: R2_BUCKET,
        name: row.storage_path,
        version: receipt.storage_version,
        metadata: { size: source.size, sha256: source.digest, owner_id: row.user_id }
      }, source.digest, verdict, scanEngine);
      if (verdict !== "clean") {
        throw new Error(verdict === "infected" ? "R2_MALWARE_INFECTED" : "R2_MALWARE_SCAN_ERROR");
      }
      const { data: scanReady, error: scanReadyError } = await admin.rpc("marketplace_kyc_r2_scan_ready", {
        p_document_id: row.id,
        p_user_id: row.user_id,
        p_storage_path: row.storage_path,
        p_sha256: source.digest,
        p_byte_length: source.size,
        p_etag: receipt.storage_version
      });
      if (scanReadyError || scanReady !== true) throw new Error("R2_CLEAN_SCAN_NOT_ACCEPTED");
      const { data: committed, error: commitError } = await admin.rpc("marketplace_kyc_r2_commit_migration", {
        p_document_id: row.id,
        p_user_id: row.user_id,
        p_storage_path: row.storage_path,
        p_sha256: source.digest,
        p_byte_length: source.size,
        p_etag: receipt.storage_version
      });
      if (commitError || committed !== true) throw new Error("DATABASE_POINTER_COMMIT_FAILED");

      const { data: refreshed, error: rereadError } = await admin.from("kyc_documents")
        .select(KYC_COLUMNS.join(",")).eq("id", row.id).single();
      if (rereadError || !refreshed) throw new Error("DATABASE_POINTER_READBACK_FAILED");
      assertR2Row(row, refreshed, source);
      const scanEvidence = await admin.rpc("marketplace_kyc_document_scan_evidence", {
        p_document_id: refreshed.id,
        p_object_id: refreshed.id,
        p_version: refreshed.storage_version
      });
      if (scanEvidence.error) throw new Error("R2_SCAN_EVIDENCE_UNAVAILABLE");
      assertCleanScanEvidence(scanEvidence.data, refreshed, source.digest, source.size);
      entry.scan_verified = true;
      const destination = await verifyR2(refreshed, gatewayUrl, token);
      verifyR2Receipt(destination, refreshed, source.digest, source.size);
      const original = await readSource(admin, row);
      if (original.digest !== source.digest || original.size !== source.size
        || original.sourceObjectId !== source.sourceObjectId
        || original.sourceVersion !== source.sourceVersion) {
        throw new Error("SUPABASE_ORIGINAL_RETENTION_CHECK_FAILED");
      }
      entry.source_retention_verified = true;
      entry.final_provider = refreshed.storage_provider;
      entry.destination_verified = true;
      entry.outcome = "verified";
    } catch (error) {
      entry.outcome = "failed";
      entry.error_code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
        ? error.message : "MIGRATION_ITEM_FAILED";
    }
    report.push(entry);
  }
  const summary = {
    mode: execute ? "execute" : verifyOnly ? "verify-only" : "dry-run",
    registered_records: rows.length,
    supabase_records_at_start: pending.length,
    verified: report.filter((entry) => entry.outcome === "verified").length,
    dry_run_ready: report.filter((entry) => entry.outcome === "dry_run_ready").length,
    failed: report.filter((entry) => entry.outcome === "failed").length,
    not_migrated: report.filter((entry) => entry.outcome === "not_migrated").length,
    r2_present_not_verified: report.filter((entry) => entry.outcome === "r2_present_not_verified").length,
    source_objects_read: report.filter((entry) => entry.source_present).length,
    source_retention_verified: report.filter((entry) => entry.source_retention_verified).length,
    unreferenced_objects_selected: 0,
    records: report
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  if (summary.failed > 0) process.exitCode = 1;
  if (!execute && !verifyOnly) {
    process.stdout.write("No objects were uploaded or database references changed.\n");
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error) => {
    const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "MIGRATION_PREFLIGHT_FAILED";
    console.error(code);
    process.exitCode = 1;
  });
}
