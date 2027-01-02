import { extractPdfText, selectPayslipMonth, unlockPdf } from "./payslip-pdf.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { corsHeadersFor } from "../_shared/cors.ts";
import { RequestError, readBoundedBytes } from "../_shared/request-security.ts";
import { validateDocument, MAX_DOCUMENT_BYTES } from "./validate.ts";
import { deleteMarketplaceOrphan, putMarketplaceDocument, type MarketplaceDocumentKind } from "./storage-client.ts";

Deno.serve(async (req: Request) => {
  const cors=corsHeadersFor(req,"POST");
  const url=Deno.env.get("SUPABASE_URL")!;
  const json=(status:number,error:unknown)=>new Response(JSON.stringify(error),{status,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  if(req.method!=="POST")return json(405,{error:"METHOD_NOT_ALLOWED"});
  try {
    const header=req.headers.get("authorization");
    if(!header?.startsWith("Bearer "))return json(401,{error:"AUTH_REQUIRED"});
    const client=createClient(url,Deno.env.get("SUPABASE_ANON_KEY")!,{global:{headers:{Authorization:header}},auth:{persistSession:false,autoRefreshToken:false}});
    const {data:{user},error}=await client.auth.getUser(header.slice(7));
    if(error||!user)return json(401,{error:"AUTH_REQUIRED"});
    // Read the target before selecting the invoker guard. Borrower uploads,
    // normal assisted uploads and legacy reassessments have distinct server-side
    // authorization paths; never require a borrower session for staff uploads.
    const target=new URL(req.url).searchParams.get("target_user_id");
    const ownerId=target??user.id;
    const kind=new URL(req.url).searchParams.get("kind");
    const reassessment=new URL(req.url).searchParams.get("reassessment")==="1";
    if(!["nrc","nrc-front","nrc-back","payslip","introductory-letter","bank-statement"].includes(kind??""))return json(400,{error:"INVALID_DOCUMENT_KIND"});
    if((kind==="bank-statement"||reassessment)&&!target)return json(403,{error:"UPLOAD_NOT_AUTHORIZED"});
    const checkTarget=()=>reassessment
      ? client.rpc("require_assisted_kyc_reassessment_target",{_user_id:target!})
      : kind==="bank-statement"
        ? client.rpc("require_manual_bank_statement_target",{_user_id:target!})
        : target
          ? client.rpc("require_assisted_kyc_target",{_user_id:target})
          : client.rpc("require_document_upload_session");
    const {error:targetError}=await checkTarget();
    if(targetError)return json(403,{error:"UPLOAD_NOT_AUTHORIZED"});
    if(req.headers.get("content-encoding") && req.headers.get("content-encoding")!=="identity")return json(415,{error:"CONTENT_ENCODING_NOT_SUPPORTED"});
    let mime=req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()??"";
    const multipart=mime==="multipart/form-data";
    if(!multipart&&!["application/pdf","image/jpeg","image/png"].includes(mime))return json(415,{error:"UNSUPPORTED_DOCUMENT_TYPE"});
    const admin=createClient(url,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
    const {data:quota,error:quotaError}=await admin.rpc("consume_edge_request",{p_user_id:user.id,p_function_name:"upload-kyc-document",p_nonce:crypto.randomUUID()});
    if(quotaError||!quota||typeof quota.allowed!=="boolean")return json(503,{error:"UPLOAD_UNAVAILABLE"});
    if(!quota.allowed)return json(429,{error:"UPLOAD_RATE_LIMIT"});
    let employee="",period="";
    let input:Uint8Array;
    if(multipart){
      const body=await readBoundedBytes(req,MAX_DOCUMENT_BYTES+8192,10000);
      const form=await new Response(new Uint8Array(body).buffer,{headers:{"Content-Type":req.headers.get("content-type")!}}).formData();
      const file=form.get("file");
      if(!(file instanceof File)||file.type!=="application/pdf")return json(400,{error:"PDF_FILE_REQUIRED"});
      employee=String(form.get("employeeNumber")??"").trim();
      period=String(form.get("payPeriod")??"");
      input=new Uint8Array(await file.arrayBuffer());mime="application/pdf";
    }else input=await readBoundedBytes(req,MAX_DOCUMENT_BYTES,10000);
    type ValidatedUpload = Awaited<ReturnType<typeof validateDocument>> & { source_pages?: number[]; pay_period?: string };
    const document:ValidatedUpload=multipart&&kind==="payslip"
      ? await selectPayslipMonth(input,employee,period)
      : multipart
        ? await validateDocument(await unlockPdf(input,employee),"application/pdf")
        : await validateDocument(input,mime);
    if(new URL(req.url).searchParams.get("validate_only")==="1"){
      if(kind!=="payslip"||!multipart)return json(400,{error:"PDF_PAYSLIP_REQUIRED"});
      if(!document.pay_period||!document.source_pages?.length)return json(422,{error:"PAYSLIP_VALIDATION_FAILED"});
      return json(200,{valid:true,pay_period:document.pay_period,source_pages:document.source_pages});
    }
    if(new URL(req.url).searchParams.get("extract_only")==="1"){
      if(!multipart||mime!=="application/pdf")return json(415,{error:"PDF_REQUIRED_FOR_TEXT_EXTRACTION"});
      const {error:extractAccessError}=await checkTarget();
      if(extractAccessError)return json(403,{error:"UPLOAD_NOT_AUTHORIZED"});
      const extractedText=await extractPdfText(document.bytes);
      return json(200,{text:extractedText,extraction:"PDF_TEXT",manual_review_required:!extractedText.trim()});
    }
    const {error:changedAccess}=await checkTarget();
    if(changedAccess)return json(403,{error:"UPLOAD_NOT_AUTHORIZED"});
    const path=`${ownerId}/${kind}-${Date.now()}.${document.extension}`;
    const gatewayUrl=Deno.env.get("MARKETPLACE_KYC_GATEWAY_URL")??"";
    const serviceToken=Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN")??"";
    if(!gatewayUrl||serviceToken.length<43)return json(503,{error:"UPLOAD_UNAVAILABLE"});
    let stored;
    try{
      stored=await putMarketplaceDocument({
        gatewayUrl,serviceToken,ownerId,
        kind:kind as MarketplaceDocumentKind,
        storagePath:path,
        contentType:document.mime,
        bytes:document.bytes,
      });
    }catch{
      return json(503,{error:"UPLOAD_UNAVAILABLE"});
    }
    if(kind==="bank-statement"){
      const {error:recordError}=reassessment
        ? await client.rpc("record_manual_bank_statement_reassessment",{_user_id:ownerId,_storage_path:path})
        : target
          ? await client.rpc("record_manual_bank_statement",{_user_id:ownerId,_storage_path:path})
          : await client.rpc("record_borrower_bank_statement",{_storage_path:path});
      if(recordError){
        try{await deleteMarketplaceOrphan({gatewayUrl,serviceToken,ownerId,storagePath:path});}catch{/* retain server audit/cleanup state; never delete an unverified object */}
        return json(recordError.code==="42501"?403:503,{error:recordError.code==="42501"?"UPLOAD_NOT_AUTHORIZED":"UPLOAD_UNAVAILABLE"});
      }
    }
    return json(201,{
      path,mime:document.mime,size:document.bytes.byteLength,
      storage_provider:stored.storage_provider,storage_bucket:stored.storage_bucket,
      storage_version:stored.storage_version,storage_etag:stored.storage_etag,sha256:stored.sha256
    });
  } catch(error) {
    if(error instanceof RequestError)return json(error.status,{error:error.code});
    return json(500,{error:"UPLOAD_FAILED"});
  }
});
