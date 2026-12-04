/**
 * incidents-sync — pulls open reports from GitHub, Sentry and Aikido into public.incidents.
 * Super Admin with aal2 only. Provider credentials stay server-side.
 * Idempotent: record_external_incident dedupes on (source, external id).
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { requirePrivilegedMfa } from "../_shared/privileged-auth.ts";
import {
  fromAikidoIssueGroup, fromGithubCodeScanning, fromGithubDependabot, fromGithubIssue, fromSentryIssue,
  type NormalizedIncident,
} from "../_shared/incident-normalize.ts";

type Source = "github" | "sentry" | "aikido";
const SOURCES: Source[] = ["github", "sentry", "aikido"];
const MAX_PER_SOURCE = 100;

function allowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  try {
    const host = new URL(origin).hostname;
    return ["riverbanc.co.zm", "www.riverbanc.co.zm", "riverbanc.lovable.app", "localhost"].includes(host) ||
      host.endsWith(".lovable.app") || host.endsWith(".lovableproject.com") || host.endsWith(".lovable.dev");
  } catch { return false; }
}

class SourceError extends Error {
  constructor(public code: "NOT_CONFIGURED" | "PROVIDER_AUTH" | "PROVIDER_ERROR", public providerStatus?: number) { super(code); }
}

const env = (k: string) => Deno.env.get(k)?.trim() || "";

function configured(source: Source): boolean {
  if (source === "github") return !!(env("LOVABLE_API_KEY") && env("GITHUB_API_KEY") && /^[\w.-]+\/[\w.-]+$/.test(env("GITHUB_REPOSITORY")));
  if (source === "sentry") return !!(env("SENTRY_AUTH_TOKEN") && env("SENTRY_ORG"));
  return !!(env("AIKIDO_CLIENT_ID") && env("AIKIDO_CLIENT_SECRET"));
}

async function getJson(url: string, headers: Record<string, string>, label: string, optional = false): Promise<unknown[]> {
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text();
    console.error(`[incidents-sync] ${label} failed [${res.status}]: ${body.slice(0, 300)}`);
    // Feature disabled on the repo (e.g. code scanning not set up) is not a failure.
    if (optional && (res.status === 404 || res.status === 403)) return [];
    throw new SourceError(res.status === 401 || res.status === 403 ? "PROVIDER_AUTH" : "PROVIDER_ERROR", res.status);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function pullGithub(): Promise<NormalizedIncident[]> {
  const base = `https://connector-gateway.lovable.dev/github/repos/${env("GITHUB_REPOSITORY")}`;
  const h = { Accept: "application/vnd.github+json", Authorization: `Bearer ${env("LOVABLE_API_KEY")}`, "X-Connection-Api-Key": env("GITHUB_API_KEY") };
  const [dep, code, issues] = await Promise.all([
    getJson(`${base}/dependabot/alerts?state=open&per_page=${MAX_PER_SOURCE}`, h, "github dependabot", true),
    getJson(`${base}/code-scanning/alerts?state=open&per_page=${MAX_PER_SOURCE}`, h, "github code-scanning", true),
    getJson(`${base}/issues?state=open&labels=incident&per_page=${MAX_PER_SOURCE}`, h, "github issues"),
  ]);
  return [
    ...dep.map((a) => fromGithubDependabot(a as Record<string, unknown>)),
    ...code.map((a) => fromGithubCodeScanning(a as Record<string, unknown>)),
    ...issues.map((a) => fromGithubIssue(a as Record<string, unknown>)),
  ].filter((x): x is NormalizedIncident => !!x);
}

async function pullSentry(): Promise<NormalizedIncident[]> {
  const host = env("SENTRY_API_HOST") || "sentry.io";
  if (!/^([a-z]+\.)?sentry\.io$/.test(host)) throw new SourceError("NOT_CONFIGURED");
  const url = `https://${host}/api/0/organizations/${encodeURIComponent(env("SENTRY_ORG"))}/issues/?query=is:unresolved&statsPeriod=14d&limit=${MAX_PER_SOURCE}`;
  const rows = await getJson(url, { Authorization: `Bearer ${env("SENTRY_AUTH_TOKEN")}` }, "sentry issues");
  return rows.map((r) => fromSentryIssue(r as Record<string, unknown>)).filter((x): x is NormalizedIncident => !!x);
}

async function pullAikido(): Promise<NormalizedIncident[]> {
  const tokenRes = await fetch("https://app.aikido.dev/api/oauth/token", {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${env("AIKIDO_CLIENT_ID")}:${env("AIKIDO_CLIENT_SECRET")}`)}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials" }),
  });
  if (!tokenRes.ok) {
    console.error(`[incidents-sync] aikido token failed [${tokenRes.status}]: ${(await tokenRes.text()).slice(0, 300)}`);
    throw new SourceError(tokenRes.status === 400 || tokenRes.status === 401 ? "PROVIDER_AUTH" : "PROVIDER_ERROR", tokenRes.status);
  }
  const { access_token } = await tokenRes.json();
  const rows = await getJson(`https://app.aikido.dev/api/public/v1/open-issue-groups?per_page=${MAX_PER_SOURCE}`, { Authorization: `Bearer ${access_token}`, Accept: "application/json" }, "aikido issue groups");
  return rows.map((r) => fromAikidoIssueGroup(r as Record<string, unknown>)).filter((x): x is NormalizedIncident => !!x);
}

const pullers: Record<Source, () => Promise<NormalizedIncident[]>> = { github: pullGithub, sentry: pullSentry, aikido: pullAikido };

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const cors: Record<string, string> = {
    ...(allowedOrigin(origin) ? { "Access-Control-Allow-Origin": origin! } : {}),
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ code: "METHOD_NOT_ALLOWED" }, 405);

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return json({ code: "AUTH_REQUIRED" }, 401);
  const asUser = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: authHeader } } });
  const authz = await requirePrivilegedMfa({
    auth: asUser.auth,
    accountForUser: async (id) => { const { data, error } = await asUser.from("profiles").select("account_status").eq("user_id", id).maybeSingle(); return { data, error }; },
    rolesForUser: async (id) => { const { data, error } = await asUser.from("user_roles").select("role").eq("user_id", id).in("role", ["admin", "data_entry_team", "super_admin", "compliance_team", "super_user"]); return { data: data as { role: string }[] | null, error }; },
  }, authHeader, ["super_admin"]);
  if (authz.status) return json({ code: authz.code }, authz.status);

  let action = "status";
  try { const b = await req.json(); if (b && typeof b.action === "string") action = b.action; } catch { /* default status */ }
  if (!["status", "sync"].includes(action)) return json({ code: "INVALID_ACTION" }, 400);

  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  if (action === "status") return json({ sources: SOURCES.map((s) => ({ source: s, configured: configured(s) })) });

  const results = await Promise.all(SOURCES.map(async (source) => {
    const now = new Date().toISOString();
    if (!configured(source)) {
      await db.from("incident_source_syncs").upsert({ source, last_attempt_at: now, last_error_code: "NOT_CONFIGURED" });
      return { source, ok: false, code: "NOT_CONFIGURED", fetched: 0, imported: 0 };
    }
    try {
      const items = await pullers[source]();
      let imported = 0;
      for (const i of items) {
        const { data: before } = await db.from("incident_ingestion_events").select("id").eq("source", source).eq("external_event_id", i.externalId).maybeSingle();
        const { error } = await db.rpc("record_external_incident", {
          p_source: source, p_external_event_id: i.externalId, p_event_type: i.eventType, p_operation: i.operation,
          p_severity: i.severity, p_summary: i.summary, p_correlation_id: i.correlationId, p_external_url: i.url, p_occurred_at: i.occurredAt,
        });
        if (error) { console.error(`[incidents-sync] ${source} record failed`, error.message); continue; }
        if (!before) imported++;
      }
      await db.from("incident_source_syncs").upsert({ source, last_attempt_at: now, last_success_at: now, last_error_code: null, last_imported: imported });
      return { source, ok: true, fetched: items.length, imported };
    } catch (e) {
      const code = e instanceof SourceError ? e.code : "PROVIDER_ERROR";
      if (!(e instanceof SourceError)) console.error(`[incidents-sync] ${source} unexpected`, e instanceof Error ? e.message : e);
      await db.from("incident_source_syncs").upsert({ source, last_attempt_at: now, last_error_code: code });
      return { source, ok: false, code, providerStatus: e instanceof SourceError ? e.providerStatus : undefined, fetched: 0, imported: 0 };
    }
  }));
  return json({ results });
});
