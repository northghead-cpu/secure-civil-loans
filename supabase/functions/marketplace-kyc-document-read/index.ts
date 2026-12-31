import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { readR2KycDocument } from "../_shared/marketplace-r2.ts";
import { makeKycDocumentReadHandler } from "./handler.mjs";

const url=Deno.env.get("SUPABASE_URL")??"";
const publishable=Deno.env.get("SUPABASE_PUBLISHABLE_KEY")??Deno.env.get("SUPABASE_ANON_KEY")??"";
const service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
if(url!=="https://zdpeaxkormwjrgllwalq.supabase.co"||!publishable||!service)throw Error("MARKETPLACE_CONFIGURATION_REQUIRED");
const admin=createClient(url,service,{auth:{persistSession:false,autoRefreshToken:false}});
Deno.serve(makeKycDocumentReadHandler({
 async resolve(token:string,documentId:string){
  const client=createClient(url,publishable,{
   auth:{persistSession:false,autoRefreshToken:false},
   global:{headers:{Authorization:"Bearer "+token}}
  });
  const auth=await client.auth.getUser(token);
  if(auth.error||!auth.data.user)return null;
  const {data,error}=await client.from("kyc_documents")
    .select("id,user_id,document_type,document_side,storage_path,validation_status,pay_period,storage_provider,storage_bucket,storage_version,storage_etag")
    .eq("id",documentId).maybeSingle();
  if(error||!data)return null;
  return data;
 },
 async scan(document:any){
  let objectId:string;
  let version:string;
  if(document.storage_provider==="cloudflare_r2"){
   objectId=document.id;
   version=document.storage_version;
  }else if(!document.storage_provider||document.storage_provider==="supabase"){
   const slash=document.storage_path.lastIndexOf("/");
   const folder=document.storage_path.slice(0,slash);
   const name=document.storage_path.slice(slash+1);
   if(!folder||!name)return{allowed:false};
   const listed=await admin.storage.from("kyc-documents").list(folder,{limit:1000});
   if(listed.error||!Array.isArray(listed.data))return{allowed:false};
   const found=listed.data.find((item:any)=>item.name===name);
   if(!found?.id)return{allowed:false};
   const current=await admin.rpc("marketplace_security_source_object",{p_id:found.id});
   if(current.error||current.data?.id!==found.id||current.data?.name!==document.storage_path
     ||current.data?.bucket_id!=="kyc-documents"||typeof current.data?.version!=="string")return{allowed:false};
   objectId=found.id;
   version=current.data.version;
  }else return{allowed:false};
  const check=await admin.rpc("marketplace_kyc_document_scan_evidence",{
   p_document_id:document.id,p_object_id:objectId,p_version:version
  });
  return check.error?{allowed:false}:{...check.data,object_id:objectId,version};
 },
 async readSupabase(token:string,document:any,source:any){
  if(!source?.object_id||!source?.version)throw Error("SUPABASE_SOURCE_VERSION_REQUIRED");
  const client=createClient(url,publishable,{
   auth:{persistSession:false,autoRefreshToken:false},
   global:{headers:{Authorization:"Bearer "+token}}
  });
  const {data,error}=await client.storage.from("kyc-documents").download(document.storage_path,{}, {cache:"no-store"});
  if(error||!data||data.size<1||data.size>10*1024*1024)throw Error("SUPABASE_READ_FAILED");
  const bytes=new Uint8Array(await data.arrayBuffer());
  const latest=await admin.rpc("marketplace_security_source_object",{p_id:source.object_id});
  if(latest.error||latest.data?.id!==source.object_id||latest.data?.bucket_id!=="kyc-documents"
    ||latest.data?.name!==document.storage_path||latest.data?.version!==source.version) {
    throw Error("SUPABASE_SOURCE_VERSION_CHANGED");
  }
  return bytes;
 },
 async readR2(document:any,expectedSha256:string){
  const gatewayUrl=Deno.env.get("MARKETPLACE_KYC_GATEWAY_URL")??"";
  const serviceToken=Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN")??"";
  if(!gatewayUrl||!serviceToken||document.storage_bucket!=="riverbanc-marketplace-documents-primary"
    ||!document.storage_version||document.storage_etag!==document.storage_version)throw Error("R2_READ_CONFIGURATION_INVALID");
  const result=await readR2KycDocument({
   gatewayUrl,serviceToken,documentId:document.id,ownerId:document.user_id,
   storagePath:document.storage_path,version:document.storage_version,
   maxBytes:10*1024*1024,expectedSha256
  });
  return result.bytes;
 }
}));
