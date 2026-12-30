import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatcherServer, signatureFor } from "./dispatch-server.mjs";

test("HMAC binds timestamp, nonce and exact request body", () => {
  const secret = "A".repeat(43);
  const nonce = "123e4567-e89b-42d3-a456-426614174000";
  const sig = signatureFor(secret, "1798650000", nonce, '{"max_documents":10}');
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.notEqual(sig, signatureFor(secret, "1798650001", nonce, '{"max_documents":10}'));
  assert.notEqual(sig, signatureFor(secret, "1798650000", nonce, '{"max_documents":9}'));
});

test("dispatcher rejects a missing or weak secret before binding", () => {
  assert.throws(() => createDispatcherServer({ secret: "weak", statePath: "/tmp/unused.sqlite" }), /DISPATCH_SECRET_REQUIRED/);
});

test("dispatcher accepts one authenticated dispatch and rejects replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "riverbanc-dispatch-test-"));
  const statePath = join(directory, "state.sqlite");
  const secret = "A".repeat(43);
  const nonce = "123e4567-e89b-42d3-a456-426614174000";
  const timestamp = "1798650000";
  let starts = 0;
  const server = createDispatcherServer({
    secret, statePath, now: () => Number(timestamp) * 1000,
    spawnWorker: () => { starts++; return { once() {} }; },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const body = '{"max_documents":10}';
  const headers = {
    "content-type": "application/json",
    "x-riverbanc-timestamp": timestamp,
    "x-riverbanc-nonce": nonce,
    "x-riverbanc-signature": signatureFor(secret, timestamp, nonce, body),
  };
  try {
    const first = await fetch("http://127.0.0.1:" + address.port + "/run", { method: "POST", headers, body });
    assert.equal(first.status, 202);
    const replay = await fetch("http://127.0.0.1:" + address.port + "/run", { method: "POST", headers, body });
    assert.equal(replay.status, 409);
    assert.equal(starts, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
