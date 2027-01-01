const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGINS = new Set([
  "https://riverbanc.co.zm",
  "https://www.riverbanc.co.zm",
  "https://riverbanc-tech-git-main-riverbank1.vercel.app",
  "https://riverbanc-tech-riverbank1.vercel.app",
]);

function response(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(origin ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST,OPTIONS",
        "Access-Control-Allow-Headers": "authorization,apikey,x-client-info,content-type",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
      } : {}),
    },
  });
}

async function readJson(request) {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > 4096)) {
    throw new Error("BODY_TOO_LARGE");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error("BODY_REQUIRED");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) throw new Error("BODY_TOO_LARGE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_BODY");
  return parsed;
}

export function createKycProcessingTrigger({
  supabaseUrl,
  publicKey,
  gatewayUrl,
  serviceToken,
  createClient,
  fetcher = fetch,
}) {
  let target;
  try { target = new URL(gatewayUrl); } catch { throw new Error("GATEWAY_CONFIGURATION_INVALID"); }
  if (
    target.protocol !== "https:" || target.pathname !== "/" || target.search || target.hash ||
    target.username || target.password ||
    typeof serviceToken !== "string" || serviceToken.length < 43 || serviceToken.length > 128 ||
    typeof publicKey !== "string" || !publicKey
  ) throw new Error("KYC_TRIGGER_CONFIGURATION_INVALID");

  return async (request) => {
    const origin = request.headers.get("origin");
    if (origin && !ORIGINS.has(origin)) return response({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.method === "OPTIONS") return new Response(null, {
      status: 204,
      headers: origin ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST,OPTIONS",
        "Access-Control-Allow-Headers": "authorization,apikey,x-client-info,content-type",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
      } : {},
    });
    if (request.method !== "POST") return response({ error: "POST_REQUIRED" }, 405, origin);
    if ((request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
      return response({ error: "JSON_REQUIRED" }, 415, origin);
    }
    const authorization = request.headers.get("authorization") ?? "";
    const match = authorization.match(/^Bearer ([A-Za-z0-9._~-]{20,4096})$/);
    if (!match) return response({ error: "AUTH_REQUIRED" }, 401, origin);

    let body;
    try { body = await readJson(request); }
    catch (error) {
      return response({ error: error?.message === "BODY_TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_REQUEST" },
        error?.message === "BODY_TOO_LARGE" ? 413 : 400, origin);
    }
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "user_id") || !UUID.test(body.user_id ?? "")) {
      return response({ error: "INVALID_REQUEST" }, 400, origin);
    }

    try {
      const caller = createClient(supabaseUrl, publicKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: authorization } },
      });
      const { data: userData, error: userError } = await caller.auth.getUser(match[1]);
      if (userError || !userData?.user?.id) return response({ error: "AUTH_REQUIRED" }, 401, origin);
      const { data: authorized, error: authorizationError } = await caller.rpc(
        "authorize_marketplace_kyc_processing", { p_user_id: body.user_id },
      );
      if (authorizationError || authorized !== true) return response({ error: "COMPLIANCE_MFA_REQUIRED" }, 403, origin);
    } catch {
      return response({ error: "AUTHORIZATION_UNAVAILABLE" }, 503, origin);
    }

    try {
      const dispatched = await fetcher(new URL("/marketplace/process-kyc", target), {
        method: "POST",
        headers: {
          Authorization: "Bearer " + serviceToken,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        body: JSON.stringify({ user_id: body.user_id }),
        signal: AbortSignal.timeout(10000),
        redirect: "error",
        cache: "no-store",
      });
      if (dispatched.status === 409) return response({ error: "PROCESSING_ALREADY_QUEUED" }, 409, origin);
      if (dispatched.status !== 202) return response({ error: "PROCESSING_DISPATCH_UNAVAILABLE" }, 503, origin);
      const result = await dispatched.json();
      if (result?.accepted !== true || !UUID.test(result.request_id ?? "")) {
        return response({ error: "INVALID_DISPATCH_RESPONSE" }, 503, origin);
      }
      return response({ accepted: true, request_id: result.request_id }, 202, origin);
    } catch {
      return response({ error: "PROCESSING_DISPATCH_UNAVAILABLE" }, 503, origin);
    }
  };
}
