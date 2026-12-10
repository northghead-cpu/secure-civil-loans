/**
 * Riverbanc financial-analysis dispatcher.
 * Replaces only the PostgreSQL cron trigger. Supabase remains responsible
 * for queue claiming, document access, analysis, affordability and audit.
 */
export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(dispatch(env));
  },
  async fetch() {
    return new Response("Riverbanc financial-analysis dispatcher", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

async function dispatch(env) {
  const endpoint = env.SUPABASE_FUNCTION_URL;
  const secret = env.RIVERBANC_CRON_SECRET;
  if (!endpoint || !secret || secret.length < 24 || secret.length > 512) {
    console.error("Financial-analysis dispatcher is not configured.");
    return;
  }

  let url;
  try { url = new URL(endpoint); }
  catch {
    console.error("Financial-analysis endpoint is invalid.");
    return;
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !== "zdpeaxkormwjrgllwalz.supabase.co" ||
    url.pathname !== "/functions/v1/analyse-financial-documents"
  ) {
    console.error("Financial-analysis endpoint failed its allowlist check.");
    return;
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-cron-secret": secret,
      },
      body: "{}",
      signal: AbortSignal.timeout(55000),
    });
    if (!response.ok) {
      console.error("Financial-analysis dispatch returned HTTP", response.status);
    }
  } catch (error) {
    console.error(
      "Financial-analysis dispatch failed:",
      error instanceof Error ? error.name : "UnknownError",
    );
  }
}
