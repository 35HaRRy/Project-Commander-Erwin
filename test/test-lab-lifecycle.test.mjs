import assert from 'node:assert/strict';
import { test } from 'node:test';
const binding={projectKey:'ALPHA',environmentId:'vm-a',registrationVersion:1,profile:'backup-alert-readiness-v1',commit:'a'.repeat(40),issue:237,pr:240};
const now='2027-01-02T16:00:00.000Z';
const get=()=>import('../dist/test-lab-lifecycle.js');
test('request contract accepts only fixed offline identity and exact version',async()=>{
  const {parseTestLabBinding}=await get();
  assert.deepEqual(parseTestLabBinding(binding),binding);
  for(const raw of [{...binding,args:['shell']},{...binding,profile:'live'},{...binding,registrationVersion:0},{...binding,commit:'master'},{...binding,issue:0},{...binding,projectKey:'../ALPHA'}])assert.throws(()=>parseTestLabBinding(raw));
});
test('approval and admission require exact version, identity and fresh affirmative conditions',async()=>{
  const {createTestLabRequest,transitionTestLabRun}=await get();
  const r=createTestLabRequest(binding,'request-a','operator',now);
  assert.equal(r.status,'requested');
  assert.throws(()=>transitionTestLabRun(r,{type:'admit',revision:1,actor:'synthetic-fixture',binding,eligible:true},now));
  const a=transitionTestLabRun(r,{type:'approve',revision:1,actor:'admin',binding,eligible:true},now);
  assert.equal(a.status,'approved');
  assert.throws(()=>transitionTestLabRun(a,{type:'admit',revision:1,actor:'synthetic-fixture',binding,eligible:true},now));
  assert.throws(()=>transitionTestLabRun(a,{type:'admit',revision:2,actor:'synthetic-fixture',binding:{...binding,commit:'b'.repeat(40)},eligible:true},now));
  assert.throws(()=>transitionTestLabRun(a,{type:'admit',revision:2,actor:'synthetic-fixture',binding,eligible:false},now));
  assert.equal(transitionTestLabRun(a,{type:'admit',revision:2,actor:'synthetic-fixture',binding,eligible:true},now).status,'admitted');
});
test('uncertain admission stays reserved and stop cannot masquerade as cleanup',async()=>{
  const {createTestLabRequest,transitionTestLabRun,isTestLabReserved}=await get();
  const r=createTestLabRequest(binding,'request-b','operator',now);
  const a=transitionTestLabRun(r,{type:'approve',revision:1,actor:'admin',binding,eligible:true},now);
  const b=transitionTestLabRun(a,{type:'admit',revision:2,actor:'synthetic-fixture',binding,eligible:true},now);
  const u=transitionTestLabRun(b,{type:'uncertain',revision:3,actor:'synthetic-fixture'},now);
  assert.equal(u.status,'uncertain'); assert.equal(isTestLabReserved(u),true);
  assert.throws(()=>transitionTestLabRun(u,{type:'admit',revision:4,actor:'synthetic-fixture',binding,eligible:true},now));
  const s=transitionTestLabRun(u,{type:'stop',revision:4,actor:'operator'},now);
  assert.equal(s.status,'stop-requested');assert.equal(isTestLabReserved(s),true);
  const failed=transitionTestLabRun(s,{type:'settle',revision:5,actor:'synthetic-fixture',result:'failed',cleanup:'failed'},now);
  assert.equal(failed.status,'uncertain');assert.equal(isTestLabReserved(failed),true);
  const done=transitionTestLabRun(failed,{type:'settle',revision:6,actor:'synthetic-fixture',result:'failed',cleanup:'stopped'},now);
  assert.equal(done.status,'failed');assert.equal(isTestLabReserved(done),false);
  assert.throws(()=>transitionTestLabRun(done,{type:'stop',revision:7,actor:'operator'},now));
});
test('cancel prior to admission requires no synthetic execution or cleanup claim',async()=>{
  const {createTestLabRequest,transitionTestLabRun,isTestLabReserved}=await get();
  const r=createTestLabRequest(binding,'request-c','operator',now);
  const s=transitionTestLabRun(r,{type:'stop',revision:1,actor:'operator'},now);
  assert.equal(s.status,'cancelled');assert.equal(s.cleanup,'not-started');assert.equal(isTestLabReserved(s),false);
  assert.deepEqual(transitionTestLabRun(s,{type:'stop',revision:1,actor:'operator'},now),s);
  assert.deepEqual(transitionTestLabRun(s,{type:'stop',revision:2,actor:'operator'},now),s);
});
