const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{43,128}$/;

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(dispatch(env));
  },
  async fetch() {
    return new Response("Not found", { status: 404 });
  },
};

export async function dispatch(env, fetcher = fetch, now = Date.now, makeNonce = () => crypto.randomUUID()) {
  const endpoint = env.RIVERBANC_FORENSICS_RUN_URL;
  const secret = env.RIVERBANC_FORENSICS_DISPATCH_SECRET;
  if (!endpoint || !secret || !SECRET.test(secret)) {
    console.error("Forensics dispatcher is not configured.");
    return { status: "not_configured" };
  }

  let url;
  try { url = new URL(endpoint); }
  catch { return { status: "invalid_endpoint" }; }

  if (
    url.protocol !== "https:" ||
    url.hostname !== "scanner.riverbanc.co.zm" ||
    url.pathname !== "/run" ||
    url.username || url.password || url.search || url.hash
  ) {
    console.error("Forensics dispatch endpoint failed its allowlist check.");
    return { status: "invalid_endpoint" };
  }

  const timestamp = String(Math.floor(now() / 1000));
  const nonce = makeNonce();
  if (!UUID.test(nonce)) return { status: "invalid_nonce" };
  const body = JSON.stringify({ max_documents: 10 });
  const signed = timestamp + "." + nonce + "." + body;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = [...new Uint8Array(await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(signed),
  ))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-riverbanc-timestamp": timestamp,
        "x-riverbanc-nonce": nonce,
        "x-riverbanc-signature": signature,
      },
      body,
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (response.status === 202 || response.status === 409) {
      return { status: response.status === 202 ? "accepted" : "already_running" };
    }
    console.error("Forensics dispatch returned HTTP", response.status);
    return { status: "dispatch_failed", http_status: response.status };
  } catch (error) {
    console.error("Forensics dispatch failed:", error instanceof Error ? error.name : "UnknownError");
    return { status: "dispatch_failed" };
  }
}
