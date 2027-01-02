import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('scheduled paired checkpoint is due before the RPO deadline, not on completion date',async()=>{
  const { coherentCheckpointDue, coherentCheckpointStale, coherentCheckpointIntervalMs }=await import('../dist/coherent-checkpoint.js');
  const now = new Date('2027-01-01T23:00:00Z');
  assert.equal(coherentCheckpointIntervalMs,23*60*60*1000);
  assert.equal(coherentCheckpointDue(undefined,now),true);
  const capturedAt = new Date(now.getTime()-coherentCheckpointIntervalMs).toISOString();
  assert.equal(coherentCheckpointDue({capturedAt},now),true);
  assert.equal(coherentCheckpointDue({capturedAt:new Date(now.getTime()-coherentCheckpointIntervalMs+1).toISOString()},now),false);
  assert.equal(coherentCheckpointStale({capturedAt},now),false);
  assert.equal(coherentCheckpointStale({capturedAt:new Date(now.getTime()-26*60*60*1000).toISOString()},now),true);
  assert.equal(coherentCheckpointStale({capturedAt:'invalid'},now),true);
  assert.equal(coherentCheckpointStale({capturedAt:new Date(now.getTime()+1).toISOString()},now),true);
});

test('checkpoint coordinator holds one independently supplied fence for the entire capture; no work after fence loss',async()=>{
  const { runScheduledCheckpoint }=await import('../dist/coherent-checkpoint.js');
  const now = new Date('2027-01-01T23:00:00Z');
  let held=false, acquired=0, released=0, captures=0;
  const fence = { async withFence(work){
    acquired++; held=true;
    try { return await work(async()=>{if(!held)throw Error('fixture fence lost');}); }
    finally { held=false; released++; }
  }};
  assert.deepEqual(await runScheduledCheckpoint({latest:{capturedAt:now.toISOString()},now,fence,capture:async()=>{captures++;}}),{status:'not-due'});
  assert.equal(acquired,0);
  // A competing scheduler may publish while this one waits for the fence.
  assert.deepEqual(await runScheduledCheckpoint({latest:undefined,readLatest:async()=>({capturedAt:now.toISOString()}),now,nowAfterWait:()=>now,fence,capture:async()=>{assert.fail('duplicate capture');}}),{status:'not-due'});
  assert.equal(acquired,1);assert.equal(released,1);
  const outcome=await runScheduledCheckpoint({latest:undefined,now,fence,capture:async assertHeld=>{
    assert.equal(held,true); await assertHeld(); captures++; return {fixture:true};
  }});
  assert.deepEqual(outcome,{status:'captured',checkpoint:{fixture:true}});
  assert.equal(acquired,2); assert.equal(released,2); assert.equal(captures,1);
  await assert.rejects(()=>runScheduledCheckpoint({latest:undefined,now,fence,capture:async assertHeld=>{held=false;await assertHeld();}}),/fence lost/);
  assert.equal(released,3);
  assert.equal(held,false);
});

