import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { validateRequest, offlineProfile, claimRun, writeEvidence } from '../scripts/test-lab-contract.mjs';

const sha = 'a'.repeat(40);
const digest = n => `sha256:${n.repeat(64)}`;
const request = { schemaVersion: 1, profile: 'backup-alert-readiness-v1', runId: 'r1', environmentId: 'pilot', hostname: 'lab-vm', uid: 1002, commit: sha, projectKey: 'ERWIN', issue: 234, pr: 235, images: { erwin: digest('a'), postgres: digest('b'), temporal: digest('c'), n8n: digest('d') } };

test('only the reviewed offline profile and exact identifiers are accepted', () => {
  assert.deepEqual(validateRequest(request), request);
  for (const invalid of [{profile:'slack-live'}, {runId:'../escape'}, {commit:'master'}, {uid:0}, {hostname:'host;bad'}, {issue:0}, {images:{...request.images,n8n:'latest'}}, {extraCommand:'printenv'}, {images:{...request.images,extra:digest('e')}}]) {
    assert.throws(() => validateRequest({...request,...invalid}), /invalid test lab request/);
  }
});

test('offline profile declares fixed, internal-only synthetic services with no host mounts or published ports', () => {
  const profile = offlineProfile(request);
  assert.equal(profile.networks.default.internal,true);
  assert.deepEqual(Object.keys(profile.services).sort(), ['maintenance-api','migrate','n8n','postgres','temporal']);
  for (const s of Object.values(profile.services)) {
    assert.equal(s.pull_policy,'never');
    assert.equal(s.restart,'no');
    for (const key of ['ports','privileged','build','develop','network_mode','env_file','devices','external_links','cap_add']) assert.equal(Object.hasOwn(s,key),false);
    for (const volume of s.volumes??[]) assert.match(volume,/^[a-z][a-z0-9-]*:\//);
    assert.match(s.image,/^sha256:[a-f0-9]{64}$/);
  }
  assert.equal(JSON.stringify(profile).includes('slack.com'),false);
});

test('claim is exclusive and evidence preserves fixed metadata, not raw subprocess output',t=>{
  const dir=mkdtempSync(join(tmpdir(),'erwin-lab-contract-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const validated=validateRequest(request);
  const claim=claimRun(dir,validated);
  assert.throws(()=>claimRun(dir,validated),/already claimed/);
  writeEvidence(claim,validated,{result:'blocked',reason:'runtime-unavailable',cleanup:'not-started',elapsedMs:5});
  assert.throws(()=>writeEvidence(claim,validated,{result:'pass',reason:'runtime-unavailable',cleanup:'not-started',elapsedMs:2,stdout:'private'}),/invalid evidence/);
  const record=JSON.parse(readFileSync(join(claim,'evidence.json'),'utf8'));
  assert.equal(record.commit,sha); assert.equal(record.result,'blocked'); assert.equal(record.cleanup,'not-started');
  assert.equal(record.externalDelivery,'not-tested');
  assert.equal(record.model,'not-recorded');
  assert.throws(()=>writeEvidence(claim,validated,{result:'blocked',reason:'runtime-unavailable',cleanup:'not-started',elapsedMs:9}),/already recorded/);
});

import { runOfflineReadiness } from '../scripts/test-lab-runner.mjs';
function runnerFixture(t,overrides={}) {
  const root=mkdtempSync(join(tmpdir(),'erwin-lab-runner-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const calls=[];
  const adapter={
    async preflight(plan){calls.push(['preflight',plan.project]);return {ok:true,freeMemoryBytes:3*1024**3,freeDiskBytes:9*1024**3}},
    async start(plan){calls.push(['start',plan.project])},
    async verify(plan){calls.push(['verify',plan.project]);return true},
    async stop(plan){calls.push(['stop',plan.project]);return true},
    ...overrides,
  };
  return {root,calls,adapter};
}
test('a rejected preflight never starts or stops anything and preserves blocked evidence',async(t)=>{
  const f=runnerFixture(t,{async preflight(){return {ok:false,reason:'identity-mismatch'}}});
  const r=await runOfflineReadiness(request,f.root,f.adapter);
  assert.equal(r.result,'blocked'); assert.equal(r.cleanup,'not-started'); assert.deepEqual(f.calls,[]);
  await assert.rejects(()=>runOfflineReadiness(request,f.root,f.adapter),/already claimed/);
});
test('bounded fixed readiness pass cleans up the same project and never claims external delivery',async(t)=>{
  const f=runnerFixture(t); const r=await runOfflineReadiness(request,f.root,f.adapter);
  assert.equal(r.result,'passed'); assert.equal(r.externalDelivery,'not-tested');
  assert.deepEqual(f.calls.map(x=>x[0]),['preflight','start','verify','stop']);
  assert.equal(new Set(f.calls.map(x=>x[1])).size,1);
  const dir=join(f.root,request.runId); const p=JSON.parse(readFileSync(join(dir,'plan.json'),'utf8'));
  assert.match(p.project,/^erwinlab-r1-[a-f0-9]{12}$/); assert.equal(p.commit,sha);
  assert.equal(JSON.parse(readFileSync(join(dir,'preflight.json'),'utf8')).freeDiskBytes,9*1024**3);
});
test('failed start still stops only the claimed project; raw errors are never saved',async(t)=>{
  const f=runnerFixture(t,{async start(){throw new Error('private fixture output')}});
  const r=await runOfflineReadiness(request,f.root,f.adapter);
  assert.deepEqual(f.calls.map(x=>x[0]),['preflight','stop']);
  assert.equal(r.result,'failed'); assert.equal(r.reason,'start-failed'); assert.equal(r.cleanup,'stopped');
  assert.doesNotMatch(JSON.stringify(r),/private fixture output/);
});
test('failed cleanup remains a failed run and no duplicate can continue',async(t)=>{
  const f=runnerFixture(t,{async stop(){return false}});
  const r=await runOfflineReadiness(request,f.root,f.adapter);
  assert.equal(r.result,'failed'); assert.equal(r.reason,'cleanup-failed'); assert.equal(r.cleanup,'failed');
  await assert.rejects(()=>runOfflineReadiness(request,f.root,f.adapter),/already claimed/);
});

import { createLocalAdapter } from '../scripts/test-lab.mjs';
import { spawnSync } from 'node:child_process';
test('a different operator identity is blocked by the real local adapter before Docker commands',async(t)=>{
  const root=mkdtempSync(join(tmpdir(),'erwin-lab-local-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const r=await runOfflineReadiness({...request,hostname:hostname()==='unrelated-vm'?'other-vm':'unrelated-vm'},root,createLocalAdapter(root));
  assert.equal(r.result,'blocked');assert.equal(r.reason,'identity-mismatch');assert.equal(r.cleanup,'not-started');
});
test('the actual CLI blocks unmatched VM identity and records no live success',t=>{
  const root=mkdtempSync(join(tmpdir(),'erwin-lab-cli-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'request.json');
  // This file is deliberately synthetic; the real adapter must reject before runtime inspection.
  const mismatch={...request,hostname:hostname()==='unrelated-vm'?'other-vm':'unrelated-vm'};
  writeFileSync(file,JSON.stringify(mismatch));
  const child=spawnSync(process.execPath,['scripts/test-lab.mjs',file,root,root],{encoding:'utf8'});
  assert.equal(child.status,1);
  const r=JSON.parse(child.stdout);
  assert.equal(r.reason,'identity-mismatch');assert.equal(r.cleanup,'not-started');assert.equal(r.externalDelivery,'not-tested');
});
test('interruption before start does not stop other resources; interruption after start still cleans up',async(t)=>{
  const first=runnerFixture(t);
  const a=await runOfflineReadiness(request,first.root,first.adapter,{aborted:()=>true});
  assert.equal(a.reason,'interrupted');assert.deepEqual(first.calls.map(x=>x[0]),['preflight']);
  let interrupted=false;
  const second=runnerFixture(t,{async start(){interrupted=true;}});
  const b=await runOfflineReadiness(request,second.root,second.adapter,{aborted:()=>interrupted});
  assert.equal(b.reason,'interrupted');assert.equal(b.cleanup,'stopped');assert.deepEqual(second.calls.map(x=>x[0]),['preflight','stop']);
});

test('official Compose normalizes the fixed offline fixture without pulling or starting containers',{skip:process.env.ERWIN_TESTLAB_COMPOSE_CONFIG!=='1'},t=>{
  const root=mkdtempSync(join(tmpdir(),'erwin-lab-compose-config-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'fixture.json');
  writeFileSync(file,JSON.stringify(offlineProfile(request)));
  const result=spawnSync('docker',['compose','--project-directory',root,'--env-file','/dev/null','-p','erwinlab-config-test','-f',file,'config','--format','json'],{encoding:'utf8',timeout:15_000});
  assert.equal(result.status,0,'Compose must accept the reviewed profile configuration');
  const config=JSON.parse(result.stdout);
  assert.equal(config.networks.default.internal,true);
  assert.equal(Object.keys(config.networks).length,1);
  assert.equal(Object.keys(config.services).length,5);
  for(const s of Object.values(config.services)){
    assert.equal(s.pull_policy,'never');assert.ok(Object.values(request.images).includes(s.image));
    assert.ok(!s.ports?.length); assert.ok(s.volumes?.every(v=>v.type==='volume')??true);
    assert.ok(!s.privileged&&!s.build&&!s.network_mode);
  }
});
