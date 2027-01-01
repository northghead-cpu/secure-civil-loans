import test from "node:test";
import assert from "node:assert/strict";
import { createKycProcessingTrigger } from "./handler.mjs";

const USER = "f3090000-0000-4000-8000-000000000001";
const REQUEST = "f3090000-0000-4000-8000-000000000099";
const TOKEN = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.signature";

function setup({ authorized = true, fetchStatus = 202 } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(fetchStatus === 202
      ? { accepted: true, request_id: REQUEST }
      : { error: "PROCESSING_ALREADY_QUEUED" }), {
      status: fetchStatus, headers: { "content-type": "application/json" },
    });
  };
  const createClient = (url, key, options) => ({
    auth: { getUser: async token => ({
      data: { user: token === TOKEN ? { id: USER } : null },
      error: token === TOKEN ? null : new Error("invalid token"),
    }) },
    rpc: async (name, args) => {
      calls.push({ rpc: name, args, options });
      return { data: authorized, error: authorized ? null : new Error("MFA/role denied") };
    },
  });
  const handler = createKycProcessingTrigger({
    supabaseUrl: "https://zdpeaxkormwjrgllwalq.supabase.co",
    publicKey: "public-key",
    gatewayUrl: "https://mobile-gateway.riverbanc.co.zm",
    serviceToken: "x".repeat(56),
    createClient, fetcher,
  });
  const req = (body = { user_id: USER }, headers = {}) => new Request("https://edge.test", {
    method: "POST",
    headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { handler, req, calls };
}

test("requires an authenticated MFA-authorized session before queuing server work", async () => {
  const { handler, req, calls } = setup();
  const result = await handler(req());
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { accepted: true, request_id: REQUEST });
  assert.equal(calls[0].rpc, "authorize_marketplace_kyc_processing");
  assert.deepEqual(calls[0].args, { p_user_id: USER });
  assert.equal(calls[1].url, "https://mobile-gateway.riverbanc.co.zm/marketplace/process-kyc");
  assert.deepEqual(calls[1].body, { user_id: USER });
  assert.equal(new Headers(calls[1].init.headers).get("authorization"), "Bearer " + "x".repeat(56));
});

test("does not dispatch when database role, active-session or MFA authorization fails", async () => {
  const { handler, req, calls } = setup({ authorized: false });
  const result = await handler(req());
  assert.equal(result.status, 403);
  assert.equal(calls.filter(call => call.url).length, 0);
});

test("rejects a browser submission from an unapproved origin", async () => {
  const { handler, req, calls } = setup();
  const result = await handler(req({ user_id: USER }, { origin: "https://attacker.example" }));
  assert.equal(result.status, 403);
  assert.equal(calls.length, 0);
});

test("rejects malformed borrower ids and missing bearer sessions", async () => {
  const { handler, req, calls } = setup();
  const malformed = await handler(req({ user_id: "not-a-uuid" }));
  const missing = await handler(new Request("https://edge.test", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: USER }),
  }));
  assert.equal(malformed.status, 400);
  assert.equal(missing.status, 401);
  assert.equal(calls.length, 0);
});

test("maps an already queued one-shot request to HTTP 409", async () => {
  const { handler, req } = setup({ fetchStatus: 409 });
  const result = await handler(req());
  assert.equal(result.status, 409);
});
