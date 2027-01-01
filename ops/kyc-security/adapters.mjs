import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createR2S3Store } from "../marketplace-storage-gateway/r2-s3.mjs";
import { digest } from "./envelope.mjs";

const run = promisify(execFile);
export const PROJECT_URL = "https://zdpeaxkormwjrgllwalq.supabase.co";

export async function boundedBytes(body, limit = 32 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) {
      body.destroy?.();
      throw Error("RESPONSE_TOO_LARGE");
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function documentR2FromEnv(env) {
  if (
    env.KYC_DOCUMENT_R2_ACCOUNT_ID !== "4935df3da5f38d2176bf5c6e8bb0a42a" ||
    env.KYC_DOCUMENT_R2_BUCKET !== "riverbanc-marketplace-documents-primary" ||
    !env.KYC_DOCUMENT_R2_ACCESS_KEY_ID ||
    !env.KYC_DOCUMENT_R2_SECRET_ACCESS_KEY
  ) {
    throw Error("DOCUMENT_R2_READ_CONFIGURATION_REQUIRED");
  }
  return createR2S3Store({
    accountId: env.KYC_DOCUMENT_R2_ACCOUNT_ID,
    bucket: env.KYC_DOCUMENT_R2_BUCKET,
    accessKeyId: env.KYC_DOCUMENT_R2_ACCESS_KEY_ID,
    secretAccessKey: env.KYC_DOCUMENT_R2_SECRET_ACCESS_KEY,
  });
}

export function sourceFromEnv(
  env = process.env,
  request = fetch,
  injectedDocumentStore = null,
) {
  const key = env.MARKETPLACE_KYC_WORKER_TOKEN ?? env.MARKETPLACE_STORAGE_WORKER_TOKEN;
  if (!key || !/^[A-Za-z0-9_-]{43,128}$/.test(key))
    throw Error("MARKETPLACE_WORKER_TOKEN_REQUIRED");
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  const call = async (args) => {
    const response = await request(
      `${PROJECT_URL}/functions/v1/marketplace-storage-worker`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(30000),
        cache: "no-store",
        redirect: "error",
      },
    );
    if (!response.ok) throw Error("SOURCE_RPC_FAILED");
    return response;
  };
  let documentStore = injectedDocumentStore;
  const r2Store = () => {
    if (!documentStore) documentStore = documentR2FromEnv(env);
    return documentStore;
  };

  return {
    page: async (after, before) =>
      (await call({ action: "page", after, before })).json(),
    kycPage: async (after, before, userId) =>
      (await call({ action: "kyc-page", after, before, user_id: userId })).json(),
    mobilePage: async (after, before) =>
      (await call({ action: "mobile-page", after, before })).json(),
    mobileObject: async (id, version) =>
      (await call({ action: "mobile-object", id, version })).json(),
    async read(item) {
      if (
        !["kyc-documents", "payslips", "payment-receipts", "riverbanc-marketplace-documents-primary"].includes(
          item.bucket_id,
        ) ||
        typeof item.name !== "string" ||
        item.name
          .split("/")
          .some((x) => !x || x === "." || x === ".." || x.includes("\\"))
      )
        throw Error("INVALID_SOURCE_PATH");

      if (item.bucket_id === "riverbanc-marketplace-documents-primary") {
        const ownerId = item.metadata?.owner_id;
        const expectedSha = item.metadata?.sha256;
        const expectedSize = Number(item.metadata?.size);
        if (
          typeof ownerId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId) ||
          typeof expectedSha !== "string" ||
          !/^[0-9a-f]{64}$/.test(expectedSha) ||
          !Number.isSafeInteger(expectedSize) ||
          expectedSize < 1 ||
          expectedSize > 10 * 1024 * 1024 ||
          typeof item.version !== "string" ||
          !item.version ||
          item.version.length > 128
        ) {
          throw Error("R2_SOURCE_METADATA_INVALID");
        }
        const result = await r2Store().get(item.name, 10 * 1024 * 1024, item.version);
        if (!result) throw Error("R2_SOURCE_UNAVAILABLE");
        const actualSha = digest(Buffer.from(result.bytes));
        if (
          result.etag !== item.version ||
          result.size !== expectedSize ||
          result.bytes.byteLength !== expectedSize ||
          result.metadata?.owner_id !== ownerId ||
          result.metadata?.sha256 !== expectedSha ||
          actualSha !== expectedSha
        ) {
          result.bytes.fill(0);
          throw Error("R2_SOURCE_INTEGRITY_FAILED");
        }
        const bytes = Buffer.from(result.bytes);
        result.bytes.fill(0);
        return bytes;
      }

      const response = await call({
        action: "read",
        id: item.id,
        version: item.version,
      });
      if (!response.body) throw Error("SOURCE_READ_FAILED");
      return boundedBytes(response.body, 10 * 1024 * 1024);
    },
    recordScan: async (item, sha, verdict, engine) => {
      const mobile = item.source_kind === "mobile_document" ||
        item.metadata?.source_kind === "mobile_document";
      await call({
        action: mobile ? "mobile-scan" : "scan",
        id: item.id,
        version: item.version,
        sha256: sha,
        verdict,
        engine: engine.engine_version,
        definitions_at: engine.definitions_at,
      });
    },
    recordExtraction: async (item, sha, extraction) => {
      await call({
        action: "extract",
        id: item.id,
        version: item.version,
        document_id: item.metadata?.document_id,
        storage_object_id: item.id,
        object_version: item.version,
        sha256: sha,
        fields: extraction.fields,
        confidence: extraction.confidence,
        status: extraction.status,
        issues: extraction.issues,
        engine: extraction.engine,
      });
    },
  };
}

