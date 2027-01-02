import process from "node:process";
import { readFile, stat, lstat, unlink } from "node:fs/promises";
import { sourceFromEnv, destinationFromEnv, clamScanner } from "./adapters.mjs";
import { runBackup, verifyRestore, runKycProcessing } from "./worker.mjs";
import { writeForensicsDispatchMarker } from "./forensics-dispatch.mjs";
async function main() {
  const mode = process.argv[2];
  if (!["backup", "verify-restore", "process-kyc"].includes(mode))
    throw Error("MODE_REQUIRED");
  if (mode === "process-kyc") {
    const requestPath = "/run/riverbanc-kyc-dispatch/request.json";
    const metadata = await lstat(requestPath);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o022) !== 0) {
      throw Error("KYC_PROCESSING_REQUEST_INVALID");
    }
    const request = JSON.parse(await readFile(requestPath, "utf8"));
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      !request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).sort().join(",") !== "request_id,requested_at,user_id" ||
      !uuid.test(request.request_id ?? "") ||
      !uuid.test(request.user_id ?? "") ||
      typeof request.requested_at !== "string" ||
      !Number.isFinite(Date.parse(request.requested_at)) ||
      Date.parse(request.requested_at) > Date.now() + 300000 ||
      Date.now() - Date.parse(request.requested_at) > 24 * 60 * 60 * 1000
    ) {
      throw Error("KYC_PROCESSING_REQUEST_INVALID");
    }
    // Remove the one-shot marker before starting work so PathExists does not
    // continuously retrigger the service. A failed run can be queued again.
    await unlink(requestPath);
    const result = await runKycProcessing({
      source: sourceFromEnv(),
      scanner: clamScanner(),
      userId: request.user_id,
    });
    let forensicDispatch = null;
    if (result.processing_complete && !result.failed) {
      forensicDispatch = await writeForensicsDispatchMarker({
        requestId: request.request_id,
        userId: request.user_id,
      });
    }
    console.log(JSON.stringify({
      ...result,
      request_id: request.request_id,
      forensic_dispatch_accepted: forensicDispatch?.accepted === true,
    })); // Counts only; no borrower paths or document data.
    if (!result.processing_complete || result.failed || forensicDispatch?.accepted !== true) {
      process.exitCode = 2;
    }
    return;
  }
  const destination = await destinationFromEnv();
  if (mode === "backup") {
    if (!process.env.KYC_BACKUP_PUBLIC_KEY_FILE)
      throw Error("RECOVERY_PUBLIC_KEY_FILE_REQUIRED");
    const publicKey = await readFile(
      process.env.KYC_BACKUP_PUBLIC_KEY_FILE,
      "utf8",
    );
    const result = await runBackup({
      source: sourceFromEnv(),
      destination,
      scanner: clamScanner(),
      publicKey,
    });
    console.log(JSON.stringify(result)); // Opaque receipt only; no borrower paths.
    if (result.errors || result.infected) process.exitCode = 2;
  } else {
    const path = process.env.KYC_RECOVERY_PRIVATE_KEY_FILE;
    if (!path || ((await stat(path)).mode & 0o077) !== 0)
      throw Error("PROTECTED_RECOVERY_KEY_FILE_REQUIRED");
    const privateKey = {
      key: await readFile(path, "utf8"),
      passphrase: process.env.KYC_RECOVERY_KEY_PASSPHRASE,
    };
    const result = await verifyRestore({
      destination,
      privateKey,
      runId: process.env.KYC_BACKUP_RUN_ID,
      manifestSha256: process.env.KYC_BACKUP_MANIFEST_SHA256,
    });
    console.log(JSON.stringify(result));
  }
}
main().catch(() => {
  console.error(
    JSON.stringify({
      status: "failed",
      message:
        "Storage security operation failed. Check protected configuration, scanner health and backup permissions; no success is recorded.",
    }),
  );
  process.exitCode = 1;
});
