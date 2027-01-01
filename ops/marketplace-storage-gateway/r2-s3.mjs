import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";

function normalizeEtag(value) {
  return typeof value === "string"
    ? value.replace(/^W\//, "").replace(/^"+|"+$/g, "")
    : "";
}

function validKey(key) {
  return typeof key === "string" && key.length > 0 && key.length <= 1024
    && !key.startsWith("/") && !key.includes("\\")
    && !key.split("/").some(part => !part || part === "." || part === "..")
    && !/[\u0000-\u001f\u007f]/.test(key);
}

function statusOf(error) {
  return error?.$metadata?.httpStatusCode ?? error?.statusCode ?? error?.status ?? null;
}

function errorCode(error) {
  return error?.name ?? error?.Code ?? error?.code ?? null;
}

function isMissing(error) {
  return statusOf(error) === 404
    && ["NoSuchKey", "NotFound"].includes(errorCode(error));
}

function mappedError(error) {
  const status = statusOf(error);
  const code = errorCode(error);
  const mapped = new Error(
    status ? "R2_S3_HTTP_" + status : "R2_S3_OPERATION_FAILED",
  );
  if (status) mapped.status = status;
  if (code) mapped.code = code;
  return mapped;
}

async function readBoundedBody(body, maxBytes) {
  if (!body) throw new Error("R2_S3_BODY_MISSING");
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.byteLength;
      if (size > maxBytes) {
        body.destroy?.();
        throw new Error("R2_S3_READ_SIZE_MISMATCH");
      }
      chunks.push(bytes);
    }
  } catch (error) {
    for (const chunk of chunks) chunk.fill(0);
    throw error;
  }
  return Buffer.concat(chunks, size);
}

export function createR2S3Store({
  accountId,
  bucket,
  accessKeyId,
  secretAccessKey,
  endpoint = accountId ? "https://" + accountId + ".eu.r2.cloudflarestorage.com" : "",
  region = "auto",
  client: injectedClient,
} = {}) {
  if (!/^[0-9a-f]{32}$/i.test(accountId ?? "")
    || bucket !== "riverbanc-marketplace-documents-primary"
    || typeof accessKeyId !== "string" || !accessKeyId
    || typeof secretAccessKey !== "string" || !secretAccessKey) {
    throw new Error("R2_S3_CONFIGURATION_REQUIRED");
  }
  const base = new URL(endpoint);
  if (base.protocol !== "https:" || base.hostname !== accountId + ".eu.r2.cloudflarestorage.com"
    || base.pathname !== "/" || base.username || base.password || base.search || base.hash) {
    throw new Error("R2_S3_ENDPOINT_INVALID");
  }
  const client = injectedClient ?? new S3Client({
    endpoint: base.origin,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    maxAttempts: 2,
  });

  function targetKey(key) {
    if (!validKey(key)) throw new Error("R2_OBJECT_KEY_INVALID");
    return key;
  }

  return {
    async put(key, bytes, metadata, contentType, options = {}) {
      targetKey(key);
      for (const [name, value] of Object.entries(metadata ?? {})) {
        if (!/^[a-z0-9_-]{1,64}$/i.test(name)
          || typeof value !== "string" || value.length > 1024) {
          throw new Error("R2_METADATA_INVALID");
        }
      }
      try {
        const response = await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: Buffer.from(bytes),
          ContentType: contentType,
          CacheControl: options.cacheControl ?? "private, no-store",
          Metadata: metadata,
          ...(options.ifNoneMatch === "*" ? { IfNoneMatch: "*" } : {}),
          ...(options.ifMatch ? {
            IfMatch: '"' + normalizeEtag(options.ifMatch) + '"',
          } : {}),
        }));
        const etag = normalizeEtag(response.ETag);
        if (!etag) throw new Error("R2_S3_ETAG_MISSING");
        return { etag };
      } catch (error) {
        if (error?.message === "R2_S3_ETAG_MISSING") throw error;
        throw mappedError(error);
      }
    },

    async head(key) {
      targetKey(key);
      try {
        const response = await client.send(new HeadObjectCommand({
          Bucket: bucket,
          Key: key,
        }));
        return {
          etag: normalizeEtag(response.ETag),
          size: Number(response.ContentLength ?? 0),
          metadata: response.Metadata ?? {},
          contentType: response.ContentType ?? "",
        };
      } catch (error) {
        if (isMissing(error)) return null;
        throw mappedError(error);
      }
    },

    async get(key, maxBytes = 12 * 1024 * 1024, expectedEtag = null) {
      targetKey(key);
      const head = await this.head(key);
      if (!head || head.size < 1 || head.size > maxBytes) return null;
      const pinnedEtag = expectedEtag ? normalizeEtag(expectedEtag) : null;
      if (pinnedEtag && head.etag !== pinnedEtag) {
        throw new Error("R2_S3_VERSION_MISMATCH");
      }
      let response;
      let bytes;
      try {
        response = await client.send(new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(expectedEtag ? {
            IfMatch: '"' + normalizeEtag(expectedEtag) + '"',
          } : {}),
        }));
        bytes = await readBoundedBody(response.Body, maxBytes);
      } catch (error) {
        if (bytes) bytes.fill(0);
        if (statusOf(error) === 412 || errorCode(error) === "PreconditionFailed") {
          throw new Error("R2_S3_VERSION_MISMATCH");
        }
        if (error?.message === "R2_S3_READ_SIZE_MISMATCH"
          || error?.message === "R2_S3_BODY_MISSING") throw error;
        throw mappedError(error);
      }
      const responseEtag = normalizeEtag(response.ETag);
      if (responseEtag !== head.etag || (pinnedEtag && responseEtag !== pinnedEtag)) {
        bytes.fill(0);
        throw new Error("R2_S3_VERSION_MISMATCH");
      }
      if (bytes.byteLength !== head.size || bytes.byteLength > maxBytes) {
        bytes.fill(0);
        throw new Error("R2_S3_READ_SIZE_MISMATCH");
      }
      return { ...head, bytes: new Uint8Array(bytes) };
    },

    async delete(key) {
      targetKey(key);
      try {
        await client.send(new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
        }));
      } catch (error) {
        throw mappedError(error);
      }
    },
  };
}