test('pair capture refuses an unfenced or overlapping database source without creating artifacts',async()=>{
  const { captureCoherentCheckpoint }=await import('../dist/coherent-checkpoint.js');
  const root=await mkdtemp(join(tmpdir(),'coherent-checkpoint-test-'));
  try {
    const checkpointId='paired-'+'a'.repeat(32);
    const pool={async connect(){assert.fail('source connection before fence authorization');}};
    const params={root:join(root,checkpointId),checkpointId,key:Buffer.alloc(32,1),
      appPool:pool,statePool:pool,visibilityPool:pool,appDatabase:'app',stateDatabase:'state',visibilityDatabase:'visibility',memoryRepositories:[]};
    await assert.rejects(()=>captureCoherentCheckpoint({...params,assertFence:async()=>{throw Error('fence absent');}}),/fence absent/);
    await assert.rejects(()=>captureCoherentCheckpoint({...params,visibilityDatabase:'app',assertFence:async()=>{}}),/distinct/);
    assert.deepEqual(await readdir(root),[]);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('latest pair and retention trust authenticated capture evidence, ignore incomplete and wrong-key directories',async()=>{
  const { latestCoherentCheckpoint, removeExpiredCoherentCheckpoints }=await import('../dist/coherent-checkpoint.js');
  const { writeEncryptedArtifact }=await import('../dist/backup-artifact.js');
  const { mkdir }=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'coherent-checkpoint-evidence-'));
  const key=Buffer.alloc(32,6);
  const now=new Date('2027-03-02T12:00:00Z');
  try {
    const fixture=async(hex,capturedAt,completedAt,secret=key)=>{
      const id='paired-'+hex.repeat(32),dir=join(root,id);
      await mkdir(dir);
      const temporalId='temporal-'+hex.repeat(32);
      const state=await writeEncryptedArtifact(join(dir,'temporal','state','postgres','w.jsonl.gz.enc'),['{}\n'],secret,temporalId+'-state/postgres/w.jsonl.gz.enc');
      const visibility=await writeEncryptedArtifact(join(dir,'temporal','visibility','postgres','w.jsonl.gz.enc'),['{}\n'],secret,temporalId+'-visibility/postgres/w.jsonl.gz.enc');
      const metadata=data=>({tables:{w:{...data,file:'postgres/w.jsonl.gz.enc',rowCount:1}},sequences:{}});
      await writeEncryptedArtifact(join(dir,'temporal','checkpoint.json.gz.enc'),[JSON.stringify({format:'quiesced-temporal-persistence-v1',checkpointId:temporalId,stateDatabase:'state',visibilityDatabase:'visibility',state:metadata(state),visibility:metadata(visibility)})],secret,temporalId+'/checkpoint');
      await writeEncryptedArtifact(join(dir,'pair.json.gz.enc'),[JSON.stringify({format:'coherent-checkpoint-v1',checkpointId:id,capturedAt,completedAt,
        appDatabase:'app',stateDatabase:'state',visibilityDatabase:'visibility',app:{tables:{},sequences:{}},memory:{repositories:[],directories:[],files:[]},temporal:{checkpointId:temporalId,stateTables:1,visibilityTables:1}})],secret,id+'/pair');
      return id;
    };
    const expired=await fixture('a','2027-01-20T23:00:00Z','2027-01-20T23:01:00Z');
    const monthly=await fixture('b','2027-01-01T23:00:00Z','2027-01-01T23:01:00Z');
    const latest=await fixture('c','2027-03-01T23:00:00Z','2027-03-02T00:01:00Z');
    const bad=await fixture('d','2027-03-02T11:00:00Z','2027-03-02T11:01:00Z',Buffer.alloc(32,7));
    const incomplete='paired-'+'e'.repeat(32);await mkdir(join(root,incomplete));
    const missing=await fixture('f','2027-03-02T11:00:00Z','2027-03-02T11:01:00Z');
    await rm(join(root,missing,'temporal','visibility','postgres','w.jsonl.gz.enc'));
    assert.equal((await latestCoherentCheckpoint(root,key,now)).checkpointId,latest);
    assert.equal(await removeExpiredCoherentCheckpoints(root,key,now),1);
    assert.deepEqual((await readdir(root)).sort(),[monthly,latest,bad,incomplete,missing].sort());
    assert.ok(!((await readdir(root)).includes(expired)));
  }finally{await rm(root,{recursive:true,force:true});}
});

test('only authenticated recent failure markers can generate sanitized checkpoint failure evidence',async()=>{
  const {recordCoherentCheckpointFailure,recentCoherentCheckpointFailures}=await import('../dist/coherent-checkpoint.js');
  const root=await mkdtemp(join(tmpdir(),'coherent-checkpoint-failure-'));
  const key=Buffer.alloc(32,4);
  const now=new Date('2027-01-01T12:00:00Z');
  try{
    const correct='paired-'+'1'.repeat(32),forged='paired-'+'2'.repeat(32),old='paired-'+'3'.repeat(32);
    await recordCoherentCheckpointFailure(root,correct,key,now);
    await recordCoherentCheckpointFailure(root,forged,Buffer.alloc(32,5),now);
    await recordCoherentCheckpointFailure(root,old,key,new Date(now.getTime()-49*60*60*1000));
    assert.deepEqual(await recentCoherentCheckpointFailures(root,key,now),[{checkpointId:correct,failedAt:now.toISOString()}]);
  }finally{await rm(root,{recursive:true,force:true});}
});
