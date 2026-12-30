import { useCallback, useEffect, useState } from "react";
import { untypedDb } from "@/integrations/supabase/untyped";
import { Button } from "@/components/ui/button";
type Finding = { code: string; detail: string };
type Result = { status: string; checked_at?: string; result?: { findings?: Finding[]; textless_pages?: number[] } };
const labels: Record<string,string> = {
 pending: "Queued for forensic review. The background worker will process this when its next run starts.",
 processing: "The forensic worker is processing this document.",
 review_required: "Manual review required. Potential document-integrity indicators were found.",
 no_indicators_detected: "No structural manipulation indicators detected. This does not prove authenticity.",
 unsupported: "This file type is not supported by the PDF forensic scanner.",
 error: "The analysis failed. Retry after the worker is available.",
 stale: "The document has changed since analysis. Run a new check.",
 not_checked: "No manipulation check has been run for this document."
};
export function PayslipForensics({documentId}:{documentId:string}) {
 const [result,setResult]=useState<Result|null>(null);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 const load=useCallback(async()=>{
  setBusy(true);setError("");
  try { const {data,error}=await untypedDb.rpc("get_payslip_forensics",{p_document_id:documentId}); if(error||!data)throw error??new Error(); setResult(data as Result); }
  catch { setError("Forensic status could not be loaded."); }
  finally { setBusy(false); }
 },[documentId]);
 useEffect(()=>{void load();},[load]);
 const request=async()=>{
  setBusy(true);setError("");
  try { const {error}=await untypedDb.rpc("request_payslip_forensics",{p_document_id:documentId}); if(error)throw error; await load(); }
  catch { setError("The check could not be queued. Confirm the forensic database migration is applied."); }
  finally { setBusy(false); }
 };
 return <section className="mt-3 space-y-2" aria-label="Payslip manipulation review">
  <div className="flex flex-wrap gap-2">
   <Button size="sm" variant="outline" disabled={busy} onClick={()=>void request()}>{busy?"Submitting…":"Run manipulation check"}</Button>
   <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void load()}>Refresh result</Button>
  </div>
  {result&&<div className="rounded-md border p-3 space-y-1">
   <p className="text-sm font-medium">{labels[result.status]??"Unknown analysis status."}</p>
   {result.checked_at&&<p className="text-xs text-muted-foreground">Last checked: {new Date(result.checked_at).toLocaleString()}</p>}
   {!!result.result?.findings?.length&&<ul className="list-disc pl-5 text-sm">{result.result.findings.map((f,i)=><li key={i}>{f.code}: {f.detail}</li>)}</ul>}
  </div>}
  {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
  <p className="text-xs text-muted-foreground">Advisory structural analysis only. A clear result does not authenticate a payslip or rule out flattened-image edits. Verify with the payroll issuer.</p>
 </section>;
}
