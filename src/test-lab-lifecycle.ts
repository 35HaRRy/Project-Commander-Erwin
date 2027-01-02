import { TEST_LAB_PROFILE, testLabIdPattern, testLabProjectPattern } from './test-lab-dashboard-contract';

export class TestLabLifecycleError extends Error {
  constructor(message: string, readonly statusCode = 409) { super(message); }
}
export interface TestLabBinding {
  projectKey: string; environmentId: string; registrationVersion: number;
  profile: typeof TEST_LAB_PROFILE; commit: string; issue: number; pr: number;
}
export type TestLabLifecycleStatus = 'requested'|'approved'|'admitted'|'running'|'uncertain'|'stop-requested'|'passed'|'failed'|'cancelled';
export interface TestLabRequest {
  runId: string; binding: TestLabBinding; revision: number; status: TestLabLifecycleStatus;
  cleanup: 'not-started'|'unverified'|'stopped'|'failed'; createdAt: string; updatedAt: string;
}
export type LifecycleEvent = { revision: number; actor: string } & (
  { type: 'approve'|'admit'; binding: TestLabBinding; eligible: boolean } |
  { type: 'running'|'uncertain'|'stop' } |
  { type: 'settle'; result: 'passed'|'failed'; cleanup: 'stopped'|'failed' }
);
const sha=/^[a-f0-9]{40}$/;
const validCount=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=1&&v<=2147483647;
const validText=(v:unknown,pattern:RegExp):v is string=>typeof v==='string'&&pattern.test(v);
export function exactObject(value:unknown,fields:readonly string[]):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==fields.length||!fields.every(k=>Object.hasOwn(value,k)))throw new TestLabLifecycleError('Invalid Test Lab input.',400);
  return value as Record<string,unknown>;
}
export function parseTestLabBinding(value:unknown):TestLabBinding {
  const r=exactObject(value,['projectKey','environmentId','registrationVersion','profile','commit','issue','pr']);
  if(!validText(r.projectKey,testLabProjectPattern)||!validText(r.environmentId,testLabIdPattern)||!validCount(r.registrationVersion)||r.profile!==TEST_LAB_PROFILE||!validText(r.commit,sha)||!validCount(r.issue)||!validCount(r.pr))throw new TestLabLifecycleError('Invalid offline profile binding.',400);
  return {projectKey:r.projectKey,environmentId:r.environmentId,registrationVersion:r.registrationVersion,profile:TEST_LAB_PROFILE,commit:r.commit,issue:r.issue,pr:r.pr};
}
export function sameTestLabBinding(a:TestLabBinding,b:TestLabBinding):boolean {
  return a.projectKey===b.projectKey&&a.environmentId===b.environmentId&&a.registrationVersion===b.registrationVersion&&a.profile===b.profile&&a.commit===b.commit&&a.issue===b.issue&&a.pr===b.pr;
}
function validActor(actor:string){if(typeof actor!=='string'||actor.length<1||actor.length>200||!actor.trim())throw new TestLabLifecycleError('Verified actor required.',403);}
function validTimestamp(value:string){const t=new Date(value);if(!Number.isFinite(t.getTime())||t.toISOString()!==value)throw new TestLabLifecycleError('Invalid lifecycle time.',400);}
export function createTestLabRequest(binding:TestLabBinding,runId:string,actor:string,now:string):TestLabRequest {
  validActor(actor);validTimestamp(now);
  if(!testLabIdPattern.test(runId))throw new TestLabLifecycleError('Invalid Test Lab run identity.',400);
  return {runId,binding:parseTestLabBinding(binding),revision:1,status:'requested',cleanup:'not-started',createdAt:now,updatedAt:now};
}
export function isTestLabReserved(run:TestLabRequest):boolean {return !['passed','failed','cancelled'].includes(run.status);}
/** Pure transition contract. Admission/runner events are exercised by offline fixtures only;
 * no HTTP or remote command transport is exposed for them. */
export function transitionTestLabRun(run:TestLabRequest,event:LifecycleEvent,now:string):TestLabRequest {
  validActor(event.actor);validTimestamp(now);
  if(now>=run.updatedAt&&event.type==='stop'&&['cancelled','stop-requested'].includes(run.status)&&[run.revision,run.revision-1].includes(event.revision))return run;
  if(now<run.updatedAt||event.revision!==run.revision||!isTestLabReserved(run))throw new TestLabLifecycleError('Stale or terminal Test Lab request.');
  const change=(status:TestLabLifecycleStatus,cleanup=run.cleanup):TestLabRequest=>({...run,status,cleanup,revision:run.revision+1,updatedAt:now});
  switch(event.type){
    case 'approve':
    case 'admit': {
      if(!event.eligible||!sameTestLabBinding(run.binding,parseTestLabBinding(event.binding)))throw new TestLabLifecycleError('Current exact offline registration is not eligible.');
      if(event.type==='approve'&&run.status==='requested')return change('approved');
      if(event.type==='admit'&&run.status==='approved')return change('admitted','unverified');
      break;
    }
    case 'running': if(run.status==='admitted')return change('running'); break;
    case 'uncertain': if(['admitted','running','stop-requested'].includes(run.status))return change('uncertain','unverified'); break;
    case 'stop':
      if(run.status==='requested'||run.status==='approved')return change('cancelled','not-started');
      if(run.status==='stop-requested')return run;
      if(['admitted','running','uncertain'].includes(run.status))return change('stop-requested');
      break;
    case 'settle':
      if(!['admitted','running','uncertain','stop-requested'].includes(run.status))break;
      if(event.cleanup==='failed')return change('uncertain','failed');
      if(event.cleanup==='stopped'&&event.result==='failed')return change('failed','stopped');
      // A pass may only follow a positively observed running phase, never uncertainty or stop.
      if(event.cleanup==='stopped'&&event.result==='passed'&&run.status==='running')return change('passed','stopped');
  }
  throw new TestLabLifecycleError('Invalid Test Lab transition.');
}
