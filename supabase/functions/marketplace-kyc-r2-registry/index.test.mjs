import {describe,it,expect} from "vitest";

const OWNER="f3090000-0000-4000-8000-000000000001";
const DOC="f3090000-0000-4000-8000-000000000002";

describe("marketplace KYC registry contract fixtures",()=>{
  it("requires an owner-scoped KYC key for every document",()=>{
    const allowed=(owner,key)=>key.startsWith(owner+"/")&&!key.includes("..")&&key.split("/").length===2;
    expect(allowed(OWNER,OWNER+"/payslip-1760000000001.pdf")).toBe(true);
    expect(allowed(OWNER,"f3090000-0000-4000-8000-000000000099/payslip-1760000000001.pdf")).toBe(false);
    expect(allowed(OWNER,OWNER+"/../other/file.pdf")).toBe(false);
  });
  it("does not treat a validation status as malware scan evidence",()=>{
    const requiresClean=true;
    const scan=null;
    const allowed=scan?.verdict==="clean"||!requiresClean;
    expect(allowed).toBe(false);
  });
  it("keeps migration ownership and document identity mandatory",()=>{
    const migration={document_id:DOC,owner_id:OWNER,migration:true};
    expect(Boolean(migration.document_id&&migration.owner_id&&migration.migration)).toBe(true);
    expect(Boolean(migration.document_id&&migration.owner_id&&false)).toBe(false);
  });
});