export async function destinationFromEnv(env = process.env) {
  for (const key of [
    "KYC_BACKUP_S3_ENDPOINT",
    "KYC_BACKUP_BUCKET",
    "KYC_BACKUP_ACCESS_KEY_ID",
    "KYC_BACKUP_SECRET_ACCESS_KEY",
  ])
    if (!env[key]) throw Error("BACKUP_CONFIGURATION_REQUIRED");
  const endpoint = new URL(env.KYC_BACKUP_S3_ENDPOINT);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== "/"
  )
    throw Error("PRIVATE_HTTPS_BACKUP_ENDPOINT_REQUIRED");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.KYC_BACKUP_BUCKET))
    throw Error("INVALID_BACKUP_BUCKET");
  const { S3Client, PutObjectCommand, GetObjectCommand } =
    await import("@aws-sdk/client-s3");
  const client = new S3Client({
    endpoint: endpoint.origin,
    region: env.KYC_BACKUP_REGION || "auto",
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.KYC_BACKUP_ACCESS_KEY_ID,
      secretAccessKey: env.KYC_BACKUP_SECRET_ACCESS_KEY,
    },
    maxAttempts: 3,
  });
  const Bucket = env.KYC_BACKUP_BUCKET;
  const validate = (key) => {
    if (!/^[0-9a-f-]{36}\/(?:[0-9a-f-]{36}|manifest)\.enc$/.test(key))
      throw Error("INVALID_BACKUP_KEY");
  };
  return {
    async put(Key, Body) {
      validate(Key);
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body,
          ContentType: "application/octet-stream",
          CacheControl: "no-store",
          IfNoneMatch: "*",
        }),
      );
    },
    async get(Key) {
      validate(Key);
      const response = await client.send(new GetObjectCommand({ Bucket, Key }));
      return boundedBytes(response.Body);
    },
  };
}

export function clamScanner(env = process.env) {
  const args = env.CLAMAV_DATABASE_DIR
    ? ["--database", env.CLAMAV_DATABASE_DIR]
    : [];
  const options = {
    timeout: 60000,
    maxBuffer: 65536,
    env: { ...env, TZ: "UTC" },
  };
  return {
    async preflight() {
      const { stdout } = await run("clamscan", [...args, "--version"], options);
      const parts = stdout.trim().split("/");
      const date = Date.parse(parts.slice(2).join("/") + " UTC");
      if (parts.length < 3 || !Number.isFinite(date))
        throw Error("CLAMAV_DEFINITIONS_UNAVAILABLE");
      // Standard harmless antivirus test signature; never a customer document.
      const probe = Buffer.from(
        "WDVPIVAlQEFQWzRcUFpYNTQoUF4pN0NDKTd9JEVJQ0FSLVNUQU5EQVJELUFOVElWSVJVUy1URVNULUZJTEUhJEgrSCo=",
        "base64",
      );
      if (
        (await this.scan(Buffer.from("Riverbanc benign scanner self-test"))) !==
          "clean" ||
        (await this.scan(probe)) !== "infected"
      )
        throw Error("ANTIVIRUS_SELF_TEST_FAILED");
      return {
        engine_version: parts.slice(0, 2).join("/"),
        definitions_at: new Date(date).toISOString(),
      };
    },
    async scan(bytes) {
      const directory = await mkdtemp(join(tmpdir(), "riverbanc-kyc-"));
      await chmod(directory, 0o700);
      try {
        const file = join(directory, "evidence.bin");
        await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
        try {
          await run(
            "clamscan",
            [
              ...args,
              "--no-summary",
              "--stdout",
              "--max-filesize=10M",
              "--max-scansize=20M",
              "--max-recursion=8",
              "--alert-exceeds-max=yes",
              "--alert-encrypted=yes",
              file,
            ],
            options,
          );
          return "clean";
        } catch (error) {
          if (error.code === 1) return "infected";
          return "error";
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
