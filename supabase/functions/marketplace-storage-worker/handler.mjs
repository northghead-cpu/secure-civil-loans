import { timingSafeEqual } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const tokenHash = async (token) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
async function sameToken(a, b) {
  return timingSafeEqual(await tokenHash(a), await tokenHash(b));
}
async function sameTokenHash(a, expectedHex) {
  const supplied = await tokenHash(a);
  const expected = Uint8Array.from(
    expectedHex.match(/.{2}/g).map((part) => Number.parseInt(part, 16)),
  );
  if (supplied.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < supplied.length; i++) difference |= supplied[i] ^ expected[i];
  return difference === 0;
}
function containsRawText(value) {
  if (Array.isArray(value)) return value.some(containsRawText);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    /^(raw_text|ocr_text|extracted_text|document_text|full_text|text|content)$/i.test(key) ||
    containsRawText(child)
  );
}
function validVersion(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}
function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function makeHandler({
  token,
  tokenHash: configuredTokenHash,
  page,
  kycPage,
  object,
  read,
  record,
  recordExtraction,
  mobilePage,
  mobileObject,
  recordMobile,
}) {
  return async (req) => {
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, private",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    };
    const fail = (status, code) =>
      new Response(JSON.stringify({ error: code }), { status, headers });

    const legacyTokenConfigured = typeof token === "string" &&
      /^[A-Za-z0-9_-]{43,128}$/.test(token);
    const digestConfigured = typeof configuredTokenHash === "string" &&
      SHA256.test(configuredTokenHash);
    if (!legacyTokenConfigured && !digestConfigured)
      return fail(503, "WORKER_NOT_CONFIGURED");
    if (req.headers.get("origin")) return fail(403, "SERVER_WORKER_ONLY");
    if (req.method !== "POST") return fail(405, "POST_REQUIRED");
    const supplied = req.headers
      .get("authorization")
      ?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/)?.[1];
    const authorized = Boolean(supplied) && (
      (legacyTokenConfigured && await sameToken(supplied, token)) ||
      (digestConfigured && await sameTokenHash(supplied, configuredTokenHash))
    );
    if (!authorized) return fail(401, "AUTH_REQUIRED");
    if (req.headers.get("content-type")?.split(";")[0] !== "application/json")
      return fail(415, "JSON_REQUIRED");

    try {
      const reader = req.body?.getReader();
      if (!reader) return fail(400, "INVALID_REQUEST");
      let size = 0;
      const chunks = [];
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("BODY_TIMEOUT")), 5000);
      });
      try {
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), deadline]);
          if (done) break;
          size += value.length;
          if (size > 4096) return fail(413, "REQUEST_TOO_LARGE");
          chunks.push(value);
        }
      } finally {
        clearTimeout(timer);
        await reader.cancel().catch(() => {});
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const body = JSON.parse(new TextDecoder().decode(bytes));

      if (
        body.action === "page" ||
        body.action === "kyc-page" ||
        body.action === "mobile-page"
      ) {
        if (
          (body.after !== null && !UUID.test(body.after ?? "")) ||
          !validTimestamp(body.before) ||
          (body.action === "kyc-page" && !UUID.test(body.user_id ?? ""))
        ) {
          return fail(400, "INVALID_REQUEST");
        }
        const callback = body.action === "page"
          ? page
          : body.action === "kyc-page"
          ? kycPage
          : mobilePage;
        if (typeof callback !== "function")
          return fail(503, "SOURCE_NOT_CONFIGURED");
        const result = body.action === "kyc-page"
          ? await callback(body.after, body.before, body.user_id)
          : await callback(body.after, body.before);
        return new Response(JSON.stringify(result), { headers });
      }

      if (body.action === "mobile-object") {
        if (!UUID.test(body.id ?? "") || !validVersion(body.version))
          return fail(400, "INVALID_REQUEST");
        if (typeof mobileObject !== "function")
          return fail(503, "SOURCE_NOT_CONFIGURED");
        const current = await mobileObject(body.id, body.version);
        if (
          !current ||
          current.id !== body.id ||
          current.version !== body.version ||
          current.source_kind !== "mobile_document"
        ) {
          return fail(409, "SOURCE_CHANGED");
        }
        return new Response(JSON.stringify(current), { headers });
      }

      if (
        !UUID.test(body.id ?? "") ||
        !validVersion(body.version)
      ) {
        return fail(400, "INVALID_REQUEST");
      }

      if (body.action === "read") {
        const current = await object(body.id);
        if (!current || current.version !== body.version)
          return fail(409, "SOURCE_CHANGED");
        const data = await read(current);
        if (
          !data.length ||
          data.length > 10 * 1024 * 1024 ||
          data.length !== Number(current.metadata?.size)
        )
          return fail(409, "INVALID_SOURCE_SIZE");
        const latest = await object(body.id);
        if (!latest || latest.version !== body.version)
          return fail(409, "SOURCE_CHANGED");
        return new Response(data, {
          headers: { ...headers, "Content-Type": "application/octet-stream" },
        });
      }

      if (body.action === "scan") {
        if (
          !SHA256.test(body.sha256 ?? "") ||
          !["clean", "infected", "error"].includes(body.verdict) ||
          typeof body.engine !== "string" ||
          body.engine.length < 5 ||
          body.engine.length > 160 ||
          !validTimestamp(body.definitions_at)
        ) return fail(400, "INVALID_SCAN_EVIDENCE");
        await record(body);
        return new Response("null", { headers });
      }

      if (body.action === "extract") {
        if (
          !UUID.test(body.document_id ?? "") ||
          !UUID.test(body.storage_object_id ?? "") ||
          body.storage_object_id !== body.id ||
          body.object_version !== body.version ||
          !validVersion(body.object_version) ||
          !SHA256.test(body.sha256 ?? "") ||
          typeof body.fields !== "object" ||
          body.fields === null ||
          Array.isArray(body.fields) ||
          containsRawText(body.fields) ||
          new TextEncoder().encode(JSON.stringify(body.fields)).length > 12000 ||
          !Number.isFinite(body.confidence) ||
          body.confidence < 0 ||
          body.confidence > 100 ||
          !["extracted", "review_required", "infected", "scan_error", "unsupported"].includes(body.status) ||
          !Array.isArray(body.issues) ||
          body.issues.length > 40 ||
          body.issues.some((issue) => typeof issue !== "string" || issue.length > 240) ||
          typeof body.engine !== "string" ||
          body.engine.length < 5 ||
          body.engine.length > 160
        ) return fail(400, "INVALID_EXTRACTION_RESULT");
        if (typeof recordExtraction !== "function")
          return fail(503, "EXTRACTION_NOT_CONFIGURED");
        await recordExtraction(body);
        return new Response("null", { headers });
      }

      if (body.action === "mobile-scan") {
        if (
          !SHA256.test(body.sha256 ?? "") ||
          !["clean", "infected", "error"].includes(body.verdict) ||
          typeof body.engine !== "string" ||
          body.engine.length < 5 ||
          body.engine.length > 160 ||
          !validTimestamp(body.definitions_at)
        ) {
          return fail(400, "INVALID_SCAN_EVIDENCE");
        }
        if (typeof recordMobile !== "function")
          return fail(503, "SCANNER_NOT_CONFIGURED");
        await recordMobile(body);
        return new Response("null", { headers });
      }

      return fail(400, "INVALID_REQUEST");
    } catch {
      return fail(503, "WORKER_OPERATION_FAILED");
    }
  };
}
