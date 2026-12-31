import {afterEach,describe,it,expect,vi} from "vitest";
import {createHash} from "node:crypto";
import {makeKycDocumentReadHandler} from "./handler.mjs";
const OWNER="f3090000-0000-4000-8000-000000000001";
const DOC="f3090000-0000-4000-8000-000000000002";
const TOKEN="synthetic-user-jwt-for-tests";
const PDF=new TextEncoder().encode("%PDF-1.7\\n%%EOF\\n");
const digest=createHash("sha256").update(PDF).digest("hex");
function request(body={},token=TOKEN,headers={}){return new Request("https://edge.test/",{
 method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json",...headers},body:JSON.stringify(body)
});}
function fixture(overrides={}){
 const calls=[];
 return makeKycDocumentReadHandler({
  resolve:vi.fn(async()=>({id:DOC,user_id:OWNER,storage_path:OWNER+"/payslip-1760000000001.pdf",storage_provider:"cloudflare_r2",storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:"etag",storage_etag:"etag"})),
  scan:vi.fn(async()=>({allowed:true,sha256:digest,byte_length:PDF.length})),
  readSupabase:vi.fn(async()=>PDF),
  readR2:vi.fn(async()=>PDF),
  ...overrides
 });
}
describe("authenticated private KYC document read",()=>{
 it("rejects unauthenticated and malformed document IDs",async()=>{
  const handler=fixture();
  expect((await handler(request({document_id:DOC},""))).status).toBe(401);
  expect((await handler(request({document_id:"not-uuid"}))).status).toBe(400);
 });
 it("requires an RLS-resolved owned/staff document before calling the R2 reader",async()=>{
  const read=vi.fn();
  const handler=fixture({resolve:vi.fn(async()=>null),readR2:read});
  expect((await handler(request({document_id:DOC}))).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
 });
 it("fails closed when current clean scan evidence is absent",async()=>{
  const read=vi.fn();
  const handler=fixture({scan:vi.fn(async()=>({allowed:false})),readR2:read});
  expect((await handler(request({document_id:DOC}))).status).toBe(423);
  expect(read).not.toHaveBeenCalled();
 });
 it("returns only bytes whose version-bound scan digest and size match",async()=>{
  const handler=fixture();
  const response=await handler(request({document_id:DOC}));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("content-type")).toBe("application/pdf");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF);
 });
 it("rejects checksum mismatch and cross-origin requests",async()=>{
  const bad=fixture({readR2:vi.fn(async()=>new TextEncoder().encode("different bytes"))});
  expect((await bad(request({document_id:DOC}))).status).toBe(409);
  const cross=fixture();
  expect((await cross(request({document_id:DOC},TOKEN,{origin:"https://evil.example"}))).status).toBe(403);
 });
});
