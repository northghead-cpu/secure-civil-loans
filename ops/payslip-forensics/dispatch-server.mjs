import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";

const ROOT = dirname(fileURLToPath(import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{43,128}$/;

export function signatureFor(secret, timestamp, nonce, body) {
  return createHmac("sha256", secret).update(timestamp + "." + nonce + "." + body).digest("hex");
}

export function createDispatcherServer({
  secret,
  statePath,
  python = "/usr/bin/python3",
  workerPath = resolve(ROOT, "worker.py"),
  spawnWorker = spawn,
  now = () => Date.now(),
} = {}) {
  if (!secret || !SECRET.test(secret)) throw Error("DISPATCH_SECRET_REQUIRED");
  if (!statePath) throw Error("DISPATCH_STATE_PATH_REQUIRED");
  const db = new DatabaseSync(statePath);
  db.exec("CREATE TABLE IF NOT EXISTS used_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
  let running = false;

  const server = createServer(async (req, res) => {
    const reply = (status, payload) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store, private",
        "x-content-type-options": "nosniff",
      });
      res.end(JSON.stringify(payload));
    };
    if (req.method !== "POST" || req.url !== "/run") return reply(404, { error: "NOT_FOUND" });
    if (req.headers.origin) return reply(403, { error: "SERVER_ONLY" });
    if (req.headers["content-type"]?.split(";")[0] !== "application/json")
      return reply(415, { error: "JSON_REQUIRED" });

    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024) return reply(413, { error: "BODY_TOO_LARGE" });
        chunks.push(chunk);
      }
    } catch {
      return reply(400, { error: "INVALID_BODY" });
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const timestamp = req.headers["x-riverbanc-timestamp"];
    const nonce = req.headers["x-riverbanc-nonce"];
    const supplied = req.headers["x-riverbanc-signature"];
    if (
      typeof timestamp !== "string" || !/^\\d{10}$/.test(timestamp) ||
      Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > 300 ||
      typeof nonce !== "string" || !UUID.test(nonce) ||
      typeof supplied !== "string" || !/^[0-9a-f]{64}$/.test(supplied)
    ) return reply(401, { error: "INVALID_DISPATCH_AUTH" });

    const expected = Buffer.from(signatureFor(secret, timestamp, nonce, body), "hex");
    const actual = Buffer.from(supplied, "hex");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return reply(401, { error: "INVALID_DISPATCH_AUTH" });

    let payload;
    try { payload = JSON.parse(body); }
    catch { return reply(400, { error: "INVALID_BODY" }); }
    if (
      !payload || Object.keys(payload).length !== 1 ||
      !Number.isInteger(payload.max_documents) ||
      payload.max_documents < 1 || payload.max_documents > 10
    ) return reply(400, { error: "INVALID_REQUEST" });

    const current = Math.floor(now() / 1000);
    db.prepare("DELETE FROM used_nonces WHERE expires_at < ?").run(current);
    const inserted = db.prepare(
      "INSERT OR IGNORE INTO used_nonces(nonce, expires_at) VALUES (?, ?)",
    ).run(nonce, current + 600);
    if (Number(inserted.changes) !== 1) return reply(409, { error: "REPLAY_REJECTED" });
    if (running) return reply(409, { status: "already_running" });

    running = true;
    try {
      const child = spawnWorker(python, [workerPath], {
        cwd: ROOT,
        env: { ...process.env, RIVERBANC_FORENSICS_BATCH_SIZE: String(payload.max_documents) },
        stdio: "ignore",
      });
      child.once("error", () => { running = false; });
      child.once("exit", () => { running = false; });
    } catch {
      running = false;
      return reply(503, { error: "WORKER_START_FAILED" });
    }
    return reply(202, { status: "accepted" });
  });
  server.once("close", () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = createDispatcherServer({
    secret: process.env.RIVERBANC_FORENSICS_DISPATCH_SECRET,
    statePath: process.env.RIVERBANC_FORENSICS_STATE_DB || "/var/lib/riverbanc-payslip-forensics/dispatch.sqlite",
    python: process.env.PYTHON_BIN || "/usr/bin/python3",
  });
  server.listen(Number(process.env.PORT || 8787), "127.0.0.1");
}
