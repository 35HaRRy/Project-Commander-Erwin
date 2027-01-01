import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { exportEncryptedTemporal } from '../dist/maintenance-streaming.js';
import { captureQuiescedTemporalPersistence } from '../dist/temporal-persistence-checkpoint.js';
import { latestCoherentCheckpoint, restoreCoherentCheckpoint } from '../dist/coherent-checkpoint.js';

import { CheckpointCoordinatorBusy, FileDowntimeJournal, runPlannedDowntimeCheckpoint, recoverPlannedDowntimeCheckpoint, runPlannedCoherentBackup } from '../dist/planned-downtime-checkpoint.js';
import { PostgresCheckpointAdmission } from '../dist/postgres-checkpoint-admission.js';

const project='erwin-persistence-fixture-'+randomUUID().slice(0,8);
const file=resolve('test/fixtures/compose.temporal-recovery.yaml');
const workflowPath=resolve('test/fixtures/temporal-recovery-workflow.js');
let fixtureMemoryRoot;
function compose(...args) {
  return execFileSync('docker',['compose','-p',project,'-f',file,...args],{encoding:'utf8',timeout:300_000,env:{...process.env,ERWIN_RECOVERY_MEMORY_ROOT:fixtureMemoryRoot}}).trim();
}
function port(service,number){return compose('port',service,String(number)).split(':').at(-1);}
function db(name){return new pg.Pool({connectionString:`postgresql://fixture:isolated-fixture-only@127.0.0.1:${port('postgres',5432)}/${name}`,max:1,idleTimeoutMillis:0});}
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
  let statePool,visibilityPool,stateTarget,visibilityTarget,appSource,appTarget,appReader,management;
  const startedAt=Date.now();
  const executions=[];
  const appRows=12000;
  const runCount=8;
  try {
    const memoryRoot=join(temporary,'source-memory');
    fixtureMemoryRoot=memoryRoot;
    await mkdir(join(memoryRoot,'empty'),{recursive:true});
    compose('up','-d','--wait','postgres','source-temporal','memory-writer');
    compose('exec','-T','postgres','sh','-ec','createdb -U fixture fixture_application;');
    appSource=db('fixture_application');
    await appSource.query(`CREATE TABLE parents(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, quantity numeric NOT NULL);
      CREATE TABLE children(id integer PRIMARY KEY,parent bigint REFERENCES parents(id),body jsonb);
      CREATE TABLE run_links(workflow_id text PRIMARY KEY,run_id text NOT NULL,input text NOT NULL);
      INSERT INTO parents(id,quantity) OVERRIDING SYSTEM VALUE VALUES (9223372036854770000,123456789123456789.123456);
      INSERT INTO children SELECT i,9223372036854770000,jsonb_build_object('synthetic',repeat(md5(i::text),64)) FROM generate_series(1,${appRows}) i;
      ALTER SEQUENCE parents_id_seq RESTART WITH 20;`);
    // The disposable memory writer really writes from a separate service.
    for(let i=0;i<40;i++){
      try{if((await readFile(join(memoryRoot,'record'))).toString()==='synthetic-memory-for-paired-restore')break;}catch{}
      await delay(100);
    }
    assert.equal((await readFile(join(memoryRoot,'record'))).toString(),'synthetic-memory-for-paired-restore');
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
    // External isolated management fixture owns every intake/app/memory/Temporal
    // writer and can stop/start ONLY its named disposable project. PostgreSQL
    // also closes actual client admission to all three source databases.
    const plan={installationId:project,writers:[
      {id:'fixture-intake',kind:'intake'},{id:'fixture-app',kind:'application'},
      {id:'memory-writer',kind:'memory'},{id:'source-temporal',kind:'temporal'}],
      sourceDatabases:['fixture_application','fixture_temporal_state','fixture_temporal_visibility']};
    const running=service=>Boolean(compose('ps','--status','running','-q',service));
    let intakeOpen=true,fenceHeld=false;
    const lifecycle={
      async snapshot(){return {installationId:project,intakeOpen,writers:plan.writers.map(item=>({...item,
        running:item.kind==='intake'?intakeOpen:item.kind==='application'?Boolean(appSource):running(item.id)}))};},
      async closeIntakeAndDrain(){intakeOpen=false;if(appSource){await appSource.end();appSource=undefined;}},
      async stopAndFenceWriters(){
        assert.equal(intakeOpen,false);assert.equal(appSource,undefined);
        compose('stop','source-temporal','memory-writer');fenceHeld=true;
      },
      async assertFenced(){
        assert.equal(fenceHeld,true);assert.equal(intakeOpen,false);assert.equal(appSource,undefined);
        for(const service of ['source-temporal','memory-writer']){
          assert.equal(running(service),false);
          const id=compose('ps','-a','-q',service);
          assert.ok(id);
          const policy=execFileSync('docker',['inspect','--format','{{.HostConfig.RestartPolicy.Name}}',id],{encoding:'utf8'}).trim();
          assert.ok(policy==='no'||policy==='');
        }
      },
      async holdIntakeClosed(){intakeOpen=false;},
      async restoreWriters(prior){
        // Only restore previously running fixture writers; no production
        // deployment adapter or generic shell command is installed.
        const services=prior.writers.filter(w=>w.running&&['memory','temporal'].includes(w.kind)).map(w=>w.id);
        assert.ok(services.every(name=>['source-temporal','memory-writer'].includes(name)));
        if(services.length)compose('up','-d','--wait',...services);
        if(prior.writers.find(w=>w.kind==='application')?.running&&!appSource)appSource=db('fixture_application');
        fenceHeld=false;
      },
      async verifyRestored(prior){
        for(const item of prior.writers.filter(w=>['memory','temporal'].includes(w.kind)))assert.equal(running(item.id),item.running);
        assert.equal(Boolean(appSource),prior.writers.find(w=>w.kind==='application')?.running);
        if(appSource)assert.equal((await appSource.query('SELECT 1 AS ok')).rows[0].ok,1);
      },
      async restoreIntake(prior){intakeOpen=prior.intakeOpen;},
    };
    const journal=new FileDowntimeJournal(join(temporary,'downtime-intent.json'));
    management=db('postgres');
    function freshAdmission(){
      appReader=db('fixture_application');statePool=db('fixture_temporal_state');visibilityPool=db('fixture_temporal_visibility');
      return new PostgresCheckpointAdmission({installationId:project,managementPool:management,sources:[
        {name:'fixture_application',pool:appReader},{name:'fixture_temporal_state',pool:statePool},
        {name:'fixture_temporal_visibility',pool:visibilityPool}]});
    }
    async function proveReconnectsDenied(){
      for(const name of plan.sourceDatabases){
        const independent=db(name);
        try{await assert.rejects(()=>independent.query('SELECT 1'),/not currently accepting connections/i);}
        finally{await independent.end();}
      }
    }
    let admission=freshAdmission();
    const common=()=>({plan,lifecycle,journal,admission,window:{installationId:project,windowId:'isolated-fixture-window',startsAt:new Date(Date.now()-60000).toISOString(),endsAt:new Date(Date.now()+900000).toISOString()},readLatest:()=>latestCoherentCheckpoint(temporary,key)});
    const rivalManagement=db('postgres');
    try{
      const rival=new PostgresCheckpointAdmission({installationId:project+'-rival',managementPool:rivalManagement,sources:[
        {name:'fixture_application',pool:appReader},{name:'fixture_temporal_state',pool:statePool},{name:'fixture_temporal_visibility',pool:visibilityPool}]});
      await admission.withExclusive(async()=>assert.rejects(()=>rival.withExclusive(async()=>assert.fail('second management lock')),CheckpointCoordinatorBusy));
    }finally{await rivalManagement.end();}
    await assert.rejects(()=>captureQuiescedTemporalPersistence({root:join(temporary,'unfenced'),checkpointId:'temporal-'+randomUUID().replaceAll('-',''),
      statePool,visibilityPool,stateDatabase:'fixture_temporal_state',visibilityDatabase:'fixture_temporal_visibility',key,confirmedQuiesced:false}));
    // An unregistered pre-existing writer session cannot slip through merely
    // because the known service inventory appears stopped. No capture runs;
    // admissions and original services recover.
    const unexpectedWriter=db('fixture_application');
    try{
      await unexpectedWriter.query('SELECT 1');
      await assert.rejects(()=>runPlannedDowntimeCheckpoint({...common(),capture:async()=>assert.fail('capture with unregistered writer')}),/capture failed/i);
      assert.equal(await journal.read(),undefined);assert.equal(intakeOpen,true);
      assert.ok(running('source-temporal')&&running('memory-writer'));
      assert.equal((await unexpectedWriter.query('SELECT 1 AS ok')).rows[0].ok,1);
    }finally{await unexpectedWriter.end();}
    // A failed capture must restore the actual admission policy and service
    // states. It must never publish a successful pair.
    await assert.rejects(()=>runPlannedDowntimeCheckpoint({...common(),capture:async assertHeld=>{
      await assertHeld();await proveReconnectsDenied();throw Error('fixture capture interrupted');
    }}),/capture failed/i);
    assert.equal(await journal.read(),undefined);assert.equal(intakeOpen,true);assert.ok(running('source-temporal')&&running('memory-writer'));
    assert.equal(await latestCoherentCheckpoint(temporary,key),undefined);
    // Simulate abrupt supervisor death after fencing: persisted intent and DB
    // barriers survive loss of the management lock and reader sessions.
    await admission.withExclusive(async()=>{
      const prior=await lifecycle.snapshot(),databases=await admission.prepare();
      await journal.create({version:1,operationId:randomUUID().replaceAll('-',''),installationId:project,windowId:'isolated-fixture-window',snapshot:prior,databases});
      await lifecycle.closeIntakeAndDrain(prior);await lifecycle.stopAndFenceWriters(prior);
      await admission.closeAdmissions(databases);await proveReconnectsDenied();
      await assert.rejects(()=>admission.restoreAdmissions(databases.map(row=>({...row,clusterIdentifier:'1'}))),/identity changed/i);
      await proveReconnectsDenied();
    });
    await Promise.all([appReader.end(),statePool.end(),visibilityPool.end()]);
    appReader=statePool=visibilityPool=undefined;
    assert.ok(await journal.read());assert.equal(intakeOpen,false);
    // A fresh supervisor does not need to connect to the closed sources to
    // recover their original admission settings. It must recover, not start
    // another capture.
    admission=freshAdmission();
    assert.equal((await runPlannedDowntimeCheckpoint({...common(),capture:async()=>assert.fail('capture before recovery')})).status,'recovery-required');
    await proveReconnectsDenied();
    assert.equal((await recoverPlannedDowntimeCheckpoint({plan,lifecycle,journal,admission})).status,'recovered');
    assert.equal(await journal.read(),undefined);assert.equal(intakeOpen,true);
    assert.ok(running('source-temporal')&&running('memory-writer'));
    const windowStartedAt=Date.now();
    const result=await runPlannedCoherentBackup({...common(),backupRoot:temporary,key,appPool:appReader,statePool,visibilityPool,
      appDatabase:'fixture_application',stateDatabase:'fixture_temporal_state',visibilityDatabase:'fixture_temporal_visibility',
      memoryRepositories:[{name:'fixture',path:memoryRoot}]});
    const downtimeWindowMs=Date.now()-windowStartedAt;
    assert.equal(result.status,'captured');
    const captured=result.checkpoint;
    const checkpointId=captured.checkpointId,root=join(temporary,checkpointId);
    assert.equal(intakeOpen,true);assert.ok(running('source-temporal')&&running('memory-writer'));
    assert.equal(await journal.read(),undefined);
    assert.ok(captured.stateTables>0&&captured.visibilityTables>0&&captured.applicationTables===3);
    const latest=await latestCoherentCheckpoint(temporary,key);
    assert.equal(latest.checkpointId,checkpointId);
    assert.equal((await readFile(join(root,'pair.json.gz.enc'))).includes('synthetic-known-input'),false);
    const skipped=await runPlannedDowntimeCheckpoint({...common(),capture:async()=>assert.fail('captured before due')});
    assert.equal(skipped.status,'not-due');
    assert.equal(intakeOpen,true);assert.ok(running('source-temporal')&&running('memory-writer'));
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
      memoryFiles:restored.memoryFiles,stateTables:captured.stateTables,visibilityTables:captured.visibilityTables,downtimeWindowMs,sourceFence:'actual source services stopped, all three DB admissions closed; reconnect denial, unexpected-writer rejection, exclusive supervisor and interrupted recovery proven',
      postgresImage:'postgres:18',temporalImage:'temporalio/auto-setup:1.29.1'}));
  }finally{
    await Promise.allSettled([statePool,visibilityPool,stateTarget,visibilityTarget,appSource,appTarget,appReader,management].filter(Boolean).map(pool=>pool.end()));
    try{compose('down','--volumes','--remove-orphans');}finally{await rm(temporary,{recursive:true,force:true});}
  }
});
