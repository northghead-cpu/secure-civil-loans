const MAX_BYTES=5*1024*1024;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX=/^[0-9a-f]{64}$/;
const ALLOWED_TYPES=new Set(["application/pdf","image/jpeg","image/png"]);
const ALLOWED_KINDS=new Set(["NRC","GOV_ID","PAYSLIP","INTRODUCTORY_LETTER","BANK_STATEMENT"]);
const ALLOWED_ORIGINS=new Set(["https://riverbanc.co.zm","https://www.riverbanc.co.zm","https://riverbanc-tech-git-main-riverbank1.vercel.app","https://riverbanc-tech-riverbank1.vercel.app"]);
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"}});
const equal=(a,b)=>{if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let x=0;for(let i=0;i<a.length;i++)x|=a.charCodeAt(i)^b.charCodeAt(i);return x===0;};
async function sha(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");}
async function bytesBounded(request,limit){const length=request.headers.get("content-length");if(length!==null&&(!/^\d+$/.test(length)||Number(length)>limit))throw Error("SIZE_LIMIT");const reader=request.body?.getReader();if(!reader)throw Error("BODY_REQUIRED");const chunks=[];let size=0;try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit)throw Error("SIZE_LIMIT");chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}const out=new Uint8Array(size);let at=0;for(const chunk of chunks){out.set(chunk,at);at+=chunk.byteLength;}return out;}
function contentValid(bytes,mime){if(mime==="application/pdf")return bytes.length>=8&&new TextDecoder().decode(bytes.slice(0,5))==="%PDF-";if(mime==="image/jpeg")return bytes.length>=4&&bytes[0]===255&&bytes[1]===216&&bytes.at(-2)===255&&bytes.at(-1)===217;if(mime==="image/png")return bytes.length>=33&&[137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v);return false;}
async function supabaseUser(token,env){const res=await fetch(env.SUPABASE_URL+"/auth/v1/user",{headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:token},signal:AbortSignal.timeout(10000)});if(!res.ok)return null;const user=await res.json();return typeof user.id==="string"?user:null;}
async function registry(env,operation,body){const res=await fetch(env.SUPABASE_URL+"/rest/v1/rpc/"+operation,{method:"POST",headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:"Bearer "+env.MARKETPLACE_KYC_SERVICE_TOKEN,"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});if(!res.ok)throw Error("REGISTRY_OPERATION_FAILED");return res.json();}
function validKey(owner,key){return typeof owner==="string"&&UUID.test(owner)&&typeof key==="string"&&key.startsWith(owner+"/")&&key.length<=512&&!key.includes("..")&&!key.startsWith("/")&&key.split("/").length===2&&/^[a-z0-9-]+-[0-9]{13}\.(pdf|png|jpe?g)$/.test(key.split("/")[1]);}
function cors(request){const origin=request.headers.get("origin");if(origin&&!ALLOWED_ORIGINS.has(origin))return null;return{...(origin?{"Access-Control-Allow-Origin":origin}:{}),"Access-Control-Allow-Methods":"GET,POST,OPTIONS","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Max-Age":"600","Vary":"Origin"};}
export default{
 async fetch(request,env){
  const headers=cors(request);if(!headers)return json({error:"ORIGIN_NOT_ALLOWED"},403);
  if(request.method==="OPTIONS")return new Response(null,{status:204,headers});
  const url=new URL(request.url);
  if(request.method==="GET"&&url.pathname==="/health")return json({service:"riverbanc-mobile-document-gateway",status:"ok"},200);
  if(url.pathname.startsWith("/marketplace/"))return marketplace(request,env,url);
  const token=request.headers.get("authorization")?.match(/^Bearer [A-Za-z0-9._~-]+$/)?.[0];
  if(!token)return json({error:"AUTH_REQUIRED"},401);
  const user=await supabaseUser(token,env).catch(()=>null);if(!user)return json({error:"AUTH_REQUIRED"},401);
  if(request.method==="GET"&&url.pathname==="/documents"){try{return json({documents:await legacyRpc("list_my_mobile_documents",token,env)},200);}catch{return json({error:"DOCUMENT_STATUS_UNAVAILABLE"},503);}}
  if(request.method!=="POST"||url.pathname!=="/upload")return json({error:"NOT_FOUND"},404);
  return legacyUpload(request,env,headers,token,user);
 },
};
async function legacyRpc(name,token,env){const res=await fetch(env.SUPABASE_URL+"/rest/v1/rpc/"+name,{method:"POST",headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:token,"Content-Type":"application/json"},body:"{}",signal:AbortSignal.timeout(10000)});if(!res.ok)throw Error("RPC_FAILED");return res.json();}
async function legacyUpload(request,env,headers,token,user){
 const kind=request.headers.get("x-document-kind")||"",mime=(request.headers.get("content-type")||"").split(";")[0].trim().toLowerCase(),period=request.headers.get("x-pay-period");
 if(!new Set(["nrc-front","nrc-back","payslip","introductory-letter"]).has(kind))return json({error:"INVALID_DOCUMENT_KIND"},400);
 if(!ALLOWED_TYPES.has(mime))return json({error:"UNSUPPORTED_DOCUMENT_TYPE"},415);
 if(kind==="payslip"?!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(period||""):period!==null)return json({error:"INVALID_PAY_PERIOD"},400);
 let bytes;try{bytes=await bytesBounded(request,MAX_BYTES);}catch(error){return json({error:error.message==="SIZE_LIMIT"?"DOCUMENT_SIZE_LIMIT":"INVALID_DOCUMENT_BODY",},error.message==="SIZE_LIMIT"?413:400);}
 if(!contentValid(bytes,mime))return json({error:"INVALID_DOCUMENT_CONTENT"},422);
 const digest=await sha(bytes),id=crypto.randomUUID(),key="quarantine/"+user.id+"/"+id;let saved;
 try{const q=await legacyRpc("consume_my_mobile_document_upload",token,env);if(q?.allowed!==true)return json({error:"UPLOAD_RATE_LIMIT"},429);
  saved=await env.MOBILE_DOCUMENTS.put(key,bytes,{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:mime,cacheControl:"private, no-store"},customMetadata:{owner_id:user.id,document_kind:kind,pay_period:period||"",sha256:digest,scan_status:"pending"}});
  const check=await env.MOBILE_DOCUMENTS.get(key);if(!check||check.etag!==saved.etag||check.size!==bytes.length||await sha(new Uint8Array(await check.arrayBuffer()))!==digest)throw Error("R2_READBACK_MISMATCH");
  const row=await legacyRegister(token,env,{p_object_key:key,p_document_kind:kind,p_content_type:mime,p_byte_size:bytes.length,p_etag:saved.etag,p_sha256:digest,p_pay_period:period||null});
  return json({document:row?.[0]||row,scan_status:"pending",message:"Document received. It remains quarantined until security scanning is complete."},202);
 }catch{if(saved)await env.MOBILE_DOCUMENTS.delete(key).catch(()=>{});return json({error:"DOCUMENT_UPLOAD_UNAVAILABLE"},503);}
}
async function legacyRegister(token,env,body){const res=await fetch(env.SUPABASE_URL+"/rest/v1/rpc/register_mobile_document",{method:"POST",headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:token,"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});if(!res.ok)throw Error("REGISTER_FAILED");return res.json();}
async function marketplace(request,env,url){
 const supplied=request.headers.get("authorization")||"";
 if(!env.MARKETPLACE_KYC_SERVICE_TOKEN||!equal(supplied,"Bearer "+env.MARKETPLACE_KYC_SERVICE_TOKEN))return json({error:"AUTH_REQUIRED"},401);
 if(request.method!=="POST"||request.headers.get("origin"))return json({error:"SERVER_WORKER_ONLY"},403);
 if(request.headers.get("content-type")?.split(";")[0]!=="application/json")return json({error:"JSON_REQUIRED"},415);
 let body;try{const raw=await bytesBounded(request,8192);body=JSON.parse(new TextDecoder().decode(raw));}catch{return json({error:"INVALID_REQUEST"},400);}
 try{
  if(url.pathname==="/marketplace/upload"){
   const {document_id,owner_id,object_key,document_type,content_type,bytes_base64}=body;
   if(!UUID.test(document_id||"")||!UUID.test(owner_id||"")||!validKey(owner_id,object_key)||!ALLOWED_KINDS.has(document_type)||!ALLOWED_TYPES.has(content_type)||typeof bytes_base64!=="string"||bytes_base64.length>Math.ceil(MAX_BYTES*4/3)+4)return json({error:"INVALID_UPLOAD"},400);
   const binary=atob(bytes_base64);if(binary.length<1||binary.length>MAX_BYTES)return json({error:"DOCUMENT_SIZE_LIMIT"},413);
   const bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));if(!contentValid(bytes,content_type))return json({error:"INVALID_DOCUMENT_CONTENT"},422);
   const digest=await sha(bytes);
   const registered=await registry(env,"marketplace_kyc_r2_authorize_upload",{p_document_id:document_id,p_owner_id:owner_id,p_document_type:document_type,p_object_key:object_key,p_content_type:content_type,p_byte_size:bytes.length,p_sha256:digest});
   if(!registered?.authorized)return json({error:"UPLOAD_NOT_AUTHORIZED"},403);
   const result=await env.MOBILE_DOCUMENTS.put(object_key,bytes,{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:content_type,cacheControl:"private, no-store"},customMetadata:{owner_id,document_id,document_type,sha256:digest,scan_status:"pending"}});
   const check=await env.MOBILE_DOCUMENTS.get(object_key);if(!check||check.etag!==result.etag||check.size!==bytes.length)throw Error("R2_READBACK_MISMATCH");
   const reread=new Uint8Array(await check.arrayBuffer());if(await sha(reread)!==digest)throw Error("R2_READBACK_MISMATCH");
   return json({document_id,object_key,storage_provider:"cloudflare_r2",storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:check.etag,storage_etag:check.etag,byte_length:bytes.length,sha256:digest},201);
  }
  if(url.pathname==="/marketplace/read"||url.pathname==="/marketplace/verify"){
   const {document_id,owner_id,object_key,version}=body;
   if(!UUID.test(document_id||"")||!UUID.test(owner_id||"")||!validKey(owner_id,object_key)||typeof version!=="string"||version.length>128)return json({error:"INVALID_READ"},400);
   const current=await registry(env,"marketplace_kyc_r2_authorize_read",{p_document_id:document_id,p_owner_id:owner_id,p_object_key:object_key,p_version:version});
   if(!current?.authorized)return json({error:"DOCUMENT_NOT_AUTHORIZED"},404);
   const object=await env.MOBILE_DOCUMENTS.get(object_key);if(!object||object.etag!==version||object.customMetadata?.owner_id!==owner_id||object.customMetadata?.document_id!==document_id)return json({error:"SOURCE_CHANGED"},409);
   const bytes=new Uint8Array(await object.arrayBuffer());if(bytes.length!==object.size||bytes.length>12*1024*1024)return json({error:"INVALID_SOURCE_SIZE"},409);
   const digest=await sha(bytes);if(digest!==object.customMetadata?.sha256)return json({error:"SOURCE_INTEGRITY_FAILED"},409);
   const fresh=await env.MOBILE_DOCUMENTS.head(object_key);if(!fresh||fresh.etag!==version)return json({error:"SOURCE_CHANGED"},409);
   if(url.pathname==="/marketplace/verify")return json({document_id,version,sha256:digest,byte_length:bytes.length,verified:true},200);
   return new Response(bytes,{status:200,headers:{"Content-Type":"application/octet-stream","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Document-SHA256":digest,"X-Document-Version":version}});
  }
  if(url.pathname==="/marketplace/delete"){
   const {document_id,owner_id,object_key,version}=body;
   if(!UUID.test(document_id||"")||!UUID.test(owner_id||"")||!validKey(owner_id,object_key)||typeof version!=="string")return json({error:"INVALID_DELETE"},400);
   const auth=await registry(env,"marketplace_kyc_r2_authorize_delete",{p_document_id:document_id,p_owner_id:owner_id,p_object_key:object_key,p_version:version});
   if(!auth?.authorized||auth?.newly_created!==true)return json({error:"DELETE_NOT_AUTHORIZED"},403);
   const current=await env.MOBILE_DOCUMENTS.head(object_key);if(!current||current.etag!==version)return json({error:"SOURCE_CHANGED"},409);
   await env.MOBILE_DOCUMENTS.delete(object_key);return json({deleted:true,document_id},200);
  }
  return json({error:"NOT_FOUND"},404);
 }catch(error){return json({error:/^R2_/.test(error?.message||"")?error.message:"MARKETPLACE_STORAGE_UNAVAILABLE"},503);}
}
