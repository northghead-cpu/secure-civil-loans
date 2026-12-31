"""Bounded private worker. No document data is printed or uploaded as artifacts."""
import hashlib,json,os,re,subprocess,sys,tempfile,urllib.request,urllib.parse,uuid
from pathlib import Path

ENDPOINT='https://zdpeaxkormwjrgllwalq.supabase.co/functions/v1/payslip-forensics-worker'
ROOT=Path(__file__).resolve().parent
RUN_ID=str(uuid.uuid4())
TOKEN_PATTERN=re.compile(r'^[A-Za-z0-9_-]{43,128}$')

def request(url,headers,data=None,limit=6*1024*1024):
    req=urllib.request.Request(url,headers=headers,data=data)
    with urllib.request.urlopen(req,timeout=40) as res:
        body=res.read(limit+1)
        if len(body)>limit: raise RuntimeError('Response size limit')
        return body

def api(body):
    token=os.environ.get('MARKETPLACE_FORENSICS_WORKER_TOKEN','')
    if not TOKEN_PATTERN.fullmatch(token):
        raise RuntimeError('Worker gateway token is not configured')
    payload={**body,'run_id':RUN_ID}
    return request(ENDPOINT,{'Authorization':'Bearer '+token,'Content-Type':'application/json','Cache-Control':'no-store'},json.dumps(payload).encode())

def main():
    completed=0
    batch_size=int(os.environ.get('RIVERBANC_FORENSICS_BATCH_SIZE','10'))
    if not 1<=batch_size<=10: raise RuntimeError('Invalid batch size')
    for _ in range(batch_size):
        job=json.loads(api({'action':'claim'}))
        if job is None: break
        if job.get('skip'): continue
        args={'id':job['id'],'lease':job['lease']}
        raw=api({'action':'read',**args})
        digest=hashlib.sha256(raw).hexdigest()
        with tempfile.TemporaryDirectory(prefix='riverbanc-pdf-') as folder:
            folder=Path(folder);source=folder/'evidence.pdf';source.write_bytes(raw)
            os.chmod(source,0o600)
            run=subprocess.run([sys.executable,str(ROOT/'analyze_to_json.py'),str(source),'--tool',str(ROOT/'upstream/pdf_forensics.py'),'--output',str(folder/'case')],capture_output=True,timeout=140)
            result_path=folder/'case/result.json'
            result=json.loads(result_path.read_text()) if result_path.exists() and run.returncode==0 else {'status':'error','sha256':digest,'authenticity_verified':False,'findings':[]}
            result.pop('filename',None);result.pop('error',None)
            if len(result.get('findings',[]))>100 or len(json.dumps(result))>28000:
                result={'status':'error','sha256':digest,'authenticity_verified':False,'findings':[]}
            if result.get('sha256')!=digest: raise RuntimeError('Source hash mismatch')
            api({'action':'complete',**args,'result':result})
            completed+=1
    print('Completed document checks:',completed)

if __name__=='__main__':
    try: main()
    except Exception:
        print('Document worker failed; pending leases will expire. No evidence details logged.',file=sys.stderr)
        sys.exit(1)
