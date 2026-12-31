const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGINS=new Set([
  "https://riverbanc.co.zm",
  "https://www.riverbanc.co.zm",
  "https://riverbanc-tech-git-main-riverbank1.vercel.app",
  "https://riverbanc-tech-riverbank1.vercel.app"
]);
const MIME_BY_EXT={pdf:"application/pdf",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg"};
const json=(status,body,headers={})=>new Response(JSON.stringify(body),{
  status,headers:{"Content-Type":"application/json","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",...headers}
});
export function makeKycDocumentReadHandler({resolve,scan,readSupabase,readR2}) {
 return async request=>{
  const origin=request.headers.get("origin");
  const cors=origin&&ORIGINS.has(origin)?{"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Methods":"POST,OPTIONS","Access-Control-Allow-Headers":"authorization,apikey,content-type","Access-Control-Max-Age":"600","Vary":"Origin"}:{};
  if(origin&&!ORIGINS.has(origin))return json(403,{error:"ORIGIN_NOT_ALLOWED"});
  if(request.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
  if(request.method!=="POST")return json(405,{error:"POST_REQUIRED"},cors);
  if(request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!=="application/json")return json(415,{error:"JSON_REQUIRED"},cors);
  const bearer=request.headers.get("authorization")||"";
  const token=bearer.match(/^Bearer ([A-Za-z0-9._~-]{20,4096})$/)?.[1];
  if(!token)return json(401,{error:"AUTH_REQUIRED"},cors);
  let body;
  try{
   const length=request.headers.get("content-length");
   if(length!==null&&(!/^\d+$/.test(length)||Number(length)>2048))return json(413,{error:"REQUEST_TOO_LARGE"},cors);
   const reader=request.body?.getReader();
   if(!reader)return json(400,{error:"INVALID_REQUEST"},cors);
   const chunks=[];let size=0;
   try{
    for(;;){
     const {done,value}=await reader.read();
     if(done)break;
     size+=value.byteLength;
     if(size>2048){await reader.cancel().catch(()=>{});return json(413,{error:"REQUEST_TOO_LARGE"},cors);}
     chunks.push(value);
    }
   }finally{await reader.cancel().catch(()=>{});}
   const bytes=new Uint8Array(size);let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
   body=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
  }catch{return json(400,{error:"INVALID_REQUEST"},cors);}
  const documentId=body?.document_id;
  if(typeof documentId!=="string"||!UUID.test(documentId))return json(400,{error:"INVALID_DOCUMENT_REFERENCE"},cors);
  try{
   const document=await resolve(token,documentId);
   if(!document||document.id!==documentId||typeof document.user_id!=="string"
     ||typeof document.storage_path!=="string"||!document.storage_path.startsWith(document.user_id+"/")
     ||document.storage_path.split("/").length!==2)return json(404,{error:"DOCUMENT_NOT_FOUND"},cors);
   const extension=document.storage_path.split(".").at(-1)?.toLowerCase();
   const contentType=MIME_BY_EXT[extension];
   if(!contentType)return json(415,{error:"UNSUPPORTED_DOCUMENT_TYPE"},cors);
   const source=await scan(document);
   if(!source?.allowed||typeof source.sha256!=="string"||!/^[0-9a-f]{64}$/.test(source.sha256)
     ||!Number.isSafeInteger(source.byte_length)||source.byte_length<1||source.byte_length>10*1024*1024) {
    return json(423,{error:"DOCUMENT_SCAN_NOT_CLEAN"},cors);
   }
   const bytes=document.storage_provider==="cloudflare_r2"
     ?await readR2(document,source.sha256)
     :await readSupabase(token,document,source);
   if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.byteLength>10*1024*1024
     ||bytes.byteLength!==source.byte_length)return json(409,{error:"DOCUMENT_SOURCE_CHANGED"},cors);
   const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("");
   if(digest!==source.sha256)return json(409,{error:"DOCUMENT_INTEGRITY_FAILED"},cors);
   return new Response(bytes,{status:200,headers:{
    ...cors,"Content-Type":contentType,"Content-Length":String(bytes.byteLength),
    "Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff",
    "Referrer-Policy":"no-referrer","X-Document-SHA256":digest
   }});
  }catch{return json(503,{error:"DOCUMENT_READ_UNAVAILABLE"},cors);}
 };
}
