import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { createR2S3Store } from "./r2-s3.mjs";

const ACCOUNT = "4935df3da5f38d2176bf5c6e8bb0a42a";
const ACCESS = "test-access-key";
const SECRET = "test-secret-key";
const BUCKET = "riverbanc-marketplace-documents-primary";

function mockClient(handler) {
  const calls = [];
  return {
    calls,
    client: {
      async send(command) {
        calls.push(command);
        return handler(command);
      },
    },
  };
}

function headResponse(overrides = {}) {
  return {
    ETag: '"etag-123"',
    ContentLength: 3,
    ContentType: "text/plain",
    Metadata: { purpose: "healthcheck" },
    ...overrides,
  };
}

function makeStore(client) {
  return createR2S3Store({
    accountId: ACCOUNT,
    bucket: BUCKET,
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
    client,
  });
}

describe("R2 S3-compatible adapter", () => {
  it("uses the AWS SDK client for real requests instead of hand-signing HTTP", async () => {
    const { client, calls } = mockClient(command => {
      if (command.constructor.name === "HeadObjectCommand") return headResponse();
      throw new Error("UNEXPECTED_S3_COMMAND:" + command.constructor.name);
    });
    const store = createR2S3Store({
      accountId: ACCOUNT,
      bucket: BUCKET,
      accessKeyId: ACCESS,
      secretAccessKey: SECRET,
      client,
    });
    const result = await store.head("healthchecks/probe.txt");
    expect(result).toMatchObject({
      etag: "etag-123",
      size: 3,
      contentType: "text/plain",
      metadata: { purpose: "healthcheck" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].constructor.name).toBe("HeadObjectCommand");
    expect(calls[0].input).toMatchObject({
      Bucket: BUCKET,
      Key: "healthchecks/probe.txt",
    });
  });

  it("uses create-only PutObject with the supplied metadata", async () => {
    const { client, calls } = mockClient(command => {
      expect(command.constructor.name).toBe("PutObjectCommand");
      return { ETag: '"etag-123"' };
    });
    const store = makeStore(client);
    const result = await store.put(
      "owner-id/document.png",
      Buffer.from("abc"),
      { owner_id: "owner-id", sha256: "a".repeat(64) },
      "image/png",
      { ifNoneMatch: "*" },
    );
    expect(result.etag).toBe("etag-123");
    expect(calls[0].input).toMatchObject({
      Bucket: BUCKET,
      Key: "owner-id/document.png",
      ContentType: "image/png",
      CacheControl: "private, no-store",
      IfNoneMatch: "*",
      Metadata: { owner_id: "owner-id", sha256: "a".repeat(64) },
    });
    expect(Buffer.from(calls[0].input.Body)).toEqual(Buffer.from("abc"));
  });

  it("uses If-Match and rechecks the returned ETag before releasing bytes", async () => {
    const { client, calls } = mockClient(command => {
      if (command.constructor.name === "HeadObjectCommand") return headResponse();
      if (command.constructor.name === "GetObjectCommand") {
        return {
          ETag: '"etag-123"',
          Body: Readable.from([Buffer.from("abc")]),
        };
      }
      throw new Error("UNEXPECTED_S3_COMMAND:" + command.constructor.name);
    });
    const result = await makeStore(client).get("owner-id/file.png", 10, "etag-123");
    expect(Buffer.from(result.bytes)).toEqual(Buffer.from("abc"));
    expect(result.etag).toBe("etag-123");
    expect(calls.map(command => command.constructor.name)).toEqual([
      "HeadObjectCommand",
      "GetObjectCommand",
    ]);
    expect(calls[1].input.IfMatch).toBe('"etag-123"');
  });

  it("rejects keys that can escape the object prefix before issuing a request", async () => {
    const { client, calls } = mockClient(() => headResponse());
    const store = makeStore(client);
    await expect(store.head("../secret")).rejects.toThrow("R2_OBJECT_KEY_INVALID");
    expect(calls).toHaveLength(0);
  });

  it("pins writes to the intended EU marketplace bucket and HTTPS account endpoint", () => {
    expect(() => createR2S3Store({
      accountId: ACCOUNT,
      bucket: "riverbanc-marketplace-kyc-backup",
      accessKeyId: ACCESS,
      secretAccessKey: SECRET,
    })).toThrow("R2_S3_CONFIGURATION_REQUIRED");
    expect(() => createR2S3Store({
      accountId: ACCOUNT,
      bucket: BUCKET,
      accessKeyId: ACCESS,
      secretAccessKey: SECRET,
      endpoint: "http://example.com",
    })).toThrow("R2_S3_ENDPOINT_INVALID");
    expect(() => createR2S3Store({
      accountId: ACCOUNT,
      bucket: BUCKET,
      accessKeyId: ACCESS,
      secretAccessKey: SECRET,
      endpoint: "https://" + ACCOUNT + ".r2.cloudflarestorage.com",
    })).toThrow("R2_S3_ENDPOINT_INVALID");
  });

  it("surfaces conditional write collisions without overwriting existing objects", async () => {
    const { client } = mockClient(() => {
      const error = new Error("condition failed");
      error.name = "PreconditionFailed";
      error.$metadata = { httpStatusCode: 412 };
      throw error;
    });
    await expect(makeStore(client).put(
      "owner-id/file.png", Buffer.from("abc"), {}, "image/png", { ifNoneMatch: "*" },
    )).rejects.toMatchObject({ status: 412, code: "PreconditionFailed" });
  });

  it("rejects a GET response whose ETag differs from the pinned HEAD version", async () => {
    const { client, calls } = mockClient(command => {
      if (command.constructor.name === "HeadObjectCommand") return headResponse();
      return {
        ETag: '"etag-456"',
        Body: Readable.from([Buffer.from("abc")]),
      };
    });
    await expect(makeStore(client).get("owner-id/file.png", 10, "etag-123"))
      .rejects.toThrow("R2_S3_VERSION_MISMATCH");
    expect(calls).toHaveLength(2);
  });

  it("stops reading a response as soon as it exceeds the supplied byte limit", async () => {
    const { client } = mockClient(command => {
      if (command.constructor.name === "HeadObjectCommand") {
        return headResponse({ ContentLength: 3 });
      }
      return {
        ETag: '"etag-123"',
        Body: Readable.from([Buffer.from("abcd")]),
      };
    });
    await expect(makeStore(client).get("owner-id/file.png", 3))
      .rejects.toThrow("R2_S3_READ_SIZE_MISMATCH");
  });

  it("treats only a genuine missing object as an empty HEAD result", async () => {
    const { client } = mockClient(() => {
      const error = new Error("not found");
      error.name = "NotFound";
      error.$metadata = { httpStatusCode: 404 };
      throw error;
    });
    await expect(makeStore(client).head("healthchecks/missing.txt")).resolves.toBeNull();
  });

  it("does not disguise a missing bucket as a missing object", async () => {
    const { client } = mockClient(() => {
      const error = new Error("bucket missing");
      error.name = "NoSuchBucket";
      error.$metadata = { httpStatusCode: 404 };
      throw error;
    });
    await expect(makeStore(client).head("healthchecks/probe.txt"))
      .rejects.toMatchObject({ status: 404, code: "NoSuchBucket" });
  });

  it("deletes by exact bucket and key", async () => {
    const { client, calls } = mockClient(() => ({}));
    await makeStore(client).delete("healthchecks/disposable.txt");
    expect(calls[0].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[0].input).toMatchObject({
      Bucket: BUCKET,
      Key: "healthchecks/disposable.txt",
    });
  });
});
