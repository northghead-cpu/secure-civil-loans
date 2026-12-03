import test from "node:test";
import assert from "node:assert/strict";
import { makeDocumentShare } from "./handler.mjs";
import { sha, sign, verify } from "../kyc-package-export/protocol.mjs";

const secret = "synthetic-document-share-secret-".repeat(2);
const handoff = "11111111-1111-4111-8111-111111111111";
const requestId = "22222222-2222-4222-8222-222222222222";
const grantId = "33333333-3333-4333-8333-333333333333";
const owner = "44444444-4444-4444-8444-444444444444";
const bytes = new TextEncoder().encode("%PDF-synthetic-document");
const digest = sha(bytes);
const docs = [
  ["55555555-5555-4555-8555-555555555551", "NRC", null],
  ["55555555-5555-4555-8555-555555555552", "GOV_ID", null],
  ["55555555-5555-4555-8555-555555555553", "INTRODUCTORY_LETTER", null],
  ["55555555-5555-4555-8555-555555555554", "PAYSLIP", "2026-08-01"],
  ["55555555-5555-4555-8555-555555555555", "PAYSLIP", "2026-09-01"],
  ["55555555-5555-4555-8555-555555555556", "PAYSLIP", "2026-10-01"],
].map(([document_id,type,period],i)=>({
  document_id,
  id: `66666666-6666-4666-8666-66666666666${i+1}`,
  version: "object-v1",
  path: `${owner}/document-${i+1}.pdf`,
  type,
  period,
  size: bytes.length,
}));
const sourceFingerprint = "a".repeat(64);
const tenantMap = { "Test lender": "test-lender" };
const fixedNow = Date.parse("2026-12-03T10:00:00Z");

const requestText = (time, raw) => `v1.kyc-share.${time}.${raw}`;
const responseText = (body, payload) =>
  `v1.kyc-share-response.${body.request_id}.${body.operation}.${sha(new TextEncoder().encode(payload))}`;

function signedRequest(body, options={}) {
  const raw = JSON.stringify(body);
  const time = String(Math.floor(fixedNow / 1000));
  return new Request("https://marketplace.test/functions/v1/marketplace-document-share", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-riverbanc-timestamp": time,
      "x-riverbanc-signature": options.badSignature
        ? "f".repeat(64)
        : sign(secret, requestText(time, raw)),
      ...(options.origin ? { Origin: options.origin } : {}),
    },
    body: raw,
  });
}

function fixture(overrides={}) {
  const events = [];
  const ports = {
    secret,
    tenantMap,
    now: () => fixedNow,
    async context(id,lender) {
      events.push("context");
      assert.equal(id,handoff);
      assert.equal(lender,"Test lender");
      return { source_fingerprint:sourceFingerprint,documents:docs };
    },
    async read(path) {
      events.push("read");
      assert.ok(path.startsWith(owner + "/"));
      return bytes;
    },
    async issue(id,lender,channel,request,fingerprint,items) {
      events.push("issue");
      return {
        grant_id:grantId,
        access_channel:channel,
        request_id:request,
        source_fingerprint:fingerprint,
        issued_at:new Date(fixedNow).toISOString(),
        expires_at:new Date(fixedNow+300000).toISOString(),
        item_count:items.length,
      };
    },
    async validate(id,channel) {
      events.push("validate");
      return { grant_id:id,access_channel:channel,document_count:6,source_fingerprint:sourceFingerprint };
    },
    async recordEvent(body) {
      events.push("event");
      assert.equal(body.grant_id,grantId);
    },
    ...overrides,
  };
  return { events, handler:makeDocumentShare(ports) };
}

test("Unsigned, browser-origin and stale requests are rejected before reading documents", async () => {
  let contexts=0;
  const {handler}=fixture({context:async()=>{contexts++;return {documents:docs,source_fingerprint:sourceFingerprint};}});
  const body={operation:"authorize",request_id:requestId,reference:"RBH-"+handoff,tenant_short_name:"test-lender",access_channel:"portal"};
  assert.equal((await handler(signedRequest(body,{badSignature:true}))).status,401);
  assert.equal((await handler(signedRequest(body,{origin:"https://evil.test"}))).status,403);
  const stale=signedRequest(body);
  stale.headers.set("x-riverbanc-timestamp","1");
  assert.equal((await handler(stale)).status,401);
  assert.equal(contexts,0);
});

test("Portal authorization creates a grant bound to six exact document versions", async () => {
  const {handler,events}=fixture();
  const body={operation:"authorize",request_id:requestId,reference:"RBH-"+handoff,tenant_short_name:"test-lender",access_channel:"portal"};
  const response=await handler(signedRequest(body));
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.grant_id,grantId);
  assert.equal(result.access_channel,"portal");
  assert.equal(result.item_count,6);
  assert.equal(events.filter(x=>x==="read").length,6);
  assert.deepEqual(events.slice(0,1),["context"]);
  assert.ok(events.includes("issue"));
  assert.ok(!JSON.stringify(result).includes("Synthetic"));
  assert.ok(verify(secret,responseText(body,JSON.stringify(result)),response.headers.get("X-Riverbanc-Share-Signature")));
});

test("API authorization uses a separate channel and the same exact-source checks", async () => {
  let channel;
  const {handler}=fixture({issue:async(_id,_lender,value,_request,_fp,items)=>{
    channel=value;
    return {grant_id:grantId,access_channel:value,document_count:items.length};
  }});
  const body={operation:"authorize",request_id:requestId,reference:"RBH-"+handoff,tenant_short_name:"test-lender",access_channel:"api"};
  const response=await handler(signedRequest(body));
  assert.equal(response.status,200);
  assert.equal(channel,"api");
  assert.equal((await response.json()).access_channel,"api");
});

test("Changed document bytes and invalid source ownership fail closed before grant issuance", async () => {
  let issued=0;
  const {handler}=fixture({
    read:async()=>new Uint8Array([1]),
    issue:async()=>{issued++;return {grant_id:grantId};},
  });
  const body={operation:"authorize",request_id:requestId,reference:"RBH-"+handoff,tenant_short_name:"test-lender",access_channel:"portal"};
  assert.equal((await handler(signedRequest(body)).then(async r=>({status:r.status,body:await r.json()}))).status,409);
  assert.equal(issued,0);
  const wrongOwner=docs.map((d,i)=>({...d,path:i===0?"99999999-9999-4999-8999-999999999999/other.pdf":d.path}));
  const second=fixture({context:async()=>({source_fingerprint:sourceFingerprint,documents:wrongOwner}),read:async()=>bytes});
  assert.equal((await second.handler(signedRequest(body))).status,409);
});

test("Grant validation and append-only access events use the signed service channel", async () => {
  const {handler,events}=fixture();
  const validateBody={operation:"validate",request_id:requestId,grant_id:grantId,access_channel:"api"};
  const validated=await handler(signedRequest(validateBody));
  assert.equal(validated.status,200);
  assert.equal((await validated.json()).document_count,6);
  const eventBody={
    operation:"event",request_id:requestId,grant_id:grantId,access_channel:"api",
    event_type:"grant_revoked",actor_type:"lender_api",
    actor_reference:"77777777-7777-4777-8777-777777777777",
    item_id:null,metadata:{reason_code:"consent_withdrawn"},
  };
  const event=await handler(signedRequest(eventBody));
  assert.equal(event.status,200);
  assert.deepEqual(await event.json(),{recorded:true});
  assert.ok(events.includes("validate"));
  assert.ok(events.includes("event"));
});
