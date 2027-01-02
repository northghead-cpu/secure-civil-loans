import { it, expect, vi, beforeEach } from "vitest";
import { render,screen,fireEvent,waitFor } from "@testing-library/react";
import UsersKYC from "./UsersKYC";
const mocks=vi.hoisted(()=>({read:vi.fn(),rpc:vi.fn(),download:vi.fn(),parse:vi.fn(),invoke:vi.fn()}));
vi.mock("@/hooks/useRBAC",()=>({useRBAC:()=>({hasRole:(r:string)=>r==="compliance_team",permissions:{canEditProfiles:false,canUploadDocuments:false}})}));
vi.mock("@/lib/readAllRows",()=>({readAllRows:mocks.read}));
vi.mock("@/integrations/supabase/untyped",()=>({untypedDb:{rpc:mocks.rpc}}));
vi.mock("@/integrations/supabase/client",()=>({supabase:{functions:{invoke:mocks.invoke}}}));
vi.mock("@/lib/privateStorageDocuments",()=>({downloadPrivateKycDocument:mocks.download,openPrivateStorageDocument:vi.fn()}));
vi.mock("@/services/payrollParsingService",()=>({parsePayslip:mocks.parse}));
beforeEach(()=>{vi.clearAllMocks();mocks.read.mockReset();mocks.download.mockReset();mocks.parse.mockReset();mocks.rpc.mockReset();mocks.invoke.mockReset();mocks.rpc.mockResolvedValue({data:{state:"not_started"},error:null});});
vi.mock("sonner",()=>({toast:{error:vi.fn(),success:vi.fn()}}));
it("sends the displayed revision and discards the stale review after server rejection",async()=>{
 const profile={user_id:"borrower",full_name:"Synthetic Borrower",kyc_status:"IN_REVIEW",kyc_submitted_at:"2026-10-24",kyc_review_revision:"revision-a"};
 mocks.read.mockResolvedValueOnce([profile]).mockResolvedValueOnce([{id:"doc-a",document_type:"NRC",validation_status:"PENDING"}]).mockResolvedValueOnce([{...profile,kyc_review_revision:"revision-b"}]);
 mocks.rpc.mockImplementation((name:string) =>
   name === "get_marketplace_kyc_document_extractions"
     ? Promise.resolve({data:[],error:null})
     : name === "get_marketplace_kyc_final_checks"
       ? Promise.resolve({data:{ready:true,blockers:[],document_reviews_accepted:7,forensic_issuer_confirmations:3,financial_review_recorded:true,processing_ready:true},error:null})
       : name === "get_marketplace_kyc_document_review"
         ? Promise.resolve({data:{state:"not_reviewed"},error:null})
         : name === "get_financial_analysis_preview"
           ? Promise.resolve({data:{state:"pending",current:false},error:null})
           : name === "get_assisted_financial_review"
             ? Promise.resolve({data:{state:"not_reviewed"},error:null})
             : Promise.resolve({data:null,error:{message:"KYC submission changed; refresh the evidence before reviewing"}}),
 );
 render(<UsersKYC/>);fireEvent.click(await screen.findByRole("button",{name:"Review evidence"}));
 const verify=await screen.findByRole("button",{name:"Verify KYC"});await waitFor(()=>expect(verify).toBeEnabled());fireEvent.click(verify);
 await waitFor(()=>expect(mocks.rpc).toHaveBeenCalledWith("review_kyc_verification",{_user_id:"borrower",_status:"COMPLETED",_reason:null,_expected_revision:"revision-a"}));
 await waitFor(()=>expect(screen.queryByRole("button",{name:"Verify KYC"})).not.toBeInTheDocument());expect(mocks.read).toHaveBeenCalledTimes(3);
});
it("allows compliance to queue borrower-scoped KYC processing without approving the submission",async()=>{
 const profile={user_id:"f3090000-0000-4000-8000-000000000001",full_name:"Synthetic Borrower",kyc_status:"IN_REVIEW",kyc_submitted_at:"2026-11-01",kyc_review_revision:"revision-a"};
 mocks.read.mockResolvedValueOnce([profile]).mockResolvedValueOnce([{id:"doc-a",document_type:"NRC",validation_status:"PENDING"}]);
 mocks.rpc.mockImplementation((name:string) => name === "get_marketplace_kyc_document_extractions"
   ? Promise.resolve({data:[],error:null})
   : Promise.resolve({data:null,error:null}));
 mocks.invoke.mockResolvedValue({data:{accepted:true,request_id:"f3090000-0000-4000-8000-000000000099"},error:null});
 render(<UsersKYC/>);
 fireEvent.click(await screen.findByRole("button",{name:"Review evidence"}));
 const process=await screen.findByRole("button",{name:"Run / re-run secure KYC processing"});
 await waitFor(()=>expect(process).toBeEnabled());
 fireEvent.click(process);
 await waitFor(()=>expect(mocks.invoke).toHaveBeenCalledWith("marketplace-kyc-processing-trigger",{body:{user_id:profile.user_id}}));
 await screen.findByText(/One-shot processing request accepted/);
 expect(screen.getByRole("button",{name:"Refresh extraction results"})).toBeInTheDocument();
 expect(screen.getByRole("button",{name:"Verify KYC"})).toBeDisabled();
 expect(mocks.rpc.mock.calls.some(([name])=>name==="review_kyc_verification")).toBe(false);
});
it("allows re-running existing review-required extraction for an already-submitted completed profile",async()=>{
 const profile={user_id:"f3090000-0000-4000-8000-000000000002",full_name:"Synthetic Borrower",kyc_status:"COMPLETED",kyc_submitted_at:"2026-11-01",kyc_review_revision:"revision-a"};
 mocks.read.mockResolvedValueOnce([profile]).mockResolvedValueOnce([{id:"doc-b",document_type:"NRC",validation_status:"VALID"}]);
 mocks.rpc.mockImplementation((name:string) => name === "get_marketplace_kyc_document_extractions"
   ? Promise.resolve({data:[{document_id:"doc-b",document_type:"NRC",extraction_status:"review_required",confidence:0,fields:{},issues:["LOW_OCR_CONFIDENCE"]}],error:null})
   : Promise.resolve({data:null,error:null}));
 mocks.invoke.mockResolvedValue({data:{accepted:true,request_id:"f3090000-0000-4000-8000-000000000098"},error:null});
 render(<UsersKYC/>);
 fireEvent.click(await screen.findByRole("button",{name:"Review evidence"}));
 const process=await screen.findByRole("button",{name:"Run / re-run secure KYC processing"});
 await waitFor(()=>expect(process).toBeEnabled());
 fireEvent.click(process);
 await waitFor(()=>expect(mocks.invoke).toHaveBeenCalledWith("marketplace-kyc-processing-trigger",{body:{user_id:profile.user_id}}));
});
it("shows consistency warnings from authorized evidence without making a decision",async()=>{
 mocks.read.mockResolvedValueOnce([{user_id:"borrower",full_name:"Kalaba Mwansa",nrc_number:"987654/32/1",kyc_status:"IN_REVIEW",kyc_submitted_at:"2026-11-01",kyc_review_revision:"revision-a"}]).mockResolvedValueOnce([{id:"pay-a",document_type:"PAYSLIP",storage_path:"borrower/test.png",pay_period:"2026-10-01",validation_status:"PENDING"}]);
 mocks.download.mockResolvedValue(new Blob(["synthetic"],{type:"image/png"}));
 mocks.parse.mockResolvedValue({layout:"smart_zambia_reference",success:true,full_name:"KALABA MWANSA",nrc_number:"987654/32/1",pay_period:"October 2026",review_flags:[{code:"TOTALS_MISMATCH",message:"Gross earnings minus deductions does not match net pay."}]});
 render(<UsersKYC/>);fireEvent.click(await screen.findByRole("button",{name:"Review evidence"}));
 fireEvent.click(await screen.findByRole("button",{name:"Run OCR / consistency analysis"}));
 await screen.findByText("Gross earnings minus deductions does not match net pay.");
 expect(mocks.download).toHaveBeenCalledWith("pay-a");expect(mocks.rpc.mock.calls.every(([name]) => ["get_financial_analysis_preview", "get_assisted_financial_review", "get_payslip_forensics", "get_marketplace_kyc_document_extractions", "get_marketplace_kyc_final_checks", "get_marketplace_kyc_document_review"].includes(name as string))).toBe(true);
});
it("reports denied evidence access without calling OCR or approving KYC",async()=>{
 mocks.read.mockResolvedValueOnce([{user_id:"borrower",kyc_status:"IN_REVIEW",kyc_submitted_at:"2026-11-01",kyc_review_revision:"revision-a"}]).mockResolvedValueOnce([{id:"pay-a",document_type:"PAYSLIP",storage_path:"borrower/test.png",pay_period:"2026-10-01",validation_status:"PENDING"}]);
 mocks.download.mockRejectedValue(new Error("Document access is unavailable. Check your session or contact an administrator."));
 render(<UsersKYC/>);fireEvent.click(await screen.findByRole("button",{name:"Review evidence"}));
 fireEvent.click(await screen.findByRole("button",{name:"Run OCR / consistency analysis"}));
 await screen.findByText("Document access is unavailable. Check your session or contact an administrator.");
 expect(mocks.parse).not.toHaveBeenCalled();expect(mocks.rpc.mock.calls.every(([name]) => ["get_financial_analysis_preview", "get_assisted_financial_review", "get_payslip_forensics", "get_marketplace_kyc_document_extractions", "get_marketplace_kyc_final_checks", "get_marketplace_kyc_document_review"].includes(name as string))).toBe(true);
});
