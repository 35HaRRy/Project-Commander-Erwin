/** Redacted read-only dashboard contract for the operator-owned #237 evidence. */
export const TEST_LAB_PROFILE = 'backup-alert-readiness-v1';
export const TEST_LAB_STALE_MS = 5 * 60_000;
const minMemory = 2 * 1024 ** 3;
const minDisk = 5 * 1024 ** 3;
export type TestLabResult = 'passed' | 'blocked' | 'failed';
type EnvironmentStatus = 'available' | 'unavailable' | 'unverified' | 'stale';
type Runtime = 'rootless-verified' | 'unverified';
type Environment = {
  projectKey: string; environmentId: string; observedAt: string; runtime: Runtime;
  freeMemoryBytes: number | null; freeDiskBytes: number | null; availability: 'available' | 'unavailable' | 'unverified';
};
type Evidence = {
  schemaVersion: 1; profile: typeof TEST_LAB_PROFILE; runId: string; environmentId: string;
  commit: string; projectKey: string; issue: number; pr: number;
  images: Record<'erwin' | 'postgres' | 'temporal' | 'n8n', string>;
  model: 'not-recorded'; externalDelivery: 'not-tested'; result: TestLabResult; reason: string;
  cleanup: 'not-started' | 'stopped' | 'failed'; elapsedMs: number; recordedAt: string;
};
export type TestLabEnvironmentView = Omit<Environment,'availability'> & { availability: EnvironmentStatus };
export type TestLabRunView = Omit<Evidence,'model'> & {
  model:'unknown'; environmentStatus: EnvironmentStatus | 'unregistered'; evidenceHref: string;
};
export interface TestLabSnapshot { schemaVersion:1; environments:Environment[]; runs:Evidence[] }
export interface TestLabDashboard {
  generatedAt:string; staleThresholdMs:number; projects:string[];
  environments:TestLabEnvironmentView[];
  profiles:Array<{profile:typeof TEST_LAB_PROFILE;version:1;projects:string[];network:'offline';minimumMemoryBytes:number;minimumDiskBytes:number;readyTimeoutSeconds:number}>;
  runs:TestLabRunView[];
}
export const testLabProjectPattern = /^[A-Z][A-Z0-9_]{0,39}$/;
export const testLabIdPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
const sha = /^[a-f0-9]{40}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const fail = ():never => { throw new Error('Invalid Test Lab snapshot'); };
function fields(value:unknown, names:readonly string[]):Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value)) return fail();
  const r=value as Record<string,unknown>;
  if(Object.keys(r).length!==names.length || !names.every(k=>Object.hasOwn(r,k))) return fail();
  return r;
}
function str(value:unknown,pattern:RegExp):string { return typeof value==='string'&&pattern.test(value)?value:fail(); }
function enumValue<T extends string>(value:unknown, options:readonly T[]):T {
  return typeof value==='string'&&options.includes(value as T)?value as T:fail();
}
function count(value:unknown,minimum=0):number {
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>=minimum?value:fail();
}
function resource(value:unknown):number|null { return value===null?null:count(value); }
function time(value:unknown,now:Date):string {
  const date=typeof value==='string'?new Date(value):new Date(NaN);
  return Number.isFinite(date.getTime())&&date.toISOString()===value&&date.getTime()<=now.getTime()?date.toISOString():fail();
}
const reasons=['runtime-unavailable','identity-mismatch','source-mismatch','resources-unavailable','image-mismatch','prior-project','profile-unavailable','start-failed','readiness-failed','cleanup-failed','interrupted','readiness-verified'] as const;
export function parseTestLabSnapshot(raw:unknown, now:Date):TestLabSnapshot {
  const s=fields(raw,['schemaVersion','environments','runs']);
  if(s.schemaVersion!==1||!Array.isArray(s.environments)||!Array.isArray(s.runs)||s.environments.length>1000||s.runs.length>10000)return fail();
  const environments:Environment[]=s.environments.map(value=>{
    const r=fields(value,['projectKey','environmentId','observedAt','runtime','freeMemoryBytes','freeDiskBytes','availability']);
    return {projectKey:str(r.projectKey,testLabProjectPattern),environmentId:str(r.environmentId,testLabIdPattern),
      observedAt:time(r.observedAt,now),runtime:enumValue(r.runtime,['rootless-verified','unverified']),
      freeMemoryBytes:resource(r.freeMemoryBytes),freeDiskBytes:resource(r.freeDiskBytes),
      availability:enumValue(r.availability,['available','unavailable','unverified'])};
  });
  const runs:Evidence[]=s.runs.map(value=>{
    const r=fields(value,['schemaVersion','profile','runId','environmentId','commit','projectKey','issue','pr','images','model','externalDelivery','result','reason','cleanup','elapsedMs','recordedAt']);
    if(r.schemaVersion!==1||r.profile!==TEST_LAB_PROFILE||r.model!=='not-recorded'||r.externalDelivery!=='not-tested')return fail();
    const result=enumValue(r.result,['passed','blocked','failed']);
    const reason=enumValue(r.reason,reasons);
    const cleanup=enumValue(r.cleanup,['not-started','stopped','failed']);
    if((result==='passed')!==(reason==='readiness-verified')||result==='passed'&&cleanup!=='stopped'
      ||cleanup==='failed'&&(result!=='failed'||reason!=='cleanup-failed')||result==='blocked'&&cleanup!=='not-started')return fail();
    const images=fields(r.images,['erwin','postgres','temporal','n8n']);
    return {schemaVersion:1,profile:TEST_LAB_PROFILE,runId:str(r.runId,testLabIdPattern),environmentId:str(r.environmentId,testLabIdPattern),
      commit:str(r.commit,sha),projectKey:str(r.projectKey,testLabProjectPattern),issue:count(r.issue,1),pr:count(r.pr,1),
      images:{erwin:str(images.erwin,imageId),postgres:str(images.postgres,imageId),temporal:str(images.temporal,imageId),n8n:str(images.n8n,imageId)},
      model:'not-recorded',externalDelivery:'not-tested',result,reason,cleanup,elapsedMs:count(r.elapsedMs),recordedAt:time(r.recordedAt,now)};
  });
  if(new Set(environments.map(e=>e.projectKey+'/'+e.environmentId)).size!==environments.length
    ||new Set(runs.map(r=>r.projectKey+'/'+r.environmentId+'/'+r.runId)).size!==runs.length)return fail();
  return {schemaVersion:1,environments,runs};
}
function environmentStatus(env:Environment,now:Date):EnvironmentStatus {
  if(now.getTime()-Date.parse(env.observedAt)>TEST_LAB_STALE_MS)return 'stale';
  if(env.runtime!=='rootless-verified'||env.freeMemoryBytes===null||env.freeDiskBytes===null||env.availability==='unverified')return 'unverified';
  if(env.availability==='unavailable'||env.freeMemoryBytes<minMemory||env.freeDiskBytes<minDisk)return 'unavailable';
  return 'available';
}
export function projectTestLabSnapshot(snapshot:TestLabSnapshot, allowed:'all'|Set<string>, now:Date,
  filters:{project?:string;status?:TestLabResult}={}):TestLabDashboard {
  const visible=(project:string)=>allowed==='all'||allowed.has(project);
  const projects=[...new Set([...snapshot.environments,...snapshot.runs].map(r=>r.projectKey).filter(visible))].sort();
  const selected=(project:string)=>visible(project)&&(!filters.project||filters.project===project);
  const environments=snapshot.environments.filter(e=>selected(e.projectKey)).map(e=>({...e,availability:environmentStatus(e,now)}));
  const statuses=new Map(environments.map(e=>[e.projectKey+'/'+e.environmentId,e.availability]));
  const runs:TestLabRunView[]=snapshot.runs.filter(r=>selected(r.projectKey)&&(!filters.status||filters.status===r.result)).map<TestLabRunView>(r=>({
    ...r,model:'unknown',environmentStatus:statuses.get(r.projectKey+'/'+r.environmentId)??'unregistered',
    evidenceHref:`/api/dashboard/test-lab/projects/${r.projectKey}/environments/${r.environmentId}/runs/${r.runId}/evidence`,
  })).sort((a,b)=>b.recordedAt.localeCompare(a.recordedAt)||a.runId.localeCompare(b.runId));
  const profileProjects=[...new Set(environments.map(e=>e.projectKey))].sort();
  return {generatedAt:now.toISOString(),staleThresholdMs:TEST_LAB_STALE_MS,projects,environments,
    profiles:profileProjects.length?[{profile:TEST_LAB_PROFILE,version:1,projects:profileProjects,network:'offline',minimumMemoryBytes:minMemory,minimumDiskBytes:minDisk,readyTimeoutSeconds:180}]:[],runs};
}
