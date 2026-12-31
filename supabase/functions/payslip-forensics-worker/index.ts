import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.50.0';
import { RequestError, readBoundedBytes } from '../_shared/request-security.ts';
import { readR2KycDocument, sha256Hex } from '../_shared/marketplace-r2.ts';
import { validWorkerToken, validResult } from './policy.mjs';

const url=Deno.env.get('SUPABASE_URL')!;
if(url!=='https://zdpeaxkormwjrgllwalq.supabase.co')throw Error('MARKETPLACE_ONLY');
const admin=createClient(url,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,{auth:{persistSession:false,autoRefreshToken:false}});
const workerToken=Deno.env.get('MARKETPLACE_FORENSICS_WORKER_TOKEN')??'';
const TOKEN=/^[A-Za-z0-9_-]{43,128}$/;
const headers={'Content-Type':'application/json','Cache-Control':'no-store, private','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const reply=(status:number,body:unknown)=>new Response(JSON.stringify(body),{status,headers});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async(req)=>{
 if(req.headers.has('origin'))return reply(403,{error:'SERVER_ONLY'});
 if(req.method!=='POST')return reply(405,{error:'POST_REQUIRED'});
 if(!TOKEN.test(workerToken))return reply(503,{error:'WORKER_NOT_CONFIGURED'});
 const token=req.headers.get('authorization')?.match(/^Bearer (\\S+)$/)?.[1]??'';
 if(!validWorkerToken(token,workerToken))return reply(401,{error:'INVALID_WORKER_IDENTITY'});
 try{
  if(req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(415,{error:'JSON_REQUIRED'});
  const body=JSON.parse(new TextDecoder().decode(await readBoundedBytes(req,32768,5000)));
  if(!['claim','read','complete'].includes(body.action))return reply(400,{error:'INVALID_ACTION'});
  if(!UUID.test(body.run_id??''))return reply(400,{error:'INVALID_RUN_ID'});
  if(body.action!=='claim'&&(!UUID.test(body.id)||!UUID.test(body.lease)))return reply(400,{error:'INVALID_LEASE'});
  if(body.action==='complete'&&!validResult(body.result))return reply(400,{error:'INVALID_RESULT'});
  const {data,error}=await admin.rpc('payslip_forensics_worker',{
   p_action:body.action,
   p_job_id:body.id??null,
   p_lease:body.lease??null,
   p_result:body.action==='complete'?{...body.result,worker_run:body.run_id,engine:'PDF Forensics Suite 1.2.0 / Riverbanc v1'}:null
  });
  if(error)return reply(409,{error:'JOB_UNAVAILABLE'});
  if(body.action!=='read')return reply(200,data);
  if(!data||data.size<1||data.size>5242880||!data.version||!data.sha256
    ||!UUID.test(data.document_id)||!UUID.test(data.owner_id))return reply(409,{error:'SOURCE_UNAVAILABLE'});
  let bytes:Uint8Array;
  if(data.provider==='cloudflare_r2'){
   const gatewayUrl=Deno.env.get('MARKETPLACE_KYC_GATEWAY_URL')??'';
   const serviceToken=Deno.env.get('MARKETPLACE_KYC_SERVICE_TOKEN')??'';
   if(!gatewayUrl||!serviceToken||data.bucket!=='riverbanc-marketplace-documents-primary')return reply(503,{error:'R2_CONFIGURATION_REQUIRED'});
   const result=await readR2KycDocument({
    gatewayUrl,serviceToken,documentId:data.document_id,ownerId:data.owner_id,
    storagePath:data.path,version:data.version,maxBytes:5242880,
    expectedSha256:data.sha256,purpose:'read'
   });
   bytes=result.bytes;
  }else if(data.provider==='supabase'&&data.bucket==='kyc-documents'){
   const {data:blob,error:denied}=await admin.storage.from('kyc-documents').download(data.path);
   if(denied||!blob||blob.size!==data.size)return reply(409,{error:'SOURCE_UNAVAILABLE'});
   bytes=new Uint8Array(await blob.arrayBuffer());
  }else return reply(409,{error:'SOURCE_UNAVAILABLE'});
  if(bytes.byteLength!==data.size||await sha256Hex(bytes)!==data.sha256)return reply(409,{error:'SOURCE_INTEGRITY_FAILED'});
  const {data:latest,error:changed}=await admin.rpc('payslip_forensics_worker',{p_action:'read',p_job_id:body.id,p_lease:body.lease});
  if(changed||latest?.version!==data.version||latest?.sha256!==data.sha256
    ||latest?.provider!==data.provider||latest?.size!==data.size)return reply(409,{error:'SOURCE_CHANGED'});
  return new Response(new Blob([bytes.slice().buffer as ArrayBuffer],{type:'application/pdf'}),{
   headers:{...headers,'Content-Type':'application/pdf'}
  });
 }catch(e){return e instanceof RequestError?reply(e.status,{error:e.code}):reply(503,{error:'WORKER_UNAVAILABLE'});}
});
