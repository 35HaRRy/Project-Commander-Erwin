import assert from 'node:assert/strict';
import {test} from 'node:test';
import Fastify from 'fastify';
import {createInMemoryAuthStore} from '../dist/auth-store.js';
import {registerAuthGuard} from '../dist/auth-middleware.js';
import {parseEnvServiceTokenEntries} from '../dist/auth.js';
const now=new Date('2027-01-02T16:00:00Z');
const binding={projectKey:'ALPHA',environmentId:'vm-a',registrationVersion:1,profile:'backup-alert-readiness-v1',commit:'a'.repeat(40),issue:237,pr:240};
const root='/api/dashboard/test-lab/lifecycle/projects/ALPHA';
async function fixture(t){
  const {registerTestLabLifecycleApi}=await import('../dist/test-lab-lifecycle-api.js');
  const auth=createInMemoryAuthStore(()=>now);const sessions={};
  for(const [name,roles] of Object.entries({viewer:{projectRoles:{ALPHA:'viewer'}},operator:{projectRoles:{ALPHA:'operator'}},admin:{projectRoles:{ALPHA:'admin'}},global:{globalRole:'admin'},foreign:{projectRoles:{BETA:'admin'}}})){
    const u=await auth.createUser({email:name+'@example.test',displayName:name,...roles});sessions[name]=await auth.createSession({userId:u.userId,provider:'github'});
  }
  const app=Fastify();t.after(()=>app.close());const calls=[];let available=true;
  const store={list:async project=>({registrations:project==='ALPHA'?[{binding,enabled:true}]:[],requests:[],execution:'not-connected'}),configure:async(...a)=>{calls.push(['configure',...a]);return{binding:a[0],enabled:a[1]}},request:async(...a)=>{calls.push(['request',...a]);return{runId:a[1],binding:a[0],status:'requested'}},change:async(...a)=>{calls.push(['change',...a]);return{runId:a[1],status:'approved'}}};
  await registerAuthGuard(app,{store:auth,now:()=>now,envServiceTokens:parseEnvServiceTokenEntries(JSON.stringify([{id:'fixture',name:'fixture',token:'fixture-token',role:'admin',scopes:['api:read','api:write'],projectKeys:null}]))});
  await registerTestLabLifecycleApi(app,{store,eligible:async()=>available,now:()=>now});
  const req=(method,url,who,payload,csrf=true)=>app.inject({method,url,headers:who==='service'?{authorization:'Bearer fixture-token'}:who?{cookie:'erwin_session='+sessions[who].rawToken,...(csrf?{'x-csrf-token':sessions[who].session.csrfToken,origin:'http://127.0.0.1:3000'}:{})}:{},payload});
  return{req,calls,auth,sessions,setAvailable:v=>{available=v}};
}
test('requires global human registration, verified scoped operator and exact body',async t=>{
  const f=await fixture(t); const cfg={binding,enabled:true,expectedVersion:0,confirmed:true};
  assert.equal((await f.req('PUT',root+'/environments/vm-a','admin',cfg)).statusCode,403);
  assert.equal((await f.req('PUT',root+'/environments/vm-a','global',cfg)).statusCode,200);
  assert.equal((await f.req('POST',root+'/requests','viewer',{binding,confirmed:true})).statusCode,403);
  assert.equal((await f.req('POST',root+'/requests','foreign',{binding,confirmed:true})).statusCode,403);
  assert.equal((await f.req('POST',root+'/requests','service',{binding,confirmed:true})).statusCode,403);
  assert.equal((await f.req('POST',root+'/requests','operator',{binding,confirmed:true},false)).statusCode,403);
  assert.equal((await f.req('POST',root+'/requests','operator',{binding:{...binding,projectKey:'BETA'},confirmed:true})).statusCode,400);
  assert.equal((await f.req('POST',root+'/requests','operator',{binding,confirmed:true,args:['secret']})).statusCode,400);
  f.setAvailable(false);assert.equal((await f.req('POST',root+'/requests','operator',{binding,confirmed:true})).statusCode,409);
  f.setAvailable(true);assert.equal((await f.req('POST',root+'/requests','operator',{binding,confirmed:true})).statusCode,201);
  assert.deepEqual(f.calls.map(c=>c[0]),['configure','request']);
  assert.equal(f.calls[1][3],f.sessions.operator.session.userId);
});
test('approval requires admin and current eligibility; stop is scoped; no runner HTTP entry point',async t=>{
  const f=await fixture(t);const p=root+'/requests/test-id';
  assert.equal((await f.req('POST',p+'/approve','operator',{binding,revision:1,confirmed:true})).statusCode,403);
  assert.equal((await f.req('POST',p+'/approve','admin',{binding,revision:1,confirmed:true})).statusCode,200);
  assert.equal((await f.req('POST',p+'/stop','operator',{revision:2,confirmed:true})).statusCode,200);
  assert.equal((await f.req('POST',p+'/admit','global',{revision:2,confirmed:true})).statusCode,404);
  await f.auth.revokeSession(f.sessions.admin.session.sessionId);assert.equal((await f.req('POST',p+'/approve','admin',{binding,revision:1,confirmed:true})).statusCode,401);
  assert.equal((await f.req('GET',root,'service')).statusCode,403);
});
