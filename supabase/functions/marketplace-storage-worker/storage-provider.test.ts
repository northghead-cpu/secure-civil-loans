import {describe,it,expect,vi,afterEach} from "vitest";
import {makeHandler} from "./handler.mjs";

const TOKEN="marketplace-worker-test-token-".padEnd(48,"x");
const ID="f3090000-0000-4000-8000-000000000001";
const VERSION="r2-version-2026-12";
const HASH="a".repeat(64);
const META={size:12,owner_id:"f3090000-0000-4000-8000-000000000002",sha256:HASH,document_type:"PAYSLIP",storage_provider:"cloudflare_r2"};
const make=(overrides={})=>new Request("https://worker.test/",{
  method:"POST",
  headers:{authorization:"Bearer "+TOKEN,"content-type":"application/json"},
  body:JSON.stringify({action:"read",id:ID,version:VERSION,...overrides})
});
function handler(overrides={}) {
  const object=vi.fn(async()=>({id:ID,bucket_id:"riverbanc-marketplace-documents-primary",name:"f3090000-0000-4000-8000-000000000002/payslip-1760000000001.pdf",version:VERSION,metadata:META}));
  const read=vi.fn(async()=>new Uint8Array(12));
  const record=vi.fn(async()=>null);
  const page=vi.fn(async()=>[]);
  return {fetch:makeHandler({token:TOKEN,object,read,record,page,...overrides}),object,read,record,page};
}
afterEach(()=>vi.restoreAllMocks());

describe("marketplace scanner provider resolver",()=>{
 it("reads R2 registry objects using exact version metadata",async()=>{
  const h=handler();
  const response=await h.fetch(make(),new Env());
  expect(response.status).toBe(200);
  expect(h.object).toHaveBeenCalledWith(ID);
  expect(h.read).toHaveBeenCalledOnce();
  expect(h.read.mock.calls[0][0].bucket_id).toBe("riverbanc-marketplace-documents-primary");
 });
 it("rejects stale R2 metadata version before reading bytes",async()=>{
  const h=handler({object:vi.fn(async()=>({id:ID,bucket_id:"riverbanc-marketplace-documents-primary",name:"x",version:"stale",metadata:META}))});
  const response=await h.fetch(make(),new Env());
  expect(response.status).toBe(409);
  expect(h.read).not.toHaveBeenCalled();
 });
 it("rechecks source version after read to prevent replacement races",async()=>{
  const object=vi.fn().mockResolvedValueOnce({id:ID,bucket_id:"riverbanc-marketplace-documents-primary",name:"x",version:VERSION,metadata:META})
     .mockResolvedValueOnce({id:ID,bucket_id:"riverbanc-marketplace-documents-primary",name:"x",version:"replacement",metadata:META});
  const h=handler({object});
  const response=await h.fetch(make(),new Env());
  expect(response.status).toBe(409);
  expect(h.read).toHaveBeenCalledOnce();
 });
 it("still reads existing Supabase buckets",async()=>{
  const h=handler({object:vi.fn(async()=>({id:ID,bucket_id:"kyc-documents",name:"f3090000-0000-4000-8000-000000000002/nrc-1760000000001.pdf",version:VERSION,metadata:{size:12}}))});
  const response=await h.fetch(make(),new Env());
  expect(response.status).toBe(200);
 });
 it("rejects oversized R2 document bodies",async()=>{
  const h=handler({read:vi.fn(async()=>new Uint8Array(10*1024*1024+1))});
  const response=await h.fetch(make(),new Env());
  expect(response.status).toBe(409);
 });
 it("cannot record a scan for a stale object version through the gateway",async()=>{
  const h=handler({record:vi.fn(async()=>{throw Error("SOURCE_CHANGED")})});
  const response=await h.fetch(new Request("https://worker.test/",{method:"POST",headers:{authorization:"Bearer "+TOKEN,"content-type":"application/json"},body:JSON.stringify({action:"scan",id:ID,version:VERSION,sha256:HASH,verdict:"clean",engine:"clamav-1.0",definitions_at:new Date().toISOString()})}),new Env());
  expect(response.status).toBe(503);
 });
});
