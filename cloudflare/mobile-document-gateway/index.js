const ALLOWED_ORIGINS=new Set(["https://riverbanc.co.zm","https://www.riverbanc.co.zm","https://riverbanc-tech-git-main-riverbank1.vercel.app","https://riverbanc-tech-riverbank1.vercel.app"]);const MAX_BYTES=5*1024*1024;const KINDS=new Set(["nrc-front","nrc-back","payslip","introductory-letter"]);const TYPES=new Set(["application/pdf","image/jpeg","image/png"]);
function cors(req){const o=req.headers.get("origin");if(o&&!ALLOWED_ORIGINS.has(o))return null;return{...(o?{"Access-Control-Allow-Origin":o}:{}),"Access-Control-Allow-Methods":"GET,POST,OPTIONS","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-document-kind, x-pay-period","Access-Control-Max-Age":"600","Vary":"Origin"}}
function json(d,s,h){return new Response(JSON.stringify(d),{status:s,headers:{...h,"Content-Type":"application/json","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"}})}
function bearer(r){const v=r.headers.get("authorization")||"";return/^Bearer [A-Za-z0-9._~-]+$/.test(v)?v:null}
async function userFor(t,e){const r=await fetch(e.SUPABASE_URL+"/auth/v1/user",{headers:{apikey:e.SUPABASE_PUBLISHABLE_KEY,authorization:t},signal:AbortSignal.timeout(10000)});if(!r.ok)return null;const u=await r.json();return typeof u.id==="string"?u:null}
async function rpc(n,t,e,b){const r=await fetch(e.SUPABASE_URL+"/rest/v1/rpc/"+n,{method:"POST",headers:{apikey:e.SUPABASE_PUBLISHABLE_KEY,authorization:t,"Content-Type":"application/json"},body:JSON.stringify(b||{}),signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error("REGISTRY_OPERATION_FAILED");return r.json()}
async function readBody(r,m){const l=r.headers.get("content-length");if(l!==null&&(!/^\d+$/.test(l)||Number(l)>m))throw Error("SIZE_LIMIT");const rd=r.body?.getReader();if(!rd)throw Error("EMPTY_BODY");const cs=[];let z=0;try{for(;;){const{done,value}=await rd.read();if(done)break;z+=value.byteLength;if(z>m)throw Error("SIZE_LIMIT");cs.push(value)}}finally{await rd.cancel().catch(()=>{})}const b=new Uint8Array(z);let o=0;for(const c of cs){b.set(c,o);o+=c.byteLength}return b}
function valid(b,t){if(t==="application/pdf")return b.length>=8&&new TextDecoder().decode(b.slice(0,5))==="%PDF-";if(t==="image/jpeg")return b.length>=4&&b[0]===255&&b[1]===216&&b[b.length-2]===255&&b[b.length-1]===217;if(t==="image/png")return b.length>=33&&[137,80,78,71,13,10,26,10].every((v,i)=>b[i]===v);return false}
async function sha(b){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",b)),v=>v.toString(16).padStart(2,"0")).join("")}
export default{async fetch(req,env){const h=cors(req);if(!h)return json({error:"ORIGIN_NOT_ALLOWED"},403,{});if(req.method==="OPTIONS")return new Response(null,{status:204,headers:h});const u=new URL(req.url);if(u.pathname.startsWith("/marketplace/"))return marketplaceRoute(req,env,u,h);if(req.method==="GET"&&u.pathname==="/health")return json({service:"riverbanc-mobile-document-gateway",status:"ok"},200,h);const t=bearer(req);if(!t)return json({error:"AUTH_REQUIRED"},401,h);const user=await userFor(t,env).catch(()=>null);if(!user)return json({error:"AUTH_REQUIRED"},401,h);if(req.method==="GET"&&u.pathname==="/documents"){try{return json({documents:await rpc("list_my_mobile_documents",t,env)},200,h)}catch{return json({error:"DOCUMENT_STATUS_UNAVAILABLE"},503,h)}}if(req.method!=="POST"||u.pathname!=="/upload")return json({error:"NOT_FOUND"},404,h);const k=req.headers.get("x-document-kind")||"",m=(req.headers.get("content-type")||"").split(";")[0].trim().toLowerCase(),period=req.headers.get("x-pay-period");if(!KINDS.has(k))return json({error:"INVALID_DOCUMENT_KIND"},400,h);if(!TYPES.has(m))return json({error:"UNSUPPORTED_DOCUMENT_TYPE"},415,h);if(k==="payslip"?!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(period||""):period!==null)return json({error:"INVALID_PAY_PERIOD"},400,h);if(req.headers.get("content-encoding")&&req.headers.get("content-encoding")!=="identity")return json({error:"UNSUPPORTED_CONTENT_ENCODING"},415,h);const quota=await rpc("consume_my_mobile_document_upload",t,env,{p_nonce:crypto.randomUUID()}).catch(()=>null);if(!quota||quota.allowed!==true)return json({error:quota?"UPLOAD_RATE_LIMIT":"UPLOAD_UNAVAILABLE"},quota?429:503,h);let b;try{b=await readBody(req,MAX_BYTES)}catch(e){return json({error:e.message==="SIZE_LIMIT"?"DOCUMENT_SIZE_LIMIT":"INVALID_DOCUMENT_BODY"},e.message==="SIZE_LIMIT"?413:400,h)}if(!valid(b,m))return json({error:"INVALID_DOCUMENT_CONTENT"},422,h);const digest=await sha(b),id=crypto.randomUUID(),key="quarantine/"+user.id+"/"+id;let saved;try{saved=await env.MOBILE_DOCUMENTS.put(key,b,{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:m,cacheControl:"private, no-store"},customMetadata:{owner_id:user.id,document_kind:k,pay_period:period||"",sha256:digest,scan_status:"pending"}});const check=await env.MOBILE_DOCUMENTS.get(key);if(!check||check.etag!==saved.etag||check.size!==b.byteLength)throw Error("R2_READBACK_MISMATCH");const readback=new Uint8Array(await check.arrayBuffer());if(await sha(readback)!==digest)throw Error("R2_READBACK_INTEGRITY");const row=await rpc("register_mobile_document",t,env,{p_object_key:key,p_document_kind:k,p_content_type:m,p_byte_size:b.byteLength,p_etag:saved.etag,p_sha256:digest,p_pay_period:period||null});return json({document:row[0]||row,scan_status:"pending",message:"Document received. It remains quarantined until security scanning is complete."},202,h)}catch{if(saved)await env.MOBILE_DOCUMENTS.delete(key).catch(()=>{});return json({error:"DOCUMENT_UPLOAD_UNAVAILABLE"},503,h)}}};

function timingSafeStringEqual(a,b){if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0}
async function marketplaceRegistry(env,body){
 const token=env.MARKETPLACE_KYC_SERVICE_TOKEN;
 if(!token||token.length<43||token.length>128)throw Error("REGISTRY_NOT_CONFIGURED");
 const response=await fetch(env.SUPABASE_URL+"/functions/v1/marketplace-kyc-r2-registry",{
  method:"POST",
  headers:{"Content-Type":"application/json","Cache-Control":"no-store","apikey":env.SUPABASE_PUBLISHABLE_KEY,"x-marketplace-token":token},
  body:JSON.stringify(body),
  redirect:"error",
  signal:AbortSignal.timeout(12000)
 });
 if(!response.ok)throw Error("REGISTRY_OPERATION_FAILED");
 return response.json();
}
async function marketplaceReadBody(request,limit){
 const length=request.headers.get("content-length");
 if(length!==null&&(!/^\d+$/.test(length)||Number(length)>limit))throw Error("SIZE_LIMIT");
 const reader=request.body?.getReader();if(!reader)throw Error("EMPTY_BODY");
 const chunks=[];let size=0;
 try{for(;;){const{done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit)throw Error("SIZE_LIMIT");chunks.push(value)}}finally{await reader.cancel().catch(()=>{})}
 const result=new Uint8Array(size);let offset=0;for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.byteLength;}return result;
}
function marketplaceValidContent(bytes,mime){
 if(mime==="application/pdf")return bytes.length>=8&&new TextDecoder().decode(bytes.slice(0,5))==="%PDF-";
 if(mime==="image/jpeg")return bytes.length>=4&&bytes[0]===255&&bytes[1]===216&&bytes[bytes.length-2]===255&&bytes[bytes.length-1]===217;
 if(mime==="image/png")return bytes.length>=33&&[137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v);
 return false;
}
async function marketplaceSha256(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("")}
function marketplaceValidKey(owner,key){
 return typeof owner==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(owner)
  &&typeof key==="string"&&key.startsWith(owner+"/")&&key.length<=512&&!key.includes("..")
  &&key.split("/").length===2&&/^(nrc|nrc-front|nrc-back|gov-id|payslip|introductory-letter|bank-statement)-[0-9]{13}\.(pdf|png|jpe?g)$/.test(key.split("/")[1]);
}
async function marketplaceRoute(request,env,url,corsHeaders){
 const token=env.MARKETPLACE_KYC_SERVICE_TOKEN;
 const supplied=request.headers.get("authorization")||"";
 if(!token||token.length<43||token.length>128)return json({error:"MARKETPLACE_GATEWAY_NOT_CONFIGURED"},503,corsHeaders);
 if(!timingSafeStringEqual(supplied,"Bearer "+token))return json({error:"AUTH_REQUIRED"},401,corsHeaders);
 if(request.headers.get("origin"))return json({error:"SERVER_WORKER_ONLY"},403,corsHeaders);
 if(request.method!=="POST")return json({error:"POST_REQUIRED"},405,corsHeaders);
 if(request.headers.get("content-type")?.split(";")[0]!=="application/json")return json({error:"JSON_REQUIRED"},415,corsHeaders);
 let body;try{body=JSON.parse(new TextDecoder().decode(await marketplaceReadBody(request,7*1024*1024)))}catch(error){return json({error:error.message==="SIZE_LIMIT"?"REQUEST_TOO_LARGE":"INVALID_REQUEST"},error.message==="SIZE_LIMIT"?413:400,corsHeaders)}
 try{
  if(url.pathname==="/marketplace/upload"){
   const {owner_id,document_type,content_type,storage_path,bytes_base64,pay_period,document_side,document_id,migration}=body;
   if(!marketplaceValidKey(owner_id,storage_path)||!["NRC","GOV_ID","PAYSLIP","INTRODUCTORY_LETTER","BANK_STATEMENT"].includes(document_type)||!["application/pdf","image/jpeg","image/png"].includes(content_type)||typeof bytes_base64!=="string"||bytes_base64.length>Math.ceil(5*1024*1024*4/3)+4)return json({error:"INVALID_UPLOAD"},400,corsHeaders);
   const extension=storage_path.slice(storage_path.lastIndexOf(".")+1).toLowerCase();
   const expectedContentType=extension==="pdf"?"application/pdf":extension==="png"?"image/png":(["jpg","jpeg"].includes(extension)?"image/jpeg":null);
   if(expectedContentType!==content_type)return json({error:"DOCUMENT_EXTENSION_MIME_MISMATCH"},415,corsHeaders);
   if(document_type==="PAYSLIP"?(pay_period!=null&&!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(pay_period)):pay_period!=null)return json({error:"INVALID_PAY_PERIOD"},400,corsHeaders);
   if(document_type==="NRC"?(document_side!=null&&!["FRONT","BACK"].includes(document_side)):document_side!=null)return json({error:"INVALID_DOCUMENT_SIDE"},400,corsHeaders);
   let bytes;try{const binary=atob(bytes_base64);bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));}catch{return json({error:"INVALID_BASE64"},400,corsHeaders)}
   if(!bytes.length||bytes.length>5*1024*1024)return json({error:"DOCUMENT_SIZE_LIMIT"},413,corsHeaders);
   if(!marketplaceValidContent(bytes,content_type))return json({error:"INVALID_DOCUMENT_CONTENT"},422,corsHeaders);
   const digest=await marketplaceSha256(bytes);
   const isMigration=migration===true&&typeof document_id==="string";
   if(migration===true&&!isMigration)return json({error:"INVALID_MIGRATION_REFERENCE"},400,corsHeaders);
   const reservation=await marketplaceRegistry(env,{action:"authorize-upload",owner_id,document_type,document_side:document_side??null,storage_path,pay_period:pay_period??null,content_type,byte_length:bytes.length,sha256:digest,document_id:isMigration?document_id:null,migration:isMigration});
   if(reservation?.authorized!==true)return json({error:"UPLOAD_NOT_AUTHORIZED"},403,corsHeaders);
   let created=false;
   try{
    let check=await env.MOBILE_DOCUMENTS.get(storage_path);
    if(check){
     if(check.customMetadata?.owner_id!==owner_id||check.customMetadata?.storage_path!==storage_path
       ||check.customMetadata?.sha256!==digest||check.customMetadata?.document_id!==(document_id||"")
       ||check.size!==bytes.length)throw Error("R2_KEY_ALREADY_EXISTS");
    }else{
     const stored=await env.MOBILE_DOCUMENTS.put(storage_path,bytes,{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:content_type,cacheControl:"private, no-store"},customMetadata:{owner_id,document_type,document_side:document_side??"",pay_period:pay_period??"",storage_path,document_id:document_id||"",sha256:digest,scan_status:"pending"}});
     created=!!stored;
     check=await env.MOBILE_DOCUMENTS.get(storage_path);
     if(!check)throw Error("R2_READBACK_MISSING");
     if(check.customMetadata?.owner_id!==owner_id||check.customMetadata?.sha256!==digest
       ||check.customMetadata?.document_id!==(document_id||"")||check.size!==bytes.length)throw Error("R2_KEY_ALREADY_EXISTS");
    }
    if(!check||check.size!==bytes.length)throw Error("R2_READBACK_MISMATCH");
    const readback=new Uint8Array(await check.arrayBuffer());
    if(await marketplaceSha256(readback)!==digest)throw Error("R2_READBACK_MISMATCH");
    const latest=await env.MOBILE_DOCUMENTS.head(storage_path);
    if(!latest||latest.etag!==check.etag)throw Error("R2_VERSION_CHANGED");
    await marketplaceRegistry(env,{action:"register-upload",owner_id,document_type,document_side:document_side??null,storage_path,pay_period:pay_period??null,content_type,byte_length:bytes.length,etag:check.etag,sha256:digest});
    return json({path:storage_path,storage_provider:"cloudflare_r2",storage_bucket:"riverbanc-marketplace-documents-primary",storage_version:check.etag,storage_etag:check.etag,sha256:digest,size:bytes.length},201,corsHeaders);
   }catch(error){
    if(created)await env.MOBILE_DOCUMENTS.delete(storage_path).catch(()=>{});
    if(created)await marketplaceRegistry(env,{action:"cancel-upload",owner_id,storage_path}).catch(()=>{});
    throw error;
   }
  }
  if(url.pathname==="/marketplace/read"||url.pathname==="/marketplace/scan-read"||url.pathname==="/marketplace/verify"){
   const {document_id,owner_id,storage_path,version}=body;
   if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(document_id||"")||!marketplaceValidKey(owner_id,storage_path)||typeof version!=="string"||!version||version.length>128)return json({error:"INVALID_DOCUMENT_REFERENCE"},400,corsHeaders);
   const authorizationAction=url.pathname==="/marketplace/verify"?"authorize-verify":url.pathname==="/marketplace/scan-read"?"authorize-scan-read":"authorize-read";
   const authorized=await marketplaceRegistry(env,{action:authorizationAction,document_id,owner_id,storage_path,version});
   if(authorized?.authorized!==true)return json({error:"DOCUMENT_NOT_AUTHORIZED"},404,corsHeaders);
   if(!/^[0-9a-f]{64}$/.test(authorized.sha256||"")||!Number.isSafeInteger(authorized.byte_length)||authorized.byte_length<1||authorized.byte_length>12*1024*1024)return json({error:"REGISTRY_INTEGRITY_METADATA_INVALID"},409,corsHeaders);
   const object=await env.MOBILE_DOCUMENTS.get(storage_path);
   if(!object||object.etag!==version||object.customMetadata?.owner_id!==owner_id||object.customMetadata?.storage_path!==storage_path)return json({error:"SOURCE_CHANGED"},409,corsHeaders);
   const bytes=new Uint8Array(await object.arrayBuffer());
   if(!bytes.length||bytes.length>12*1024*1024||bytes.length!==object.size||bytes.length!==authorized.byte_length)return json({error:"INVALID_SOURCE_SIZE"},409,corsHeaders);
   const digest=await marketplaceSha256(bytes);
   if(digest!==object.customMetadata?.sha256||digest!==authorized.sha256)return json({error:"SOURCE_INTEGRITY_FAILED"},409,corsHeaders);
   const latest=await env.MOBILE_DOCUMENTS.head(storage_path);
   if(!latest||latest.etag!==version)return json({error:"SOURCE_CHANGED"},409,corsHeaders);
   if(url.pathname==="/marketplace/verify")return json({document_id,version,sha256:digest,byte_length:bytes.length,verified:true},200,corsHeaders);
   return new Response(bytes,{status:200,headers:{"Content-Type":"application/octet-stream","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Document-SHA256":digest,"X-Document-Version":version}});
  }
  if(url.pathname==="/marketplace/delete"){
   const {owner_id,storage_path}=body;
   if(!marketplaceValidKey(owner_id,storage_path))return json({error:"INVALID_OBJECT_REFERENCE"},400,corsHeaders);
   const permitted=await marketplaceRegistry(env,{action:"authorize-orphan-delete",owner_id,storage_path});
   if(permitted?.authorized!==true||permitted?.is_linked!==false)return json({error:"DELETE_NOT_AUTHORIZED"},403,corsHeaders);
   await env.MOBILE_DOCUMENTS.delete(storage_path);
   await marketplaceRegistry(env,{action:"cancel-upload",owner_id,storage_path});
   return json({deleted:true,storage_path},200,corsHeaders);
  }
  return json({error:"NOT_FOUND"},404,corsHeaders);
 }catch(error){
  return json({error:error?.message==="REGISTRY_NOT_CONFIGURED"?"MARKETPLACE_GATEWAY_NOT_CONFIGURED":"MARKETPLACE_STORAGE_UNAVAILABLE"},503,corsHeaders);
 }
}
