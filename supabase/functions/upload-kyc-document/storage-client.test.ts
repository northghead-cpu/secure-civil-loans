import {describe,it,expect,vi} from "vitest";
import {deleteMarketplaceOrphan,encodeBase64,mapMarketplaceDocumentKind,putMarketplaceDocument} from "./storage-client.ts";

const OWNER="f3090000-0000-4000-8000-000000000001";
const TOKEN="x".repeat(64);
const BYTES=new TextEncoder().encode("%PDF-1.7\\n%%EOF\\n");
const ETAG="test-version-1";

describe("marketplace KYC R2 storage client",()=>{
  it("maps NRC sides and existing document types to database identities",()=>{
    expect(mapMarketplaceDocumentKind("nrc-front")).toEqual({document_type:"NRC",document_side:"FRONT"});
    expect(mapMarketplaceDocumentKind("nrc-back")).toEqual({document_type:"NRC",document_side:"BACK"});
    expect(mapMarketplaceDocumentKind("payslip")).toEqual({document_type:"PAYSLIP",document_side:null});
    expect(mapMarketplaceDocumentKind("bank-statement")).toEqual({document_type:"BANK_STATEMENT",document_side:null});
  });
  it("base64 encodes bytes without argument-spread limits",()=>{
    expect(encodeBase64(new Uint8Array([0,1,2,253,254,255]))).toBe("AAEC/f7/");
    expect(encodeBase64(new Uint8Array(180_000).fill(65)).length).toBe(240_000);
  });
  it("sends bytes only to the configured server gateway and requires verified metadata",async()=>{
    const fetcher=vi.fn(async(_url,_init)=>new Response(JSON.stringify({
      path:OWNER+"/payslip-1760000000001.pdf",storage_provider:"cloudflare_r2",
      storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:ETAG,
      storage_etag:ETAG,sha256:"a".repeat(64),size:BYTES.length
    }),{status:201,headers:{"Content-Type":"application/json"}}));
    const result=await putMarketplaceDocument({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:TOKEN,ownerId:OWNER,kind:"payslip",
      storagePath:OWNER+"/payslip-1760000000001.pdf",contentType:"application/pdf",bytes:BYTES
    },fetcher as unknown as typeof fetch);
    expect(result.storage_provider).toBe("cloudflare_r2");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const request=fetcher.mock.calls[0][1] as RequestInit;
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer "+TOKEN);
    expect(JSON.parse(String(request.body)).bytes_base64).toBe(encodeBase64(BYTES));
  });
  it("rejects a gateway response pointing to a different object",async()=>{
    const fetcher=vi.fn(async()=>new Response(JSON.stringify({
      path:"another-user/file.pdf",storage_provider:"cloudflare_r2",
      storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:ETAG,
      storage_etag:ETAG,sha256:"a".repeat(64),size:BYTES.length
    }),{status:201}));
    await expect(putMarketplaceDocument({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:TOKEN,ownerId:OWNER,kind:"nrc-front",
      storagePath:OWNER+"/nrc-front-1760000000001.pdf",contentType:"application/pdf",bytes:BYTES
    },fetcher as unknown as typeof fetch)).rejects.toThrow("MARKETPLACE_R2_UPLOAD_RESPONSE_INVALID");
  });
  it("only confirms orphan cleanup after the gateway returns a positive deletion result",async()=>{
    const fetcher=vi.fn(async()=>new Response(JSON.stringify({deleted:true}),{status:200}));
    await expect(deleteMarketplaceOrphan({
      gatewayUrl:"https://riverbanc-mobile-document-gateway.northghead.workers.dev",
      serviceToken:TOKEN,ownerId:OWNER,storagePath:OWNER+"/bank-statement-1760000000001.pdf"
    },fetcher as unknown as typeof fetch)).resolves.toBeUndefined();
  });
});
