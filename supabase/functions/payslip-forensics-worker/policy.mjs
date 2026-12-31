const TOKEN=/^[A-Za-z0-9_-]{43,128}$/;

export function validWorkerToken(candidate, expected) {
 if(typeof candidate!=='string'||typeof expected!=='string'||!TOKEN.test(expected)||candidate.length!==expected.length)return false;
 let mismatch=0;
 for(let i=0;i<expected.length;i++)mismatch|=candidate.charCodeAt(i)^expected.charCodeAt(i);
 return mismatch===0;
}

export function validResult(r) {
 return !!r && ['review_required','no_indicators_detected','error'].includes(r.status) &&
 r.authenticity_verified===false && /^[0-9a-f]{64}$/.test(r.sha256) &&
 Array.isArray(r.findings) && r.findings.length<=100 && JSON.stringify(r).length<=30000 &&
 (r.status!=='no_indicators_detected' || (r.findings.length===0 && Array.isArray(r.textless_pages) && r.textless_pages.length===0));
}
