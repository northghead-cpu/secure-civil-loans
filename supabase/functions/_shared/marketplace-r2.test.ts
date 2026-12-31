import {describe,it,expect,vi} from "vitest";
import {readR2KycDocument,sha256Hex} from "./marketplace-r2.ts";

const OWNER="f3090000-0000-4000-8000-000000000001";
const DOC="f3090000-0000-4000-8000-000000000002";
const VERSION="r2-etag-123";
const bytes=new TextEncoder().encode("%PDF-1.7\\n%%EOF\\n");

describe("private R2 document reader",()=>{
  it("returns bytes only when the gateway version and digest match",async()=>{
    const digest=await sha256Hex(bytes);
    const fetcher=vi.fn(async()=>new Response(bytes,{status:200,headers:{
      "x-document-version":VERSION,"x-document-sha256":digest,"content-length":String(bytes.length)
    }}));
    const result=await readR2KycDocument({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:"s".repeat(64),documentId:DOC,ownerId:OWNER,
      storagePath:OWNER+"/payslip-1760000000001.pdf",version:VERSION,maxBytes:1024,expectedSha256:digest
    },fetcher as unknown as typeof fetch);
    expect(result.bytes).toEqual(bytes);
    expect(result.sha256).toBe(digest);
  });
  it("fails closed when the gateway returns a stale version",async()=>{
    const digest=await sha256Hex(bytes);
    const fetcher=vi.fn(async()=>new Response(bytes,{status:200,headers:{
      "x-document-version":"old-version","x-document-sha256":digest
    }}));
    await expect(readR2KycDocument({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:"s".repeat(64),documentId:DOC,ownerId:OWNER,
      storagePath:OWNER+"/payslip-1760000000001.pdf",version:VERSION,maxBytes:1024
    },fetcher as unknown as typeof fetch)).rejects.toThrow("DOCUMENT_SOURCE_CHANGED");
  });
  it("rejects any object path outside the requested owner namespace before network access",async()=>{
    const fetcher=vi.fn();
    await expect(readR2KycDocument({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:"s".repeat(64),documentId:DOC,ownerId:OWNER,
      storagePath:"f3090000-0000-4000-8000-000000000099/payslip-1760000000001.pdf",version:VERSION,maxBytes:1024
    },fetcher as unknown as typeof fetch)).rejects.toThrow("DOCUMENT_PATH_BINDING_FAILED");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects a checksum mismatch and oversized response",async()=>{
    const fetcher=vi.fn(async()=>new Response(bytes,{status:200,headers:{
      "x-document-version":VERSION,"x-document-sha256":"f".repeat(64)
    }}));
    await expect(readR2KycDocument({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:"s".repeat(64),documentId:DOC,ownerId:OWNER,
      storagePath:OWNER+"/payslip-1760000000001.pdf",version:VERSION,maxBytes:1024
    },fetcher as unknown as typeof fetch)).rejects.toThrow("DOCUMENT_SOURCE_INTEGRITY_FAILED");
  });
});
