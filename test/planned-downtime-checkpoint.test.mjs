import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const plan={installationId:'isolated-fixture',writers:[
  {id:'fixture-intake',kind:'intake'},{id:'fixture-app',kind:'application'},
  {id:'fixture-memory',kind:'memory'},{id:'fixture-temporal',kind:'temporal'}],
  sourceDatabases:['fixture_app','fixture_state','fixture_visibility']};
const snapshot={installationId:plan.installationId,writers:plan.writers.map(item=>({...item,running:true})),intakeOpen:true};
const windowAt=now=>({installationId:plan.installationId,windowId:'fixture-window',startsAt:new Date(now.getTime()-60000).toISOString(),endsAt:new Date(now.getTime()+900000).toISOString()});
const databases=plan.sourceDatabases.map((name,index)=>({name,oid:index+100,clusterIdentifier:'123456789',allowConnections:true}));
function fixture(){
  const events=[];
  let pending;
  let stopped=false,admissionClosed=false,open=true;
  const journal={read:async()=>pending,create:async value=>{assert.equal(pending,undefined);events.push('journal');pending=structuredClone(value);},clear:async id=>{assert.equal(pending.operationId,id);events.push('clear');pending=undefined;}};
  const lifecycle={
    snapshot:async()=>{events.push('snapshot');return snapshot;},
    closeIntakeAndDrain:async()=>{assert.ok(pending);open=false;events.push('drain');},
    stopAndFenceWriters:async()=>{assert.equal(open,false);stopped=true;events.push('stop');},
    assertFenced:async()=>{assert.equal(stopped,true);assert.equal(open,false);},
    holdIntakeClosed:async()=>{open=false;events.push('hold-intake');},
    restoreWriters:async()=>{assert.equal(admissionClosed,false);assert.equal(open,false);stopped=false;events.push('restore-writers');},
    verifyRestored:async()=>{assert.equal(stopped,false);events.push('verify-restored');},
    restoreIntake:async prior=>{assert.equal(stopped,false);open=prior.intakeOpen;events.push('restore-intake');},
  };
  const admission={
    withExclusive:async work=>{events.push('lock');try{return await work();}finally{events.push('unlock');}},
    prepare:async()=>{events.push('prepare');return databases;},
    closeAdmissions:async()=>{assert.equal(stopped,true);assert.ok(pending);admissionClosed=true;events.push('close-admissions');},
    assertClosed:async()=>{assert.equal(admissionClosed,true);assert.equal(stopped,true);},
    restoreAdmissions:async inventory=>{assert.deepEqual(inventory,databases);admissionClosed=false;events.push('restore-admissions');},
  };
  return {events,journal,lifecycle,admission,window:windowAt(new Date()),get pending(){return pending;},get open(){return open;},get stopped(){return stopped;},get admissionClosed(){return admissionClosed;}};
}

test('planned downtime records intent before draining and captures under both continuous fences, then restores in safe order',async()=>{
  const {runPlannedDowntimeCheckpoint}=await import('../dist/planned-downtime-checkpoint.js');
  const f=fixture();
  const now=new Date('2027-01-01T12:00:00Z');
  const fresh=await runPlannedDowntimeCheckpoint({plan,...f,window:windowAt(now),readLatest:async()=>({capturedAt:now.toISOString()}),now:()=>now,capture:async()=>assert.fail('capture while fresh')});
  assert.equal(fresh.status,'not-due');assert.deepEqual(f.events,['lock','unlock']);
  f.events.length=0;
  const result=await runPlannedDowntimeCheckpoint({plan,...f,window:windowAt(now),readLatest:async()=>undefined,now:()=>now,
    capture:async assertHeld=>{await assertHeld();f.events.push('capture');assert.equal(f.open,false);assert.equal(f.stopped,true);assert.equal(f.admissionClosed,true);return {captured:true};}});
  assert.deepEqual(result,{status:'captured',checkpoint:{captured:true}});
  assert.deepEqual(f.events,['lock','snapshot','prepare','journal','drain','stop','close-admissions','capture','hold-intake','restore-admissions','restore-writers','verify-restored','restore-intake','clear','unlock']);
  assert.equal(f.pending,undefined);assert.equal(f.open,true);
});

test('capture failure rolls back; failed recovery keeps the durable intent and never reopens intake',async()=>{
  const {runPlannedDowntimeCheckpoint,recoverPlannedDowntimeCheckpoint}=await import('../dist/planned-downtime-checkpoint.js');
  const f=fixture(),capture=async()=>{throw Error('synthetic capture failure');};
  await assert.rejects(()=>runPlannedDowntimeCheckpoint({plan,...f,readLatest:async()=>undefined,capture}),/capture/i);
  assert.equal(f.pending,undefined);assert.equal(f.open,true);assert.equal(f.admissionClosed,false);
  const restore=f.lifecycle.restoreWriters;
  f.lifecycle.restoreWriters=async()=>{throw Error('synthetic readiness failure');};
  await assert.rejects(()=>runPlannedDowntimeCheckpoint({plan,...f,readLatest:async()=>undefined,capture}),/recovery/i);
  assert.ok(f.pending);assert.equal(f.open,false);assert.equal(f.admissionClosed,false);
  const due=await runPlannedDowntimeCheckpoint({plan,...f,readLatest:async()=>({capturedAt:new Date().toISOString()}),capture:async()=>assert.fail('another attempt before recovery')});
  assert.equal(due.status,'recovery-required');
  f.lifecycle.restoreWriters=restore;
  await assert.rejects(()=>recoverPlannedDowntimeCheckpoint({plan:{...plan,installationId:'unrelated-fixture'},...f}),/installation/i);
  assert.ok(f.pending);assert.equal(f.open,false);
  await recoverPlannedDowntimeCheckpoint({plan,...f});
  assert.equal(f.pending,undefined);assert.equal(f.open,true);
});

