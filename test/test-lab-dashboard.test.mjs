import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createInMemoryAuthStore } from '../dist/auth-store.js';
import { registerAuthGuard } from '../dist/auth-middleware.js';
import { parseEnvServiceTokenEntries } from '../dist/auth.js';

const now = new Date('2027-01-02T14:00:00.000Z');
const baseUrl = '/api/dashboard/test-lab';
const imageIds = { erwin: 'sha256:'+'a'.repeat(64), postgres: 'sha256:'+'b'.repeat(64), temporal: 'sha256:'+'c'.repeat(64), n8n: 'sha256:'+'d'.repeat(64) };
function environment(projectKey, environmentId, observedAt='2027-01-02T13:59:00.000Z') {
  return {projectKey,environmentId,observedAt,runtime:'rootless-verified',freeMemoryBytes:3*1024**3,freeDiskBytes:8*1024**3,availability:'available'};
}
function evidence(projectKey, environmentId, runId) {
  return {schemaVersion:1,profile:'backup-alert-readiness-v1',runId,environmentId,commit:'e'.repeat(40),projectKey,issue:237,pr:240,images:imageIds,model:'not-recorded',externalDelivery:'not-tested',result:'passed',reason:'readiness-verified',cleanup:'stopped',elapsedMs:43581,recordedAt:'2027-01-02T13:58:00.000Z'};
}
async function fixture(t) {
  const {registerTestLabDashboardApi}=await import('../dist/test-lab-dashboard-api.js');
  const dir=await mkdtemp(join(tmpdir(),'test-lab-view-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'snapshot.json');
  const snapshot={schemaVersion:1,environments:[environment('ALPHA','vm-a'),environment('ALPHA','stale-vm','2027-01-02T12:00:00.000Z'),environment('BETA','vm-b')],runs:[evidence('ALPHA','vm-a','a-run'),evidence('ALPHA','missing-vm','old-run'),evidence('BETA','vm-b','b-run')]};
  const save=data=>writeFile(path,JSON.stringify(data),{mode:0o600});
  await save(snapshot);
  const store=createInMemoryAuthStore(()=>now);
  const alphaUser=await store.createUser({email:'alpha@example.test',displayName:'Alpha',projectRoles:{ALPHA:'viewer'}});
  const globalUser=await store.createUser({email:'global@example.test',displayName:'Global',globalRole:'viewer'});
  const alpha=await store.createSession({userId:alphaUser.userId,provider:'github'});
  const global=await store.createSession({userId:globalUser.userId,provider:'github'});
  const app=Fastify(); t.after(()=>app.close());
  await registerAuthGuard(app,{store,now:()=>now,envServiceTokens:parseEnvServiceTokenEntries(JSON.stringify([{id:'synthetic-service',name:'synthetic-service',token:'synthetic-fixture',role:'viewer',scopes:['api:read'],projectKeys:['ALPHA']}]))});
  await registerTestLabDashboardApi(app,{snapshotPath:path,now:()=>now});
  const get=(url,s=alpha)=>app.inject({method:'GET',url,headers:s?{cookie:'erwin_session='+s.rawToken}:{}});
  return {app,store,alpha,global,get,snapshot,save,path,dir};
}
test('scoped list exposes only authorized environments and immutable redacted run history',async t=>{
  const f=await fixture(t);
  const r=await f.get(baseUrl); assert.equal(r.statusCode,200,r.body);
  const b=r.json(); assert.deepEqual(b.projects,['ALPHA']);
  assert.deepEqual(b.environments.map(e=>e.environmentId).sort(),['stale-vm','vm-a']);
  assert.equal(b.environments.find(e=>e.environmentId==='stale-vm').availability,'stale');
  assert.equal(b.environments.find(e=>e.environmentId==='vm-a').availability,'available');
  assert.equal(b.runs.find(e=>e.runId==='old-run').environmentStatus,'unregistered');
  assert.equal(b.runs.find(e=>e.runId==='a-run').result,'passed');
  assert.equal(b.runs.find(e=>e.runId==='a-run').model,'unknown');
  assert.equal(b.profiles[0].network,'offline');
  assert.ok(!r.body.includes('BETA')&&!r.body.includes('b-run')&&!r.body.includes(f.dir));
  assert.equal((await f.get(baseUrl+'?project=BETA')).statusCode,403);
  const g=(await f.get(baseUrl,f.global)).json(); assert.deepEqual(g.projects,['ALPHA','BETA']);
  assert.equal((await f.get(baseUrl+'?status=failed')).json().runs.length,0);
});
test('evidence authorization uses exact Project, environment and run path and rejects conflicting selectors',async t=>{
  const f=await fixture(t);
  const path=baseUrl+'/projects/ALPHA/environments/vm-a/runs/a-run/evidence';
  const own=await f.get(path); assert.equal(own.statusCode,200); assert.equal(own.json().runId,'a-run');
  assert.equal(own.headers['cache-control'],'no-store');
  assert.equal((await f.get(path,null)).statusCode,401);
  assert.equal((await f.app.inject({method:'GET',url:path,headers:{authorization:'Bearer synthetic-fixture'}})).statusCode,403);
  assert.equal((await f.app.inject({method:'POST',url:baseUrl,headers:{cookie:'erwin_session='+f.alpha.rawToken},payload:{}})).statusCode,403);
  assert.equal((await f.get(path+'?project=BETA')).statusCode,403);
  assert.equal((await f.get(baseUrl+'/projects/BETA/environments/vm-b/runs/b-run/evidence?project=ALPHA')).statusCode,403);
  assert.equal((await f.get(baseUrl+'/projects/ALPHA/environments/vm-b/runs/b-run/evidence')).statusCode,404);
  assert.equal((await f.get(baseUrl+'?profile=unknown')).statusCode,400);
  assert.equal((await f.get(baseUrl+'?project=ALPHA&project=BETA')).statusCode,403);
  await f.store.revokeSession(f.alpha.session.sessionId);
  assert.equal((await f.get(path)).statusCode,401);
});
test('unconfigured, malformed, duplicate and symlink snapshots fail closed without exposing arbitrary data',async t=>{
  const f=await fixture(t);
  await f.save({...f.snapshot,runs:[{...f.snapshot.runs[0],credential:'DO-NOT-DISCLOSE'}]});
  let r=await f.get(baseUrl); assert.equal(r.statusCode,503); assert.ok(!r.body.includes('DO-NOT-DISCLOSE'));
  await f.save({...f.snapshot,environments:[{...f.snapshot.environments[0],observedAt:'2027-01-02T14:01:00.000Z'}]});
  assert.equal((await f.get(baseUrl)).statusCode,503);
  await f.save({...f.snapshot,runs:[f.snapshot.runs[0],f.snapshot.runs[0]]});
  assert.equal((await f.get(baseUrl)).statusCode,503);
  await f.save({schemaVersion:1,environments:[],runs:[]});
  r=await f.get(baseUrl); assert.equal(r.statusCode,200); assert.deepEqual(r.json().environments,[]);
  await rm(f.path); const other=join(f.dir,'other.json'); await writeFile(other,'{}'); await symlink(other,f.path);
  r=await f.get(baseUrl); assert.equal(r.statusCode,503); assert.ok(!r.body.includes(f.dir));
});
