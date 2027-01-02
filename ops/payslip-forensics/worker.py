"""Bounded private worker. No document data is printed or uploaded as artifacts."""
import hashlib,json,os,re,stat,subprocess,sys,tempfile,urllib.request,urllib.parse,uuid
from datetime import datetime,timezone
from pathlib import Path

ENDPOINT='https://zdpeaxkormwjrgllwalq.supabase.co/functions/v1/payslip-forensics-worker'
ROOT=Path(__file__).resolve().parent
RUN_ID=str(uuid.uuid4())
TOKEN_PATTERN=re.compile(r'^[A-Za-z0-9_-]{43,128}$')
DISPATCH_PATH=Path('/run/riverbanc-kyc-dispatch/forensics.request.json')
UUID_PATTERN=re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',re.I)

def _parse_dispatch_time(value,now):
    if not isinstance(value,str): raise RuntimeError('Invalid dispatch timestamp')
    parsed=datetime.fromisoformat(value.replace('Z','+00:00'))
    if parsed.tzinfo is None: raise RuntimeError('Dispatch timestamp must include a timezone')
    age=(now-parsed.astimezone(timezone.utc)).total_seconds()
    if age < -300 or age > 86400: raise RuntimeError('Expired dispatch marker')
    return parsed

def consume_dispatch_marker(path=DISPATCH_PATH,now=None):
    now=now or datetime.now(timezone.utc)
    try:
        metadata=path.lstat()
    except FileNotFoundError:
        raise RuntimeError('One-shot dispatch marker is required')
    try:
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o022 or metadata.st_size > 2048:
            raise RuntimeError('Unsafe dispatch marker')
        fd=os.open(path,os.O_RDONLY | getattr(os,'O_NOFOLLOW',0))
        try:
            current=os.fstat(fd)
            if not stat.S_ISREG(current.st_mode) or current.st_ino!=metadata.st_ino or current.st_dev!=metadata.st_dev or current.st_mode & 0o022 or current.st_size>2048:
                raise RuntimeError('Dispatch marker changed during read')
            with os.fdopen(fd,'r',encoding='utf-8',closefd=False) as stream:
                raw=stream.read(2049)
        finally:
            os.close(fd)
        if len(raw)>2048: raise RuntimeError('Dispatch marker exceeds size limit')
        value=json.loads(raw)
        if not isinstance(value,dict) or set(value)!={'request_id','user_id','requested_at'}:
            raise RuntimeError('Invalid dispatch marker shape')
        if not UUID_PATTERN.fullmatch(str(value.get('request_id',''))) or not UUID_PATTERN.fullmatch(str(value.get('user_id',''))):
            raise RuntimeError('Invalid dispatch marker identifiers')
        _parse_dispatch_time(value.get('requested_at'),now)
        return value
    finally:
        # Consume malformed as well as valid file markers to prevent PathExists restart loops.
        try: path.unlink()
        except FileNotFoundError: pass

def write_dispatch_marker(user_id,request_id=None,path=DISPATCH_PATH,now=None):
    if not UUID_PATTERN.fullmatch(str(user_id or '')): raise RuntimeError('Invalid dispatch user id')
    request_id=request_id or str(uuid.uuid4())
    if not UUID_PATTERN.fullmatch(str(request_id)): raise RuntimeError('Invalid dispatch request id')
    now=now or datetime.now(timezone.utc)
    marker={'request_id':request_id,'user_id':user_id,'requested_at':now.astimezone(timezone.utc).isoformat().replace('+00:00','Z')}
    path.parent.mkdir(mode=0o770,parents=True,exist_ok=True)
    temporary=path.parent/('.forensics-'+request_id+'.tmp')
    fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o640)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as stream:
            stream.write(json.dumps(marker,separators=(',',':')))
            stream.flush()
            os.fsync(stream.fileno())
        # Both oneshot services use UMask=0077; the setgid directory grants the shared group.
        os.chmod(temporary,0o640)
        try: os.link(temporary,path)
        except FileExistsError: pass
    finally:
        try: temporary.unlink()
        except FileNotFoundError: pass
    return marker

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
    dispatch=consume_dispatch_marker()
    completed=0
    claimed=0
    batch_size=int(os.environ.get('RIVERBANC_FORENSICS_BATCH_SIZE','10'))
    if not 1<=batch_size<=10: raise RuntimeError('Invalid batch size')
    queue_empty=False
    for _ in range(batch_size):
        job=json.loads(api({'action':'claim'}))
        if job is None:
            queue_empty=True
            break
        claimed+=1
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
    # Bound each oneshot. When it filled its batch, enqueue one fresh event;
    # the next PathExists invocation claims the next batch and exits when empty.
    if claimed>=batch_size and not queue_empty:
        write_dispatch_marker(dispatch['user_id'])
    print('Completed document checks:',completed)

if __name__=='__main__':
    try: main()
    except Exception:
        print('Document worker failed; pending leases will expire. No evidence details logged.',file=sys.stderr)
        sys.exit(1)
