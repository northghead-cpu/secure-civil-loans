import { useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { untypedDb } from "@/integrations/supabase/untyped";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { getRecentPayrollPeriods } from "@/lib/payrollPeriods";

type Customer = { user_id: string; full_name: string | null; nrc_number: string | null; kyc_status: string | null; kyc_review_revision: string };
type Details = { fullName: string; nrcNumber: string; phone: string; employer: string; employeeNumber: string };
const empty: Details = { fullName:"",nrcNumber:"",phone:"",employer:"",employeeNumber:"" };
const labels: Record<keyof Details,string> = {fullName:"Full legal name",nrcNumber:"NRC number",phone:"Phone number",employer:"Employer / ministry",employeeNumber:"Employee number"};
type Slot = {key:string;label:string;kind:string;type:string;side?:"FRONT"|"BACK";period?:string};
function slots(): Slot[] {
 return [
  {key:"nrc-front",label:"NRC front",kind:"nrc-front",type:"NRC",side:"FRONT"},
  {key:"nrc-back",label:"NRC back",kind:"nrc-back",type:"NRC",side:"BACK"},
  {key:"bank-statement",label:"Bank statement",kind:"bank-statement",type:"BANK_STATEMENT"},
  {key:"introductory-letter",label:"Introductory letter",kind:"introductory-letter",type:"INTRODUCTORY_LETTER"},
  ...getRecentPayrollPeriods().map(({period,label})=>({key:period,label:"Payslip — "+label,kind:"payslip",type:"PAYSLIP",period})),
 ];
}
export default function AssistedKycIntake({customers,onSaved,allowLegacyReassessment}:{customers:Customer[];onSaved:()=>Promise<void>;allowLegacyReassessment:boolean}) {
 const [details,setDetails]=useState<Details>(empty);
 const [exceptions,setExceptions]=useState<Record<string,string>>({});
 const [email,setEmail]=useState("");
 const [target,setTarget]=useState("");
 const [targetStatus,setTargetStatus]=useState("");
 const [reassessmentReason,setReassessmentReason]=useState("");
 const [files,setFiles]=useState<Record<string,File>>({});
 const [busy,setBusy]=useState(false);
 const [confirmed,setConfirmed]=useState(false);
 const [status,setStatus]=useState("");
 const [createdId,setCreatedId]=useState("");
 const [revision,setRevision]=useState("");
 const [formVersion,setFormVersion]=useState(0);
 const [requestSlots]=useState(slots);
 const uploaded=useRef<Record<string,{file:File;path:string;employee:string}>>({});
 const targetId=createdId||target;
 const isReassessment=targetStatus==="COMPLETED"||targetStatus==="VERIFIED";
 const missing=[...Object.keys(details).filter(k=>!details[k as keyof Details].trim()).map(k=>"field:"+k),...requestSlots.filter(s=>!files[s.key]).map(s=>"doc:"+s.type+(s.side?":"+s.side:"")+(s.period?":"+s.period:""))];
 const skipReasons=Object.fromEntries(missing.map(k=>[k,exceptions[k]||""]));
 const skipValid=isReassessment?missing.length===0:missing.every(k=>(exceptions[k]||"").trim().length>=5);
 const reasonInput=(key:string)=><div className="space-y-1"><Label htmlFor={"skip-"+key}>Skip / Not required — reason</Label><Input id={"skip-"+key} value={exceptions[key]||""} maxLength={500} placeholder="Explain why this item is not required" onChange={e=>{setExceptions(x=>({...x,[key]:e.target.value}));setConfirmed(false);}}/></div>;
 const change=(key:keyof Details,value:string)=>{setDetails(d=>({...d,[key]:value}));setConfirmed(false);};
 const selectTarget=async(id:string)=>{
  setExceptions({});setTarget(id);setTargetStatus(customers.find(c=>c.user_id===id)?.kyc_status??"");setReassessmentReason("");setCreatedId("");setRevision("");setFormVersion(v=>v+1);setFiles({});uploaded.current={};setConfirmed(false);setDetails(empty);
  if(!id)return;
  setBusy(true);
  try {
   const {data,error}=await untypedDb.from("profiles").select("full_name,nrc_number,phone,employer,employee_number,kyc_review_revision").eq("user_id",id).single();
   if(error)throw error;
   setRevision(data.kyc_review_revision);
   setDetails({fullName:data.full_name??"",nrcNumber:data.nrc_number??"",phone:data.phone??"",employer:data.employer??"",employeeNumber:data.employee_number??""});
  } catch {toast.error("Customer details could not load. Select the profile again.");setTarget("");}
  finally {setBusy(false);}
 };
 const extract=async()=>{
  setBusy(true);setStatus("Reading documents…");
  try {
   const next:Partial<Details>={};
   if(files["nrc-front"]){
    const {parseNRC}=await import("@/services/idDocumentParsingService");
    const result=await parseNRC(files["nrc-front"]);
    if(result.full_name)next.fullName=result.full_name;
    if(result.document_number)next.nrcNumber=result.document_number;
   }
   const payslip=requestSlots.find(s=>s.type==="PAYSLIP"&&files[s.key]);
   if(payslip){
    const {parsePayslip}=await import("@/services/payrollParsingService");
    const result=await parsePayslip(files[payslip.key]);
    if(result.full_name&&!next.fullName)next.fullName=result.full_name;
    if(result.nrc_number&&!next.nrcNumber)next.nrcNumber=result.nrc_number;
    if(result.employer)next.employer=result.employer;
    if(result.employee_number)next.employeeNumber=result.employee_number;
   }
   setDetails(d=>Object.fromEntries(Object.entries(d).map(([key,value])=>[key,value||next[key as keyof Details]||""])) as Details);
   setConfirmed(false);
   toast.info("Review all details against the originals. Unreadable fields must be entered manually.");
  } catch {toast.error("Extraction could not finish. Enter the details manually.");}
  finally{setBusy(false);setStatus("");}
 };
 const submit=async()=>{
  if(busy)return;
  if(!confirmed||!skipValid){toast.error(isReassessment?"A full set of current details and all seven documents is required for reassessment.":"Give a reason for each skipped item and confirm the details.");return;}
  if(isReassessment&&reassessmentReason.trim().length<10){toast.error("Enter at least 10 characters explaining why this legacy KYC record is being reassessed.");return;}
  if(!targetId&&!details.fullName.trim()){toast.error("A name is required to create a new customer account.");return;}
  if(!targetId&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())){toast.error("Enter the customer's email address.");return;}
  setBusy(true);
  let id=targetId;
  try {
   if(!id){
    setStatus("Creating customer profile…");
    const {data,error}=await supabase.functions.invoke("admin-create-customer",{body:{email:email.trim(),fullName:details.fullName.trim()}});
    if(error||!data?.user_id)throw new Error("Profile creation failed. If the email already exists, choose the existing customer profile.");
    id=data.user_id;setCreatedId(id);
    if(data.audit_recorded===false)toast.warning("Profile created, but its creation audit needs administrator attention.");
   }
   let expectedRevision=revision;
   if(!expectedRevision){
    const {data:profile,error:profileError}=await untypedDb.from("profiles").select("kyc_review_revision").eq("user_id",id).single();
    if(profileError||!profile)throw new Error("Profile could not load. Keep this form open and retry.");
    expectedRevision=profile.kyc_review_revision;setRevision(expectedRevision);
   }
   const documents=[];
   for(const slot of requestSlots){
    const file=files[slot.key];
    if(!file)continue;
    let cached=uploaded.current[slot.key];
    if(!cached||cached.file!==file||cached.employee!==details.employeeNumber){
     setStatus("Uploading "+slot.label+"…");
     const isPdf=file.type==="application/pdf";
     const body=isPdf?new FormData():file;
     if(body instanceof FormData){body.set("file",file);body.set("employeeNumber",details.employeeNumber.trim());if(slot.period)body.set("payPeriod",slot.period);}
     const reassessmentQuery=isReassessment?"&reassessment=1":"";
     const {data,error}=await supabase.functions.invoke("upload-kyc-document?kind="+slot.kind+"&target_user_id="+encodeURIComponent(id)+reassessmentQuery,{body,headers:isPdf?undefined:{"Content-Type":file.type}});
     if(error||!data?.path){
      let code="";try{code=(await error?.context?.json())?.error||"";}catch{/* unavailable */}
      const messages:Record<string,string>={DOCUMENT_EMPLOYEE_NUMBER_REQUIRED:"Enter the employee number before uploading a password-protected PDF.",DOCUMENT_PASSWORD_OR_PDF_INVALID:"The employee number could not unlock this PDF. Check the number, including leading zeros.",PAYSLIP_EMPLOYEE_OR_MONTH_NOT_FOUND:"The PDF does not contain a readable payslip for this employee and selected month.",PAYSLIP_PASSWORD_OR_PDF_INVALID:"The employee number could not unlock this PDF. Check the number, including leading zeros.",PAYSLIP_EMPLOYEE_AND_MONTH_REQUIRED:"Enter the employee number before uploading a payslip PDF."};
      throw new Error(slot.label+": "+(messages[code]||"Upload failed. Check the document and retry."));
     }
     cached={file,path:data.path,employee:details.employeeNumber};uploaded.current[slot.key]=cached;
    }
    documents.push({document_type:slot.type,document_side:slot.side??null,storage_path:cached.path,pay_period:slot.period??null});
   }
   setStatus("Saving documents for review…");
   const {error}=isReassessment
    ?await untypedDb.rpc("submit_assisted_kyc_reassessment",{_user_id:id,_details:details,_documents:documents,_expected_revision:expectedRevision,_exceptions:{},_reassessment_reason:reassessmentReason.trim()})
    :await untypedDb.rpc("submit_assisted_kyc",{_user_id:id,_details:details,_documents:documents,_expected_revision:expectedRevision,_exceptions:skipReasons});
   if(error)throw new Error(error.message||"The submission could not be saved.");
   toast.success("Customer profile and supplied documents are ready for review.");
   setExceptions({});setRevision("");setTargetStatus("");setReassessmentReason("");setFormVersion(v=>v+1);setDetails(empty);setFiles({});setEmail("");setTarget("");setCreatedId("");setConfirmed(false);uploaded.current={};
   await onSaved();
  } catch(error){toast.error(error instanceof Error?error.message:"Intake failed. Keep this form open and retry.");}
  finally{setBusy(false);setStatus("");}
 };
 return <section className="rounded-lg border bg-card p-5 space-y-4" aria-label="Assisted customer intake">
  <h2 className="text-lg font-semibold">Upload documents for a customer</h2>
  <p className="text-sm text-muted-foreground">Create a customer profile or select an existing profile. Review extracted details, then submit the documents for approval.</p>
  <p className="text-sm text-muted-foreground">Upload the customer's bank statement here as a Riverbanc admin. For payslip PDFs, enter the employee number exactly as issued, including leading zeros. Riverbanc uses it to unlock the file and checks each selected month. You may select the same multi-month PDF in several month slots; only matching pages are uploaded. Scanned pages without readable text require a readable payslip or a recorded skip.</p>
  <fieldset key={formVersion} disabled={busy} className="space-y-4">
   <div><Label htmlFor="assisted-customer">Customer</Label><select id="assisted-customer" className="w-full rounded border bg-background p-2" value={target} disabled={!!createdId} onChange={e=>void selectTarget(e.target.value)}><option value="">Create a new customer profile</option>{customers.filter(c=>c.kyc_status!=="IN_REVIEW" && (allowLegacyReassessment || !["COMPLETED","VERIFIED"].includes(c.kyc_status??""))).map(c=><option key={c.user_id} value={c.user_id}>{c.full_name||"Unnamed customer"} · {c.nrc_number||c.user_id} · {c.kyc_status||"PENDING"}</option>)}</select></div>
   {!target&&<div><Label htmlFor="assisted-email">Customer email</Label><Input id="assisted-email" type="email" maxLength={254} disabled={!!createdId} value={email} onChange={e=>setEmail(e.target.value)}/></div>}
   {createdId&&<p role="status" className="text-sm">Profile created. Retry here to finish uploading for this customer. No account invitation has been sent.</p>}
   {isReassessment&&<div className="rounded border border-amber-500/40 bg-amber-500/5 p-3 space-y-2"><p className="text-sm font-medium">Previously approved profile — full reassessment required</p><p className="text-sm text-muted-foreground">Existing legacy files are not treated as current evidence. Upload all seven required documents and confirm the customer details. This creates a new audited KYC submission; it does not approve the profile.</p><Label htmlFor="reassessment-reason">Reason for reassessment</Label><Input id="reassessment-reason" minLength={10} maxLength={1000} value={reassessmentReason} onChange={e=>setReassessmentReason(e.target.value)} placeholder="Explain why this previously approved profile requires reassessment" /></div>}
   <div className="grid gap-4 md:grid-cols-2">{requestSlots.map(slot=><div key={slot.key}><Label htmlFor={"assisted-"+slot.key}>{slot.label}</Label><Input id={"assisted-"+slot.key} type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={e=>{
    const file=e.target.files?.[0];if(!file)return;
    if(!["application/pdf","image/png","image/jpeg"].includes(file.type)||!file.size||file.size>5*1024*1024){toast.error("Use PDF, PNG or JPEG files up to 5 MB.");e.target.value="";return;}
    setFiles(f=>({...f,[slot.key]:file}));delete uploaded.current[slot.key];setConfirmed(false);
   }}/>{files[slot.key]&&<p className="text-xs text-muted-foreground">{files[slot.key].name}</p>}{!files[slot.key]&&!isReassessment&&reasonInput("doc:"+slot.type+(slot.side?":"+slot.side:"")+(slot.period?":"+slot.period:""))}</div>)}</div>
   <Button type="button" variant="outline" disabled={!files["nrc-front"]&&!files["nrc-back"]&&!requestSlots.some(s=>s.type==="PAYSLIP"&&files[s.key])} onClick={()=>void extract()}>Extract profile details</Button>
   <div className="grid gap-4 md:grid-cols-2">{(Object.keys(labels) as (keyof Details)[]).map(key=><div key={key}><Label htmlFor={"assisted-"+key}>{labels[key]}</Label><Input id={"assisted-"+key} maxLength={key==="employer"?150:key==="phone"?20:key==="fullName"?100:50} value={details[key]} onChange={e=>change(key,e.target.value)}/> {!details[key].trim()&&!isReassessment&&reasonInput("field:"+key)}</div>)}</div>
   <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>I checked the customer details and document months against the originals.</label>
   <p className="text-xs text-muted-foreground">Document extraction suggests fields for review. Uploading does not verify authenticity, record the customer's signature, or authorise subscription deductions or lender sharing.</p>
   <Button type="button" disabled={!confirmed||!skipValid||(isReassessment&&reassessmentReason.trim().length<10)} onClick={()=>void submit()}>{isReassessment?"Submit full reassessment for review":"Create profile and submit for review"}</Button>
  </fieldset>
  {status&&<p role="status">{status}</p>}
 </section>;
}
