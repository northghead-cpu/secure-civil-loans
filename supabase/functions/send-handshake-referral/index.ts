import { requirePrivilegedMfa } from "../_shared/privileged-auth.ts";
import { RequestError, readBoundedText, requireJson, parseObject, handshakeTarget, enforceRateLimit } from "./security.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
const ALLOWED_RIVERBANC_ORIGINS = new Set([
  "https://riverbanc.co.zm",
  "https://www.riverbanc.co.zm",
  "https://riverbanc-tech-git-main-riverbank1.vercel.app",
  "https://riverbanc-tech-riverbank1.vercel.app",
  "https://secure-civil-loans.vercel.app",
  "https://riverbanc-tech-l8vpknneo-riverbank1.vercel.app",
]);

function corsHeadersFor(req: Request, methods: string): Record<string, string> {
  const origin = req.headers.get("origin");
  return {
    ...(origin && ALLOWED_RIVERBANC_ORIGINS.has(origin)
      ? { "Access-Control-Allow-Origin": origin }
      : {}),
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-request-id, x-riverbanc-api-version",
    "Access-Control-Allow-Methods": methods,
    "Vary": "Origin",
  };
}



function json(status: number, body: Record<string, unknown>, cors: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Riverbanc-API-Version": "1", ...(status === 429 ? { "Retry-After": "60" } : {}), ...(status === 405 ? { "Allow": "POST" } : {}) },
  });
}

function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(timestamp: string, body: string, secret: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(timestamp + "." + body),
  ));
}