test('incomplete registered lifecycle inventory fails closed before any mutation',async()=>{
  const {runPlannedDowntimeCheckpoint}=await import('../dist/planned-downtime-checkpoint.js');
  const f=fixture();
  f.lifecycle.snapshot=async()=>({...snapshot,writers:snapshot.writers.filter(w=>w.kind!=='memory')});
  await assert.rejects(()=>runPlannedDowntimeCheckpoint({plan,...f,readLatest:async()=>undefined,capture:async()=>assert.fail('capture with missing writer')}),/inventory/i);
  assert.equal(f.pending,undefined);assert.equal(f.open,true);assert.deepEqual(f.events,['lock','unlock']);
});

test('file journal survives coordinator restart and refuses overwrite or incorrect removal',async()=>{
  const {FileDowntimeJournal}=await import('../dist/planned-downtime-checkpoint.js');
  const dir=await mkdtemp(join(tmpdir(),'erwin-fixture-journal-'));
  try{
    const file=join(dir,'intent.json');
    const first=new FileDowntimeJournal(file),second=new FileDowntimeJournal(file);
    const intent={version:1,operationId:'a'.repeat(32),installationId:plan.installationId,windowId:'fixture-window',snapshot,databases};
    assert.equal(await first.read(),undefined);
    await first.create(intent);assert.deepEqual(await second.read(),intent);
    await assert.rejects(()=>second.create({...intent,operationId:'b'.repeat(32)}));
    await assert.rejects(()=>second.clear('b'.repeat(32)));
    assert.deepEqual(await first.read(),intent);
    await second.clear(intent.operationId);assert.equal(await first.read(),undefined);
  }finally{await rm(dir,{recursive:true,force:true});}
});


test('outside or expired approved downtime window never starts uncontrolled maintenance',async()=>{
  const {runPlannedDowntimeCheckpoint}=await import('../dist/planned-downtime-checkpoint.js');
  const f=fixture(),now=new Date('2027-01-01T12:00:00Z');
  const future=windowAt(new Date(now.getTime()+3600000));
  assert.equal((await runPlannedDowntimeCheckpoint({plan,...f,window:future,now:()=>now,readLatest:async()=>undefined,capture:async()=>assert.fail('outside window')})).status,'outside-window');
  assert.deepEqual(f.events,['lock','unlock']);
  f.events.length=0;
  let clock=now;
  await assert.rejects(()=>runPlannedDowntimeCheckpoint({plan,...f,window:windowAt(now),now:()=>clock,readLatest:async()=>undefined,
    capture:async assertHeld=>{clock=new Date(now.getTime()+910000);await assertHeld();}}),/capture failed/i);
  assert.equal(f.open,true);assert.equal(f.pending,undefined);
});

test('paired backup entry point reports authenticated failure after safe rollback',async()=>{
  const {runPlannedCoherentBackup}=await import('../dist/planned-downtime-checkpoint.js');
  const {recentCoherentCheckpointFailures}=await import('../dist/coherent-checkpoint.js');
  const f=fixture(),root=await mkdtemp(join(tmpdir(),'erwin-paired-supervisor-failure-'));
  const key=Buffer.alloc(32,33);
  const pool={async connect(){throw Error('synthetic reader unavailable');}};
  try{
    await assert.rejects(()=>runPlannedCoherentBackup({plan,...f,backupRoot:root,key,
      appPool:pool,statePool:pool,visibilityPool:pool,appDatabase:'fixture_app',stateDatabase:'fixture_state',visibilityDatabase:'fixture_visibility',memoryRepositories:[]}),/capture failed/i);
    assert.equal(f.open,true);assert.equal(f.pending,undefined);
    const markers=await recentCoherentCheckpointFailures(root,key);
    assert.equal(markers.length,1);
    assert.match(markers[0].checkpointId,/^paired-[a-f0-9]{32}$/);
  }finally{await rm(root,{recursive:true,force:true});}
});


test('overlapping scheduler receives busy without false failure alert or lifecycle mutations',async()=>{
  const {runPlannedDowntimeCheckpoint,CheckpointCoordinatorBusy}=await import('../dist/planned-downtime-checkpoint.js');
  const f=fixture();
  f.admission.withExclusive=async()=>{throw new CheckpointCoordinatorBusy('fixture overlapping coordinator');};
  assert.equal((await runPlannedDowntimeCheckpoint({plan,...f,readLatest:async()=>undefined,capture:async()=>assert.fail('overlap')})).status,'busy');
  assert.equal(f.pending,undefined);assert.equal(f.open,true);
});
