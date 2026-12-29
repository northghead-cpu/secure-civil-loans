import createQpdf from "npm:@neslinesli93/qpdf-wasm@0.3.1";
import { PDFDocument } from "npm:pdf-lib@1.17.1";
import { getDocumentProxy, extractText } from "npm:unpdf@2.2.1";
import { validateDocument, MAX_DOCUMENT_BYTES } from "./validate.ts";
import { RequestError } from "../_shared/request-security.ts";

type QpdfModule={FS:{writeFile:(path:string,bytes:Uint8Array)=>void;readFile:(path:string)=>Uint8Array;unlink:(path:string)=>void};callMain:(args:string[])=>number};
export async function createQpdfModule():Promise<QpdfModule>{
 const factory=createQpdf as unknown as (options:Record<string,unknown>)=>Promise<QpdfModule>;
 const packageEntry=import.meta.resolve("npm:@neslinesli93/qpdf-wasm@0.3.1");
 const wasmUrl=new URL("./qpdf.wasm",packageEntry);
 const wasmBinary=await Deno.readFile(wasmUrl);
 return factory({noInitialRun:true,print:()=>{},printErr:()=>{},wasmBinary});
}

const months=["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
function monthFromLabelledValue(value:string):string|null {
 const candidates:Array<{index:number;month:string}>=[];
 const named=/\\b(january|february|march|april|may|june|july|august|september|october|november|december)\\s+(20\\d{2})\\b/i.exec(value);
 if(named)candidates.push({index:named.index,month:named[2]+"-"+String(months.indexOf(named[1].slice(0,3).toLowerCase())+1).padStart(2,"0")});
 const iso=/\\b(20\\d{2})[-/](0?[1-9]|1[0-2])(?:[-/](0?[1-9]|[12]\\d|3[01]))?\\b/.exec(value);
 if(iso)candidates.push({index:iso.index,month:iso[1]+"-"+iso[2].padStart(2,"0")});
 const dmy=/\\b(0?[1-9]|[12]\\d|3[01])[-/](0?[1-9]|1[0-2])[-/](20\\d{2})\\b/.exec(value);
 if(dmy)candidates.push({index:dmy.index,month:dmy[3]+"-"+dmy[2].padStart(2,"0")});
 candidates.sort((left,right)=>left.index-right.index);
 return candidates[0]?.month??null;
}
export function pageMatches(text:string,employee:string,period:string):boolean {
 const normalizedEmployee=employee.toUpperCase().replace(/[^A-Z0-9]/g,"");
 if(!normalizedEmployee||!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(period))return false;
 // PDF text extraction may split labels and values across lines/columns. Keep
 // matching anchored to the employee/payroll field to avoid NRC or salary collisions.
 const employeeLabel=/(?:EMPLOYEE\s*(?:NO\.?|NUMBER|ID)|PAYROLL\s*(?:NO\.?|NUMBER)|STAFF\s*(?:NO\.?|NUMBER))\b[\s:：#-]*(?:NRC\b[\s:：#-]*)?/i;
 const employeeField=text.match(employeeLabel);
 if(!employeeField)return false;
 const afterLabel=text.slice((employeeField.index??0)+employeeField[0].length,(employeeField.index??0)+employeeField[0].length+180);
 const tokens=afterLabel.toUpperCase().match(/[A-Z0-9/-]{3,50}/g)??[];
 const employeeMatches=tokens.some(token=>token.replace(/[^A-Z0-9]/g,"")===normalizedEmployee);
 if(!employeeMatches)return false;
 // Only dates explicitly associated with the payroll period qualify. Deduction,
 // transaction and bank-credit dates elsewhere on the page are deliberately ignored.
 const periodLabels=/(?:PAY\s*MONTH|PAY\s*PERIOD|SALARY\s*MONTH|SALARY\s*PERIOD|FOR\s+THE\s+MONTH\s+OF)\b[\s:：#-]*/gi;
 for(const match of text.matchAll(periodLabels)){
  const value=text.slice((match.index??0)+match[0].length,(match.index??0)+match[0].length+120);
  if(monthFromLabelledValue(value)===period.slice(0,7))return true;
 }
 return false;
}
export async function unlockPdf(bytes:Uint8Array,employee:string):Promise<Uint8Array>{
 try{await PDFDocument.load(bytes,{ignoreEncryption:false});return bytes;}catch{
  // The only attempted password is the entered employee number. No logs or persistence.
  if(!/^[A-Za-z0-9/-]{3,50}$/.test(employee))throw new RequestError(422,"DOCUMENT_EMPLOYEE_NUMBER_REQUIRED");
  const qpdf=await createQpdfModule();
  try{
   qpdf.FS.writeFile("/input.pdf",bytes);
   const code=qpdf.callMain(["--password="+employee,"--decrypt","/input.pdf","/output.pdf"]);
   if(code!==0&&code!==3)throw new Error("Unlock failed");
   const result=new Uint8Array(qpdf.FS.readFile("/output.pdf"));
   if(result.length>MAX_DOCUMENT_BYTES)throw new RequestError(413,"DOCUMENT_SIZE_LIMIT");
   return result;
  }catch{throw new RequestError(422,"DOCUMENT_PASSWORD_OR_PDF_INVALID");}
  finally{for(const p of ["/input.pdf","/output.pdf"]){try{qpdf.FS.unlink(p);}catch{/* absent */}}}
 }
}
export async function extractPdfText(bytes:Uint8Array):Promise<string>{
 const proxy=await getDocumentProxy(bytes.slice(),{maxImageSize:4_000_000});
 try{
  const extracted=await extractText(proxy,{mergePages:false});
  const pages=Array.isArray(extracted.text)?extracted.text:[String(extracted.text??"")];
  return pages.join("\n").slice(0,100_000);
 }finally{
  const disposable=proxy as unknown as {destroy?:()=>Promise<void>;cleanup?:()=>Promise<void>};
  if(disposable.destroy)await disposable.destroy();else if(disposable.cleanup)await disposable.cleanup();
 }
}
export const unlockPayslip = unlockPdf;
export async function selectPayslipMonth(bytes:Uint8Array,employee:string,period:string){
 if(!/^[A-Za-z0-9/-]{3,50}$/.test(employee)||!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(period))throw new RequestError(400,"PAYSLIP_EMPLOYEE_AND_MONTH_REQUIRED");
 if(!bytes.length||bytes.length>MAX_DOCUMENT_BYTES)throw new RequestError(413,"DOCUMENT_SIZE_LIMIT");
 const clean=await validateDocument(await unlockPdf(bytes,employee),"application/pdf");
 const proxy=await getDocumentProxy(clean.bytes.slice(),{maxImageSize:4_000_000});
 try{
  if(proxy.numPages>36)throw new RequestError(422,"PAYSLIP_PAGE_LIMIT");
  const extracted=await extractText(proxy,{mergePages:false});
  const pages=(extracted.text as string[]).flatMap((text,i)=>pageMatches(text,employee,period)?[i]:[]);
  if(!pages.length)throw new RequestError(422,"PAYSLIP_EMPLOYEE_OR_MONTH_NOT_FOUND");
  const source=await PDFDocument.load(clean.bytes);
  const selected=await PDFDocument.create();
  for(const page of await selected.copyPages(source,pages))selected.addPage(page);
  const document=await validateDocument(await selected.save(),"application/pdf");
  return {...document,source_pages:pages.map(i=>i+1),pay_period:period};
 }finally{
  const disposable=proxy as unknown as {destroy?:()=>Promise<void>;cleanup?:()=>Promise<void>};
  if(disposable.destroy)await disposable.destroy();else if(disposable.cleanup)await disposable.cleanup();
 }
}
