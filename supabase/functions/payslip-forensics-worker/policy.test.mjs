import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validWorkerToken,validResult} from './policy.mjs';

test('only a configured high-entropy worker token is accepted',()=>{
 const token='A'.repeat(43);
 assert.equal(validWorkerToken(token,token),true);
 assert.equal(validWorkerToken('B'.repeat(43),token),false);
 assert.equal(validWorkerToken(token,''),false);
 assert.equal(validWorkerToken(token,'weak'),false);
 assert.equal(validWorkerToken('',token),false);
});

test('no authenticity approval or clear result for incomplete coverage',()=>{
 const r={status:'no_indicators_detected',authenticity_verified:false,sha256:'a'.repeat(64),findings:[],textless_pages:[]};
 assert.ok(validResult(r));
 for(const update of [{authenticity_verified:true},{sha256:'wrong'},{textless_pages:[1]},{findings:[{code:'TEXT_OVERLAY'}]},{status:'approved'}])assert.equal(validResult({...r,...update}),false);
});
