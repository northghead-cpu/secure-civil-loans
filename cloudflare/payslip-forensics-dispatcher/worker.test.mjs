import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { dispatch } from "./worker.js";

test("Cloudflare dispatcher signs only a bounded request to the approved Riverbanc host", async () => {
  const secret = "A".repeat(43);
  const nonce = "123e4567-e89b-42d3-a456-426614174000";
  const now = () => 1798650000000;
  let called = false;
  const result = await dispatch({
    RIVERBANC_FORENSICS_RUN_URL: "https://scanner.riverbanc.co.zm/run",
    RIVERBANC_FORENSICS_DISPATCH_SECRET: secret,
  }, async (url, init) => {
    called = true;
    assert.equal(url.hostname, "scanner.riverbanc.co.zm");
    assert.equal(init.method, "POST");
    assert.equal(init.body, '{"max_documents":10}');
    const timestamp = init.headers["x-riverbanc-timestamp"];
    const supplied = init.headers["x-riverbanc-signature"];
    const expected = createHmac("sha256", secret)
      .update(timestamp + "." + nonce + "." + init.body).digest("hex");
    assert.equal(supplied, expected);
    assert.equal(init.headers["x-riverbanc-nonce"], nonce);
    return new Response(null, { status: 202 });
  }, now, () => nonce);
  assert.equal(called, true);
  assert.deepEqual(result, { status: "accepted" });
});

test("Cloudflare dispatcher refuses non-HTTPS or non-Riverbanc destinations", async () => {
  const secret = "A".repeat(43);
  let called = false;
  const fetcher = async () => { called = true; return new Response(null, { status: 202 }); };
  const base = { RIVERBANC_FORENSICS_DISPATCH_SECRET: secret };
  assert.equal((await dispatch({ ...base, RIVERBANC_FORENSICS_RUN_URL: "http://scanner.riverbanc.co.zm/run" }, fetcher)).status, "invalid_endpoint");
  assert.equal((await dispatch({ ...base, RIVERBANC_FORENSICS_RUN_URL: "https://attacker.example/run" }, fetcher)).status, "invalid_endpoint");
  assert.equal(called, false);
});

test("Cloudflare dispatcher does not send requests when secrets are absent", async () => {
  let called = false;
  const result = await dispatch({}, async () => { called = true; });
  assert.equal(result.status, "not_configured");
  assert.equal(called, false);
});
