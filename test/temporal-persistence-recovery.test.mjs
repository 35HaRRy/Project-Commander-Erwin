import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { exportEncryptedTemporal } from '../dist/maintenance-streaming.js';
import { captureQuiescedTemporalPersistence } from '../dist/temporal-persistence-checkpoint.js';
import { captureCoherentCheckpoint, latestCoherentCheckpoint, restoreCoherentCheckpoint, runScheduledCheckpoint } from '../dist/coherent-checkpoint.js';

const project='erwin-persistence-fixture-'+randomUUID().slice(0,8);
const file=resolve('test/fixtures/compose.temporal-recovery.yaml');
const workflowPath=resolve('test/fixtures/temporal-recovery-workflow.js');
function compose(...args) {
  return execFileSync('docker',['compose','-p',project,'-f',file,...args],{encoding:'utf8',timeout:300_000}).trim();
}
function port(service,number){return compose('port',service,String(number)).split(':').at(-1);}
function db(name){return new pg.Pool({connectionString:`postgresql://fixture:isolated-fixture-only@127.0.0.1:${port('postgres',5432)}/${name}`,max:1});}
async function waitForQuery(handle){
  const deadline=Date.now()+45_000;
  while(Date.now()<deadline){
    try { return await handle.query('restoredFixtureReady'); }catch { await delay(250); }
  }
  assert.fail('Workflow did not reach its signal wait');
}
async function withWorker(service,work) {
  const address='127.0.0.1:'+port(service,7233);
  const connection=await Connection.connect({address});
  const native=await NativeConnection.connect({address});
  try {
    const worker=await Worker.create({connection:native, taskQueue:'recovery-fixture', workflowsPath:workflowPath});
    return await worker.runUntil(()=>work(new Client({connection})));
  }finally{await Promise.all([connection.close(),native.close()]);}
}
function createTarget(source,target){
  // Only static fixture databases, inside the dedicated disposable container.
  compose('exec','-T','postgres','sh','-ec',
    `createdb -U fixture "${target}"; pg_dump -U fixture --schema-only --no-owner --no-privileges "${source}" | psql -U fixture -v ON_ERROR_STOP=1 -d "${target}"`);
}
test('independently fenced scheduled pair restores scaled application data, memory and multiple active Temporal Runs', {timeout: 720_000}, async()=>{
  const temporary=await mkdtemp(join(tmpdir(),'erwin-persistence-recovery-'));
  const key=Buffer.alloc(32,12);
  let statePool,visibilityPool,stateTarget,visibilityTarget,appSource,appTarget;
  const startedAt=Date.now();
  const executions=[];
  const appRows=12000;
  const runCount=8;
  try {
    compose('up','-d','--wait','postgres','source-temporal');
    compose('exec','-T','postgres','sh','-ec','createdb -U fixture fixture_application;');
    appSource=db('fixture_application');
    await appSource.query(`CREATE TABLE parents(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, quantity numeric NOT NULL);
      CREATE TABLE children(id integer PRIMARY KEY,parent bigint REFERENCES parents(id),body jsonb);
      CREATE TABLE run_links(workflow_id text PRIMARY KEY,run_id text NOT NULL,input text NOT NULL);
      INSERT INTO parents(id,quantity) OVERRIDING SYSTEM VALUE VALUES (9223372036854770000,123456789123456789.123456);
      INSERT INTO children SELECT i,9223372036854770000,jsonb_build_object('synthetic',repeat(md5(i::text),64)) FROM generate_series(1,${appRows}) i;
      ALTER SEQUENCE parents_id_seq RESTART WITH 20;`);
    const memoryRoot=join(temporary,'source-memory');
    await mkdir(join(memoryRoot,'empty'),{recursive:true});
    await writeFile(join(memoryRoot,'record'),'synthetic-memory-for-paired-restore');
    await withWorker('source-temporal',async client=>{
      for(let i=0;i<runCount;i++){
        const workflowId='persistence-fixture-'+randomUUID();
        const input='synthetic-known-input-'+i;
        const handle=await client.workflow.start('temporalRecoveryFixture',{workflowId,taskQueue:'recovery-fixture',args:[input]});
        const runId=handle.firstExecutionRunId;
        assert.equal(await waitForQuery(handle),input);
        assert.equal((await handle.describe()).status.name,'RUNNING');
        await appSource.query('INSERT INTO run_links VALUES($1,$2,$3)',[workflowId,runId,input]);
        executions.push({workflowId,runId,input});
      }
      // Drain visibility projection before fencing the only source server.
      let listed=new Set();
      const deadline=Date.now()+45000;
      do{
        listed=new Set();
        for await(const info of client.workflow.list({pageSize:100}))listed.add(info.workflowId);
        if(executions.every(item=>listed.has(item.workflowId)))break;
        await delay(250);
      }while(Date.now()<deadline);
      assert.ok(executions.every(item=>listed.has(item.workflowId)));
      // Exercise the genuine RPC/SDK even if visibility returns zero for all
      // running histories. The archive must read actual events, not merely
      // produce a metadata summary that would falsely pass integrity checks.
      const zeroVisibilityLength={
        options:client.options,
        workflow:{
          async *list(options){for await(const info of client.workflow.list(options))yield {...info,historyLength:0};},
          getHandle:(...args)=>client.workflow.getHandle(...args),
        },
        workflowService:client.workflowService,
      };
      const archive=await exportEncryptedTemporal(zeroVisibilityLength,join(temporary,'history-archive'),'fixture-running-history',key);
      assert.equal(archive.executionCount,runCount);
      assert.ok(archive.eventCount>=runCount);
    });
    // The fixture process owns every application writer and memory writer. Close
    // them before the fence; the only Temporal writer is this named isolated
    // container, which the fence stops and checks throughout capture.
    await appSource.end();appSource=undefined;
    const checkpointId='paired-'+randomUUID().replaceAll('-','');
    const root=join(temporary,checkpointId);
    const fence={async withFence(work){
      compose('stop','source-temporal');
      const assertHeld=async()=>{
        assert.equal(compose('ps','--status','running','-q','source-temporal'),'');
      };
      await assertHeld();
      try{return await work(assertHeld);}finally{await assertHeld();}
    }};
    appSource=db('fixture_application');statePool=db('fixture_temporal_state');visibilityPool=db('fixture_temporal_visibility');
    await assert.rejects(()=>captureQuiescedTemporalPersistence({root:join(temporary,'unfenced'),checkpointId:'temporal-'+randomUUID().replaceAll('-',''),
      statePool,visibilityPool,stateDatabase:'fixture_temporal_state',visibilityDatabase:'fixture_temporal_visibility',key,confirmedQuiesced:false}));
    const result=await runScheduledCheckpoint({latest:undefined,readLatest:()=>latestCoherentCheckpoint(temporary,key),now:new Date(),fence,capture:assertFence=>captureCoherentCheckpoint({
      root,checkpointId,appPool:appSource,statePool,visibilityPool,appDatabase:'fixture_application',stateDatabase:'fixture_temporal_state',
      visibilityDatabase:'fixture_temporal_visibility',memoryRepositories:[{name:'fixture',path:memoryRoot}],key,assertFence})});
    assert.equal(result.status,'captured');
    const captured=result.checkpoint;
    assert.ok(captured.stateTables>0&&captured.visibilityTables>0&&captured.applicationTables===3);
    const latest=await latestCoherentCheckpoint(temporary,key);
    assert.equal(latest.checkpointId,checkpointId);
    assert.equal((await readFile(join(root,'pair.json.gz.enc'))).includes('synthetic-known-input'),false);
    const skipped=await runScheduledCheckpoint({latest,now:new Date(),fence:{withFence:async()=>{assert.fail('fence acquired before due');}},capture:async()=>{assert.fail('captured before due');}});
    assert.equal(skipped.status,'not-due');
    const recoveryStartedAt=Date.now(); // after authenticated pair selection, includes schema prep and startup
    createTarget('fixture_temporal_state','erwin_restore_temporal_state');
    createTarget('fixture_temporal_visibility','erwin_restore_temporal_visibility');
    createTarget('fixture_application','erwin_restore_application');
    stateTarget=db('erwin_restore_temporal_state');visibilityTarget=db('erwin_restore_temporal_visibility');appTarget=db('erwin_restore_application');
    await assert.rejects(()=>restoreCoherentCheckpoint({root,checkpointId,key,outputDirectory:join(temporary,'reject-source-output'),
      appPool:appTarget,statePool:stateTarget,visibilityPool:visibilityTarget,appTarget:'fixture_application',stateTarget:'erwin_restore_temporal_state',visibilityTarget:'erwin_restore_temporal_visibility'}));
    const restored=await restoreCoherentCheckpoint({root,checkpointId,key,outputDirectory:join(temporary,'restore-output'),
      appPool:appTarget,statePool:stateTarget,visibilityPool:visibilityTarget,appTarget:'erwin_restore_application',stateTarget:'erwin_restore_temporal_state',visibilityTarget:'erwin_restore_temporal_visibility'});
    assert.equal(restored.app.rowsRestored,appRows+1+runCount);
    await assert.rejects(()=>restoreCoherentCheckpoint({root,checkpointId,key,outputDirectory:join(temporary,'reject-nonempty-output'),
      appPool:appTarget,statePool:stateTarget,visibilityPool:visibilityTarget,appTarget:'erwin_restore_application',stateTarget:'erwin_restore_temporal_state',visibilityTarget:'erwin_restore_temporal_visibility'}));
    assert.ok(restored.temporal.state.rowsRestored>0&&restored.temporal.visibility.rowsRestored>0);
    assert.equal((await readFile(join(temporary,'restore-output','memory','fixture','record'))).toString(),'synthetic-memory-for-paired-restore');
    assert.deepEqual((await appTarget.query('SELECT id::text,quantity::text FROM parents')).rows,[{id:'9223372036854770000',quantity:'123456789123456789.123456'}]);
    assert.equal((await appTarget.query("INSERT INTO parents(quantity) VALUES (1) RETURNING id::text")).rows[0].id,'20');
    assert.equal((await appTarget.query('SELECT count(*)::int AS n FROM children')).rows[0].n,appRows);
    assert.deepEqual((await appTarget.query('SELECT workflow_id AS "workflowId",run_id AS "runId",input FROM run_links ORDER BY input')).rows,executions);
    for(const [pool,name] of [[stateTarget,'erwin_restore_temporal_state'],[visibilityTarget,'erwin_restore_temporal_visibility']]){
      const version=await pool.query('SELECT db_name,curr_version FROM public.schema_version WHERE version_partition=0');
      assert.equal(version.rows.length,1);assert.equal(version.rows[0].db_name,name);
      assert.match(version.rows[0].curr_version,/^\d+\.\d+$/);
    }
    await Promise.all([stateTarget.end(),visibilityTarget.end(),appTarget.end()]);stateTarget=visibilityTarget=appTarget=undefined;
    try{compose('up','-d','--wait','target-temporal');}
    catch(error){console.error(compose('logs','--tail=100','target-temporal'));throw error;}
    await withWorker('target-temporal',async client=>{
      const listed=new Map();
      for await(const info of client.workflow.list({pageSize:100}))listed.set(info.workflowId,info.runId);
      for(const item of executions)assert.equal(listed.get(item.workflowId),item.runId);
      for(const {workflowId,runId,input} of executions){
        const handle=client.workflow.getHandle(workflowId,runId);
        assert.equal((await handle.describe()).runId,runId);
        assert.equal(await waitForQuery(handle),input);
        assert.ok((await handle.fetchHistory()).events?.length>0);
        await handle.signal('releaseRestoredFixture','resumed-on-fresh-persistence');
        assert.deepEqual(await handle.result(),{input,result:'resumed-on-fresh-persistence'});
        assert.equal((await handle.describe()).status.name,'COMPLETED');
      }
    });
    const recoveryDurationMs=Date.now()-recoveryStartedAt;
    assert.ok(recoveryDurationMs<4*60*60*1000);
    console.log(JSON.stringify({verifiedAt:new Date().toISOString(),captureDurationMs:Date.parse(captured.completedAt)-Date.parse(captured.capturedAt),
      recoveryDurationMs,fixtureElapsedMs:Date.now()-startedAt,fixture:true,productionRtoClaim:false,
      temporalActiveExecutionsResumed:runCount,applicationRowsRestored:restored.app.rowsRestored,applicationPayloadApproxBytes:appRows*2048,
      memoryFiles:restored.memoryFiles,stateTables:captured.stateTables,visibilityTables:captured.visibilityTables,sourceFence:'dedicated synthetic source container stopped and writer closed',
      postgresImage:'postgres:18',temporalImage:'temporalio/auto-setup:1.29.1'}));
  }finally{
    await Promise.allSettled([statePool,visibilityPool,stateTarget,visibilityTarget,appSource,appTarget].filter(Boolean).map(pool=>pool.end()));
    try{compose('down','--volumes','--remove-orphans');}finally{await rm(temporary,{recursive:true,force:true});}
  }
});