Deno.serve(async (req: Request) => {
  const requestId = crypto.randomUUID();
  const cors = { ...corsHeadersFor(req, "POST"), "X-Request-ID": requestId };
  try {
  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_RIVERBANC_ORIGINS.has(origin)) return json(403, { error: "ORIGIN_NOT_ALLOWED" }, cors);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "METHOD_NOT_ALLOWED" }, cors);

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return json(401, { error: "UNAUTHORIZED" }, cors);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const publishableKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const handshakeUrl = Deno.env.get("HANDSHAKE_API_URL");
  const hmacSecret = Deno.env.get("RIVERBANC_HANDSHAKE_HMAC_SECRET");
  const tenantMapRaw = Deno.env.get("RIVERBANC_HANDSHAKE_TENANT_MAP");

  if (!supabaseUrl || !publishableKey || !serviceRoleKey || !handshakeUrl ||
      !hmacSecret || hmacSecret.length < 32 || !tenantMapRaw) {
    console.error("[send-handshake-referral] server configuration incomplete");
    return json(503, { error: "HANDSHAKE_INTEGRATION_NOT_CONFIGURED" }, cors);
  }

  let tenantMap: Record<string, string>;
  try {
    const parsed: unknown = JSON.parse(tenantMapRaw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid map");
    tenantMap = parsed as Record<string, string>;
  } catch {
    console.error("[send-handshake-referral] tenant map is invalid JSON");
    return json(503, { error: "HANDSHAKE_INTEGRATION_NOT_CONFIGURED" }, cors);
  }

  requireJson(req);
  const input = parseObject(await readBoundedText(req, 4096), ["handoff_id"]);
  const handoffId = (input as Record<string, unknown>).handoff_id;
  if (typeof handoffId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(handoffId)) {
    return json(400, { error: "INVALID_HANDOFF_ID" }, cors);
  }

  const asUser = createClient(supabaseUrl, publishableKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const authorization = await requirePrivilegedMfa({
    auth: asUser.auth,
    accountForUser: async (id) => {
      const { data, error } = await asUser.from("profiles")
        .select("account_status").eq("user_id", id).maybeSingle();
      return { data, error };
    },
    rolesForUser: async (id) => {
      const { data, error } = await asUser.from("user_roles").select("role")
        .eq("user_id", id).in("role", ["admin", "data_entry_team", "super_admin", "compliance_team", "super_user"]);
      return { data: data as { role: string }[] | null, error };
    },
  }, authHeader, ["admin", "data_entry_team", "super_admin"]);
  if (authorization.status) {
    console.warn(JSON.stringify({ event: "referral.access_denied", request_id: requestId, code: authorization.code }));
    return json(authorization.status, { error: authorization.code }, cors);
  }
  const authData = { user: { id: authorization.userId } };

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Only explicitly privileged Riverbanc staff may initiate/retry transfers.
  const { data: roleRows, error: roleError } = await admin
    .from("user_roles")
    .select("role")
    .eq("user_id", authData.user.id)
    .in("role", ["admin", "data_entry_team", "super_admin"]);
  if (roleError) {
    console.error("[send-handshake-referral] role lookup failed", roleError.code ?? "UNKNOWN");
    return json(500, { error: "ROLE_LOOKUP_FAILED" }, cors);
  }
  if (!roleRows?.length) {
    console.warn(JSON.stringify({ event: "referral.access_denied", request_id: requestId, actor_id: authData.user.id }));
    return json(403, { error: "PRIVILEGED_ROLE_REQUIRED" }, cors);
  }
  await enforceRateLimit(admin, "sender_user", authData.user.id);
  await enforceRateLimit(admin, "sender_global", "all");
  const { data: handoff, error: handoffError } = await admin
    .from("application_handoffs")
    .select("id,user_id,lender_name,requested_amount,term_months,authorization_version,authorized_at,authorization_signature,status,handshake_transfer_status")
    .eq("id", handoffId)
    .maybeSingle();

  if (handoffError) {
    console.error("[send-handshake-referral] failed to load handoff", handoffError.code ?? "UNKNOWN");
    return json(500, { error: "HANDOFF_LOOKUP_FAILED" }, cors);
  }
  if (!handoff) return json(404, { error: "HANDOFF_NOT_FOUND" }, cors);

  // Lender submission is permitted only after an independent KYC clearance.
  const { data: applicantProfile, error: applicantProfileError } = await admin
    .from("profiles")
    .select("kyc_status")
    .eq("user_id", handoff.user_id)
    .maybeSingle();
  if (applicantProfileError) {
    console.error("[send-handshake-referral] failed to verify applicant clearance", applicantProfileError.code ?? "UNKNOWN");
    return json(500, { error: "KYC_CLEARANCE_LOOKUP_FAILED" }, cors);
  }
  if (!applicantProfile || !["COMPLETED", "VERIFIED"].includes(String(applicantProfile.kyc_status ?? "").toUpperCase())) {
    return json(409, { error: "COMPLIANCE_CLEARANCE_REQUIRED" }, cors);
  }
  if (!["authorized", "preparing", "sent_to_lender"].includes(handoff.status) || !handoff.authorized_at ||
      !handoff.authorization_signature || !handoff.authorization_version) {
    return json(409, { error: "HANDOFF_NOT_AUTHORIZED" }, cors);
  }
  if (typeof handoff.requested_amount !== "number" || !Number.isFinite(handoff.requested_amount) || handoff.requested_amount <= 0 || handoff.requested_amount > 100000000) {
    return json(409, { error: "HANDOFF_AMOUNT_INVALID" }, cors);
  }

  const reference = `RBH-${handoff.id}`;
  if (handoff.handshake_transfer_status === "accepted") {
    return json(200, {
      accepted: true,
      already_accepted: true,
      handoff_id: handoff.id,
      handshake_reference: reference,
      handshake_status: "queued",
      riverbanc_status: handoff.status,
    }, cors);
  }

  const tenantShortName = Object.hasOwn(tenantMap, handoff.lender_name) ? tenantMap[handoff.lender_name] : undefined;
  if (typeof tenantShortName !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(tenantShortName)) {
    console.error("[send-handshake-referral] no tenant mapping for selected lender");
    await admin.from("application_handoffs")
      .update({ handshake_transfer_last_error: "LENDER_TENANT_NOT_CONFIGURED" })
      .eq("id", handoff.id);
    return json(409, { error: "LENDER_TENANT_NOT_CONFIGURED" }, cors);
  }

  // Transfer only a reference, the selected amount, and the employer name if the user
  // explicitly authorized the lender handoff. Do not transfer NRC, TPIN, salary,
  // bank details, KYC files, payslips, or underwriting documents through this endpoint.
  const payload = {
    event_id: handoff.id,
    tenant_short_name: tenantShortName,
    reference,
    applicant_alias: `Riverbanc referral ${handoff.id}`,
    requested_amount_zmw: handoff.requested_amount,
  };
  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = await hmac(timestamp, rawBody, hmacSecret);

  let target: URL;
  try {
    target = handshakeTarget(handshakeUrl);
  } catch {
    console.error("[send-handshake-referral] HANDSHAKE_API_URL must be a valid HTTPS URL");
    await admin.from("application_handoffs")
      .update({ handshake_transfer_last_error: "HANDSHAKE_INTEGRATION_NOT_CONFIGURED" })
      .eq("id", handoff.id);
    return json(503, { error: "HANDSHAKE_INTEGRATION_NOT_CONFIGURED" }, cors);
  }

  const { error: attemptUpdateError } = await admin
    .from("application_handoffs")
    .update({
      handshake_transfer_status: "pending",
      handshake_transfer_last_attempt_at: new Date().toISOString(),
      handshake_transfer_last_error: null,
    })
    .eq("id", handoff.id)
    .or("handshake_transfer_status.is.null,handshake_transfer_status.neq.accepted");
  if (attemptUpdateError) {
    console.error("[send-handshake-referral] failed to record transfer attempt", attemptUpdateError.code ?? "UNKNOWN");
    return json(500, { error: "HANDSHAKE_ATTEMPT_RECORD_FAILED", handoff_id: handoff.id }, cors);
  }

  const recordTransferFailure = async (errorCode: string) => {
    const { error } = await admin
      .from("application_handoffs")
      .update({
        handshake_transfer_status: "pending",
        handshake_transfer_last_error: errorCode,
      })
      .eq("id", handoff.id)
      .or("handshake_transfer_status.is.null,handshake_transfer_status.neq.accepted");
    if (error) {
      console.error("[send-handshake-referral] failed to record transfer failure", error.code ?? "UNKNOWN");
    }
  };

  let response: Response;
  try {
    response = await fetch(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-riverbanc-api-version": "1",
        "x-request-id": requestId,
        "x-riverbanc-timestamp": timestamp,
        "x-riverbanc-signature": signature,
      },
      redirect: "error",
      body: rawBody,
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    console.error("[send-handshake-referral] Handshake request failed at transport layer");
    await recordTransferFailure("HANDSHAKE_UNREACHABLE");
    return json(502, { error: "HANDSHAKE_UNREACHABLE", handoff_id: handoff.id }, cors);
  }

  let responseBody: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readBoundedText(response, 16384));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) responseBody = parsed as Record<string, unknown>;
  } catch { /* A malformed upstream response cannot confirm acceptance. */ }
  if (!response.ok) {
    console.error("[send-handshake-referral] Handshake rejected request", response.status);
    await recordTransferFailure("HANDSHAKE_REFERRAL_REJECTED");
    return json(response.status === 409 ? 409 : response.status >= 500 ? 502 : 400, {
      error: "HANDSHAKE_REFERRAL_REJECTED",
      handoff_id: handoff.id,
    }, cors);
  }
  if (responseBody.accepted !== true || responseBody.event_id !== handoff.id || responseBody.reference !== reference) {
    console.error(
      "[send-handshake-referral] Handshake response did not confirm acceptance",
      response.status,
    );
    await recordTransferFailure("HANDSHAKE_REFERRAL_UNCONFIRMED");
    return json(502, {
      error: "HANDSHAKE_REFERRAL_UNCONFIRMED",
      handoff_id: handoff.id,
    }, cors);
  }

  const acceptedAt = new Date().toISOString();
  const { error: transferStateError } = await admin
    .from("application_handoffs")
    .update({
      handshake_transfer_status: "accepted",
      handshake_transfer_last_error: null,
      handshake_accepted_at: acceptedAt,
    })
    .eq("id", handoff.id);
  if (transferStateError) {
    // Handshake already accepted; retrying remains safe because the event ID is stable.
    console.error("[send-handshake-referral] acceptance state update failed", transferStateError.code ?? "UNKNOWN");
  }

  const { error: statusError } = await admin
    .from("application_handoffs")
    .update({ status: "preparing" })
    .eq("id", handoff.id)
    .in("status", ["authorized", "preparing"]);
  if (statusError) {
    console.error("[send-handshake-referral] handoff status update failed", statusError.code ?? "UNKNOWN");
  }

  await admin.from("audit_logs").insert({
    user_id: authData.user.id,
    role: roleRows.some((r: { role: string }) => r.role === "super_admin") ? "super_admin" : roleRows.some((r: { role: string }) => r.role === "admin") ? "admin" : "data_entry_team",
    action_performed: "handshake_referral_accepted",
    record_id: handoff.id,
    table_name: "application_handoffs",
    new_value: {
      destination: "handshake",
      handshake_reference: reference,
      event_id: handoff.id,
      accepted_at: acceptedAt,
      handoff_status: statusError ? handoff.status : "preparing",
    },
  }).then(({ error }) => {
    if (error) console.error("[send-handshake-referral] audit insert failed", error.code ?? "UNKNOWN");
  });

  return json(201, {
    accepted: true,
    handoff_id: handoff.id,
    handshake_reference: reference,
    handshake_status: "queued",
    riverbanc_status: statusError ? handoff.status : "preparing",
  }, cors);
  } catch (error) {
    const status = error instanceof RequestError ? error.status : 500;
    const code = error instanceof RequestError ? error.code : "INTERNAL_ERROR";
    console.error(JSON.stringify({ event: "referral.request_rejected", request_id: requestId, status, code }));
    return json(status, { error: code }, cors);
  }
});
