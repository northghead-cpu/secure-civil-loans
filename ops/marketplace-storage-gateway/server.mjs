import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGatewayHandler } from "./gateway.mjs";
import { createR2S3Store } from "./r2-s3.mjs";

const REQUIRED = [
  "SUPABASE_URL",
  "MARKETPLACE_KYC_SERVICE_TOKEN",
  "R2_ACCOUNT_ID",
  "R2_BUCKET",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
];

export function createMarketplaceStorageServer({
  env = process.env,
  fetcher = fetch,
  store: injectedStore,
  logger = console,
} = {}) {
  const missing = REQUIRED.filter(name => !env[name]);
  if (!env.SUPABASE_PUBLISHABLE_KEY && !env.SUPABASE_ANON_KEY) {
    missing.push("SUPABASE_PUBLISHABLE_KEY_OR_SUPABASE_ANON_KEY");
  }
  if (missing.length) {
    throw new Error("GATEWAY_ENV_REQUIRED:" + missing.join(","));
  }
  if (env.R2_BUCKET !== "riverbanc-marketplace-documents-primary") {
    throw new Error("GATEWAY_R2_BUCKET_MISMATCH");
  }
  const store = injectedStore ?? createR2S3Store({
    accountId: env.R2_ACCOUNT_ID,
    bucket: env.R2_BUCKET,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    region: env.R2_REGION || "auto",
    fetcher,
  });
  const handler = createGatewayHandler({ env, store, fetcher });

  return createServer(async (incoming, outgoing) => {
    try {
      const host = incoming.headers.host || "127.0.0.1";
      const url = "http://" + host + (incoming.url || "/");
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, String(value));
        }
      }
      const hasBody = !["GET", "HEAD"].includes(incoming.method || "GET");
      const request = new Request(url, {
        method: incoming.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(incoming), duplex: "half" } : {}),
      });
      const response = await handler(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (!response.body || response.status === 204 || incoming.method === "HEAD") {
        outgoing.end();
        return;
      }
      await pipeline(Readable.fromWeb(response.body), outgoing);
    } catch (error) {
      const code = error instanceof Error ? error.message : "UNKNOWN";
      logger.error?.("marketplace_storage_gateway_request_failed", {
        code: /^[A-Z0-9_:,.-]{1,160}$/.test(code) ? code : "INTERNAL_ERROR",
      });
      if (!outgoing.headersSent) {
        outgoing.writeHead(500, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
      }
      outgoing.end('{"error":"INTERNAL_ERROR"}');
    }
  });
}

function main() {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || "8787");
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new Error("GATEWAY_LOOPBACK_BIND_REQUIRED");
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("GATEWAY_PORT_INVALID");
  }
  const server = createMarketplaceStorageServer();
  server.listen(port, host, () => {
    process.stdout.write("Marketplace storage gateway listening on " + host + ":" + port + "\n");
  });
  const stop = signal => {
    process.stdout.write("Marketplace storage gateway received " + signal + "\n");
    server.close(() => process.exit(0));
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href) {
  try {
    main();
  } catch (error) {
    const code = error instanceof Error ? error.message : "STARTUP_FAILED";
    process.stderr.write((/^[A-Z0-9_:,.-]{1,160}$/.test(code) ? code : "STARTUP_FAILED") + "\n");
    process.exitCode = 1;
  }
}
