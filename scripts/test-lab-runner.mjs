import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { validateRequest, offlineProfile, claimRun, writeEvidence } from './test-lab-contract.mjs';

const blockReasons=new Set(['runtime-unavailable','identity-mismatch','source-mismatch','resources-unavailable','image-mismatch','prior-project','profile-unavailable']);
const elapsed=start=>Math.max(0,Math.floor(performance.now()-start));
const quantities=r=>Number.isSafeInteger(r.freeMemoryBytes)&&r.freeMemoryBytes>=0&&Number.isSafeInteger(r.freeDiskBytes)&&r.freeDiskBytes>=0;
const save=(path,data)=>writeFileSync(path,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});

/** Adapter is a trusted internal implementation, never selected by request data. */
export async function runOfflineReadiness(input,evidenceRoot,adapter,{aborted=()=>false}={}) {
  const request=validateRequest(input);
  const claim=claimRun(evidenceRoot,request);
  const project=`erwinlab-${request.runId}-${randomBytes(6).toString('hex')}`;
  const plan=Object.freeze({project,claim,commit:request.commit,request:Object.freeze(structuredClone(request)),composePath:join(claim,'fixture.json')});
  save(join(claim,'plan.json'),{schemaVersion:1,project,profile:request.profile,commit:request.commit,runId:request.runId});
  save(plan.composePath,offlineProfile(request));
  const start=performance.now();
  let result='blocked',reason='runtime-unavailable',cleanup='not-started',started=false;
  try {
    const preflight=await adapter.preflight(plan);
    if (!preflight?.ok) reason=blockReasons.has(preflight?.reason)?preflight.reason:'runtime-unavailable';
    else if (!quantities(preflight)) reason='resources-unavailable';
    else if (aborted()) {result='failed';reason='interrupted';}
    else {
      save(join(claim,'preflight.json'),{freeMemoryBytes:preflight.freeMemoryBytes,freeDiskBytes:preflight.freeDiskBytes});
      // Never run cleanup after a rejected preflight. Once start is attempted it
      // may have created some of our unique, confirmed-absent project resources.
      started=true;result='failed';reason='start-failed';
      await adapter.start(plan);
      reason='readiness-failed';
      if (aborted()) reason='interrupted';
      else if (await adapter.verify(plan)) {result='passed';reason='readiness-verified';}
      if (aborted()) {result='failed';reason='interrupted';}
    }
  } catch { if(aborted()) {result='failed';reason='interrupted';} }
  finally {
    if (started) {
      try { cleanup=await adapter.stop(plan)?'stopped':'failed'; }
      catch { cleanup='failed'; }
      if(cleanup==='failed') {result='failed';reason='cleanup-failed';}
      else if(aborted()) {result='failed';reason='interrupted';}
    }
  }
  return writeEvidence(claim,request,{result,reason,cleanup,elapsedMs:elapsed(start)});
}
