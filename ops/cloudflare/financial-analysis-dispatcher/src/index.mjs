const ENDPOINT_PATH = "/functions/v1/analyse-financial-documents";
const EXPECTED_HOST = "zdpeaxkormwjrgllwalq.supabase.co";

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default {
  // No public dispatch endpoint. This Worker is invoked only by its Cron Trigger.
  fetch() {
    return json(404, { error: "NOT_FOUND" });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(dispatch(env));
  },
};

async function dispatch(env) {
  if (!env.CRON_SECRET || env.CRON_SECRET.length < 24) {
    console.error(JSON.stringify({
      event: "financial_analysis_dispatch_failed",
      reason: "CRON_SECRET_NOT_CONFIGURED",
    }));
    return;
  }

  const base = env.SUPABASE_URL || "https://" + EXPECTED_HOST;
  let endpoint;
  try {
    endpoint = new URL(ENDPOINT_PATH, base);
  } catch {
    console.error(JSON.stringify({
      event: "financial_analysis_dispatch_failed",
      reason: "INVALID_SUPABASE_URL",
    }));
    return;
  }

  // Prevent accidental dispatch to an unapproved project.
  if (endpoint.protocol !== "https:" || endpoint.hostname !== EXPECTED_HOST) {
    console.error(JSON.stringify({
      event: "financial_analysis_dispatch_failed",
      reason: "UNAPPROVED_SUPABASE_HOST",
    }));
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 65000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-cron-secret": env.CRON_SECRET,
      },
      body: "{}",
      signal: controller.signal,
    });

    // Do not log response bodies: keep customer and underwriting data out of logs.
    console.log(JSON.stringify({
      event: "financial_analysis_dispatch",
      status: response.status,
      ok: response.ok,
      at: new Date().toISOString(),
    }));
    await response.body?.cancel();
  } catch (error) {
    console.error(JSON.stringify({
      event: "financial_analysis_dispatch_failed",
      reason: controller.signal.aborted
        ? "UPSTREAM_TIMEOUT"
        : "UPSTREAM_CONNECTION_FAILED",
    }));
  } finally {
    clearTimeout(timeout);
  }
}
