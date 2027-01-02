import { randomUUID } from "node:crypto";
import { seal, unseal, digest, publicKeyId } from "./envelope.mjs";
import { extractKycDocument } from "./ocr.mjs";

const BUCKETS = new Set([
  "kyc-documents",
  "payslips",
  "payment-receipts",
  "riverbanc-marketplace-documents-primary",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const MOBILE_STATUSES = new Set(["pending", "clean", "infected", "error"]);

export async function runBackup({
  source,
  destination,
  scanner,
  publicKey,
  now = () => new Date(),
}) {
  const keyId = publicKeyId(publicKey); // Fail before reading any borrower data.
  const engine = await scanner.preflight();
  const age = now().getTime() - Date.parse(engine.definitions_at);
  if (!Number.isFinite(age) || age < -300000 || age > 48 * 3600000)
    throw Error("STALE_ANTIVIRUS_DEFINITIONS");
  const runId = randomUUID(),
    before = now().toISOString(),
    entries = [],
    seen = new Set();

  async function scanAndArchive(item, sourceKind) {
    const sourceKey = sourceKind + ":" + item.id;
    if (
      !BUCKETS.has(item.bucket_id) ||
      typeof item.id !== "string" ||
      !UUID.test(item.id) ||
      typeof item.version !== "string" ||
      !item.version ||
      item.version.length > 128 ||
      seen.has(sourceKey)
    ) {
      throw Error("SOURCE_SNAPSHOT_CHANGED");
    }

    let previousMobileStatus = null;
    if (sourceKind === "mobile_document") {
      const metadata = item.metadata ?? {};
      const ownerId = metadata.owner_id;
      const prefix = `quarantine/${ownerId}/`;
      const objectName = typeof item.name === "string" && item.name.startsWith(prefix)
        ? item.name.slice(prefix.length)
        : "";
      if (
        item.bucket_id !== "riverbanc-marketplace-documents-primary" ||
        item.source_kind !== "mobile_document" ||
        metadata.source_kind !== "mobile_document" ||
        metadata.document_id !== item.id ||
        !UUID.test(ownerId ?? "") ||
        !UUID.test(objectName) ||
        !Number.isSafeInteger(Number(metadata.size)) ||
        Number(metadata.size) < 1 ||
        Number(metadata.size) > 5 * 1024 * 1024 ||
        !SHA256.test(metadata.sha256 ?? "") ||
        !MOBILE_STATUSES.has(metadata.scan_status)
      ) {
        throw Error("MOBILE_SOURCE_METADATA_INVALID");
      }
      previousMobileStatus = metadata.scan_status;
    }

    seen.add(sourceKey);
    const bytes = await source.read(item);
    try {
      if (
        !bytes.length ||
        bytes.length > 10 * 1024 * 1024 ||
        bytes.length !== Number(item.metadata?.size)
      ) {
        throw Error("INVALID_SOURCE_SIZE");
      }
      const sha256 = digest(bytes);
      if (
        sourceKind === "mobile_document" &&
        sha256 !== item.metadata?.sha256
      ) {
        throw Error("MOBILE_SOURCE_INTEGRITY_FAILED");
      }

      // A scanned mobile version remains part of every encrypted backup.
      // Only pending records need a new verdict; the original database
      // recorder intentionally refuses verdict changes after registration.
      const needsScan = sourceKind !== "mobile_document" ||
        previousMobileStatus === "pending";
      const verdict = needsScan
        ? await scanner.scan(bytes)
        : previousMobileStatus;
      if (!["clean", "infected", "error"].includes(verdict))
        throw Error("INVALID_SCAN_VERDICT");
      if (needsScan) {
        // Service-only RPCs reject a different current object version.
        await source.recordScan(item, sha256, verdict, engine);
      }

      const objectId = randomUUID(),
        key = `${runId}/${objectId}.enc`;
      const encrypted = seal(bytes, publicKey, {
        kind: "object",
        run_id: runId,
        object_id: objectId,
      });
      await destination.put(key, encrypted);
      if (digest(await destination.get(key)) !== digest(encrypted))
        throw Error("BACKUP_READBACK_MISMATCH");
      entries.push({
        object_id: objectId,
        key,
        source: {
          bucket: item.bucket_id,
          path: item.name,
          id: item.id,
          version: item.version,
          ...(sourceKind === "mobile_document" ? { source_kind: sourceKind } : {}),
        },
        sha256,
        size: bytes.length,
        verdict,
        encrypted_sha256: digest(encrypted),
      });
    } finally {
      bytes.fill(0);
    }
  }

  // Existing Supabase Storage and Marketplace KYC source stream.
  let after = null;
  for (;;) {
    const items = await source.page(after, before);
    if (!Array.isArray(items) || items.length > 100)
      throw Error("INVALID_SOURCE_PAGE");
    if (!items.length) break;
    for (const item of items) {
      if (after !== null && item.id <= after)
        throw Error("SOURCE_SNAPSHOT_CHANGED");
      after = item.id;
      await scanAndArchive(item, "storage_object");
    }
    if (items.length < 100) break;
  }

  // Native mobile documents have their own UUID namespace and registry.
  // Keep this stream separate so UUID collisions cannot redirect a read or verdict.
  if (source.mobilePage) {
    if (typeof source.mobileObject !== "function")
      throw Error("MOBILE_SOURCE_LOOKUP_REQUIRED");
    let mobileAfter = null;
    for (;;) {
      const items = await source.mobilePage(mobileAfter, before);
      if (!Array.isArray(items) || items.length > 100)
        throw Error("INVALID_MOBILE_SOURCE_PAGE");
      if (!items.length) break;
      for (const listed of items) {
        if (
          listed.source_kind !== "mobile_document" ||
          (mobileAfter !== null && listed.id <= mobileAfter)
        ) {
          throw Error("MOBILE_SOURCE_SNAPSHOT_CHANGED");
        }
        mobileAfter = listed.id;
        const current = await source.mobileObject(listed.id, listed.version);
        if (
          !current ||
          current.id !== listed.id ||
          current.version !== listed.version ||
          current.name !== listed.name ||
          current.bucket_id !== listed.bucket_id ||
          current.metadata?.sha256 !== listed.metadata?.sha256 ||
          current.metadata?.owner_id !== listed.metadata?.owner_id ||
          current.metadata?.size !== listed.metadata?.size ||
          current.metadata?.scan_status !== listed.metadata?.scan_status ||
          current.source_kind !== "mobile_document"
        ) {
          throw Error("SOURCE_CHANGED");
        }
        await scanAndArchive(current, "mobile_document");
      }
      if (items.length < 100) break;
    }
  }

  if (!entries.length) throw Error("EMPTY_BACKUP");
  const manifest = {
    run_id: runId,
    created_at: before,
    key_id: keyId,
    engine,
    entries,
  };
  const manifestKey = `${runId}/manifest.enc`;
  const encrypted = seal(Buffer.from(JSON.stringify(manifest)), publicKey, {
    kind: "manifest",
    run_id: runId,
    object_id: "manifest",
  });
  await destination.put(manifestKey, encrypted);
  const sha256 = digest(encrypted);
  if (digest(await destination.get(manifestKey)) !== sha256)
    throw Error("BACKUP_READBACK_MISMATCH");
  return {
    run_id: runId,
    manifest_key: manifestKey,
    manifest_sha256: sha256,
    objects: entries.length,
    infected: entries.filter((x) => x.verdict === "infected").length,
    errors: entries.filter((x) => x.verdict === "error").length,
    encrypted_readback_verified: true,
    restore_verified: false,
  };
}


const KYC_DOCUMENT_TYPES = new Set([
  "NRC",
  "PAYSLIP",
  "BANK_STATEMENT",
  "INTRODUCTORY_LETTER",
  "GOV_ID",
]);

function normalizedIdentity(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function reviewExtraction(extraction, item) {
  const result = {
    ...extraction,
    fields: { ...extraction.fields },
    issues: [...extraction.issues],
  };
  const expected = item.metadata ?? {};
  const check = (actual, target, issue) => {
    if (
      actual !== null &&
      actual !== undefined &&
      actual !== "" &&
      target !== null &&
      target !== undefined &&
      target !== "" &&
      normalizedIdentity(actual) !== normalizedIdentity(target)
    ) {
      result.issues.push(issue);
      result.status = "review_required";
    }
  };
  if (result.fields.nrc_number) {
    check(result.fields.nrc_number, expected.expected_nrc_number, "NRC_NUMBER_MISMATCH");
  }
  if (result.fields.employee_number) {
    check(
      result.fields.employee_number,
      expected.expected_employee_number,
      "EMPLOYEE_NUMBER_MISMATCH",
    );
  }
  const extractedName = result.fields.full_name ?? result.fields.account_holder;
  if (extractedName) {
    check(extractedName, expected.expected_full_name, "NAME_MISMATCH");
  }
  if (result.fields.pay_period && expected.pay_period) {
    const actualPeriod = String(result.fields.pay_period).slice(0, 7);
    const expectedPeriod = String(expected.pay_period).slice(0, 7);
    if (actualPeriod !== expectedPeriod) {
      result.issues.push("PAY_PERIOD_MISMATCH");
      result.status = "review_required";
    }
  }
  result.issues = [...new Set(result.issues)];
  return result;
}

export async function runKycProcessing({
  source,
  scanner,
  userId,
  extract = extractKycDocument,
  now = () => new Date(),
}) {
  if (typeof userId !== "string" || !UUID.test(userId)) {
    throw Error("KYC_PROCESSING_USER_REQUIRED");
  }
  if (
    typeof source?.kycPage !== "function" ||
    typeof source?.read !== "function" ||
    typeof source?.recordScan !== "function" ||
    typeof source?.recordExtraction !== "function"
  ) {
    throw Error("KYC_PROCESSOR_SOURCE_REQUIRED");
  }

  const engine = await scanner.preflight();
  const age = now().getTime() - Date.parse(engine.definitions_at);
  if (!Number.isFinite(age) || age < -300000 || age > 48 * 3600000) {
    throw Error("STALE_ANTIVIRUS_DEFINITIONS");
  }

  const before = now().toISOString();
  const counts = {
    selected: 0,
    processed: 0,
    clean: 0,
    infected: 0,
    scan_errors: 0,
    extracted: 0,
    review_required: 0,
    unsupported: 0,
    failed: 0,
  };
  let after = null;
  for (;;) {
    const items = await source.kycPage(after, before, userId);
    if (!Array.isArray(items) || items.length > 100) {
      throw Error("INVALID_KYC_SOURCE_PAGE");
    }
    if (!items.length) break;

    for (const item of items) {
      if (
        typeof item?.id !== "string" ||
        !UUID.test(item.id) ||
        !(["kyc-documents", "riverbanc-marketplace-documents-primary"].includes(item.bucket_id)) ||
        typeof item.name !== "string" ||
        !UUID.test(item.metadata?.document_id ?? "") ||
        !UUID.test(item.metadata?.owner_id ?? "") ||
        !(
          (item.bucket_id === "kyc-documents" &&
            (!item.metadata?.storage_provider || item.metadata.storage_provider === "supabase")) ||
          (item.bucket_id === "riverbanc-marketplace-documents-primary" &&
            item.metadata?.storage_provider === "cloudflare_r2")
        ) ||
        !KYC_DOCUMENT_TYPES.has(item.metadata?.document_type) ||
        item.name.split("/").length !== 2 ||
        item.name.split("/")[0] !== item.metadata.owner_id ||
        item.name.split("/").some((part) => !part || part === "." || part === ".." || part.includes(String.fromCharCode(92))) ||
        typeof item.version !== "string" ||
        !item.version ||
        item.version.length > 128 ||
        !Number.isSafeInteger(Number(item.metadata?.size)) ||
        Number(item.metadata.size) < 1 ||
        Number(item.metadata.size) > 5 * 1024 * 1024 ||
        (after !== null && item.id <= after)
      ) {
        throw Error("KYC_SOURCE_SNAPSHOT_CHANGED");
      }
      after = item.id;
      counts.selected++;

      let bytes;
      let sha256;
      try {
        bytes = await source.read(item);
        if (!Buffer.isBuffer(bytes) || bytes.length < 1 ||
          bytes.length !== Number(item.metadata.size) ||
          bytes.length > 5 * 1024 * 1024) {
          throw Error("INVALID_KYC_SOURCE_SIZE");
        }
        sha256 = digest(bytes);

        let verdict;
        try {
          verdict = await scanner.scan(bytes);
        } catch {
          verdict = "error";
        }
        if (!["clean", "infected", "error"].includes(verdict)) {
          verdict = "error";
        }

        await source.recordScan(item, sha256, verdict, engine);
        let extraction;
        if (verdict === "infected") {
          extraction = {
            fields: {},
            confidence: 0,
            status: "infected",
            issues: ["MALWARE_DETECTED"],
            engine: engine.engine_version,
          };
          counts.infected++;
        } else if (verdict === "error") {
          extraction = {
            fields: {},
            confidence: 0,
            status: "scan_error",
            issues: ["MALWARE_SCAN_FAILED"],
            engine: engine.engine_version,
          };
          counts.scan_errors++;
        } else {
          counts.clean++;
          try {
            extraction = await extract(bytes, item);
            extraction = reviewExtraction(extraction, item);
          } catch {
            extraction = {
              fields: {},
              confidence: 0,
              status: "review_required",
              issues: ["OCR_PROCESSING_FAILED"],
              engine: "OCR_UNAVAILABLE",
            };
          }
        }

        await source.recordExtraction(item, sha256, extraction);
        counts.processed++;
        if (extraction.status === "extracted") counts.extracted++;
        else if (extraction.status === "unsupported") counts.unsupported++;
        else if (extraction.status === "review_required") counts.review_required++;
      } catch {
        counts.failed++;
        // Do not write synthetic scan or extraction evidence for a failed source.
        throw Error("KYC_DOCUMENT_PROCESSING_FAILED");
      } finally {
        bytes?.fill(0);
      }
    }

    if (items.length < 100) break;
  }

  return {
    processed_at: before,
    engine,
    ...counts,
    // An empty page is a successful no-op: the same one-shot may have been
    // queued solely to wake pending payslip-forensics jobs after KYC was scanned.
    processing_complete: counts.failed === 0 &&
      counts.infected === 0 &&
      counts.scan_errors === 0 &&
      counts.unsupported === 0,
  };
}

export async function verifyRestore({
  destination,
  privateKey,
  runId,
  manifestSha256,
}) {
  if (!/^[0-9a-f-]{36}$/.test(runId) || !/^[0-9a-f]{64}$/.test(manifestSha256))
    throw Error("TRUSTED_BACKUP_RECEIPT_REQUIRED");
  const encryptedManifest = await destination.get(`${runId}/manifest.enc`);
  if (digest(encryptedManifest) !== manifestSha256)
    throw Error("MANIFEST_INTEGRITY_FAILURE");
  const rawManifest = unseal(encryptedManifest, privateKey, {
    kind: "manifest",
    run_id: runId,
    object_id: "manifest",
  });
  let manifest;
  try {
    manifest = JSON.parse(rawManifest.toString("utf8"));
  } finally {
    rawManifest.fill(0);
  }
  if (
    manifest.run_id !== runId ||
    !Array.isArray(manifest.entries) ||
    !manifest.entries.length
  )
    throw Error("INVALID_MANIFEST");
  let verified = 0;
  for (const item of manifest.entries) {
    if (item.key !== `${runId}/${item.object_id}.enc`)
      throw Error("INVALID_BACKUP_OBJECT_KEY");
    const encrypted = await destination.get(item.key);
    if (digest(encrypted) !== item.encrypted_sha256)
      throw Error("BACKUP_INTEGRITY_FAILURE");
    const restored = unseal(encrypted, privateKey, {
      kind: "object",
      run_id: runId,
      object_id: item.object_id,
    });
    try {
      if (restored.length !== item.size || digest(restored) !== item.sha256)
        throw Error("RESTORE_HASH_MISMATCH");
      verified++;
    } finally {
      restored.fill(0);
    }
  }
  return { run_id: runId, verified_objects: verified, restore_verified: true };
}
