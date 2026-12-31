import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { captureQuiescedTemporalPersistence, restoreQuiescedTemporalPersistence } from '../dist/temporal-persistence-checkpoint.js';
import { exportEncryptedPostgres, restorePostgresIntoEmptyTarget, encryptedBackupFormat } from '../dist/maintenance-streaming.js';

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
test('isolated terminal checkpoint restores real PostgreSQL and active Temporal persistence and resumes the same execution', {timeout: 720_000}, async()=>{
  const temporary=await mkdtemp(join(tmpdir(),'erwin-persistence-recovery-'));
  const key=Buffer.alloc(32,12);
  let statePool,visibilityPool,stateTarget,visibilityTarget,appSource,appTarget;
  const startedAt=Date.now();
  try {
    compose('up','-d','--wait','postgres','source-temporal');
    const workflowId='persistence-fixture-'+randomUUID();
    let runId;
    await withWorker('source-temporal',async client=>{
      const handle=await client.workflow.start('temporalRecoveryFixture',{workflowId,taskQueue:'recovery-fixture',args:['synthetic-known-input']});
      runId=handle.firstExecutionRunId;
      assert.equal(await waitForQuery(handle),'synthetic-known-input');
      assert.equal((await handle.describe()).status.name,'RUNNING');
    });
    compose('stop','source-temporal');
    statePool=db('fixture_temporal_state');visibilityPool=db('fixture_temporal_visibility');
    const checkpointId='temporal-'+randomUUID().replaceAll('-','');
    const root=join(temporary,checkpointId);
    await assert.rejects(()=>captureQuiescedTemporalPersistence({root,checkpointId,statePool,visibilityPool,
      stateDatabase:'fixture_temporal_state',visibilityDatabase:'fixture_temporal_visibility',key,confirmedQuiesced:false}));
    const captured=await captureQuiescedTemporalPersistence({root,checkpointId,statePool,visibilityPool,
      stateDatabase:'fixture_temporal_state',visibilityDatabase:'fixture_temporal_visibility',key,confirmedQuiesced:true});
    assert.ok(captured.stateTables>0&&captured.visibilityTables>0);
    assert.equal((await readFile(join(root,'checkpoint.json.gz.enc'))).includes('synthetic-known-input'),false);
    createTarget('fixture_temporal_state','erwin_restore_temporal_state');
    createTarget('fixture_temporal_visibility','erwin_restore_temporal_visibility');
    stateTarget=db('erwin_restore_temporal_state');visibilityTarget=db('erwin_restore_temporal_visibility');
    const restored=await restoreQuiescedTemporalPersistence({root,checkpointId,statePool:stateTarget,visibilityPool:visibilityTarget,
      stateTarget:'erwin_restore_temporal_state',visibilityTarget:'erwin_restore_temporal_visibility',key});
    assert.ok(restored.state.rowsRestored>0&&restored.visibility.rowsRestored>0);
    for(const [pool,name] of [[stateTarget,'erwin_restore_temporal_state'],[visibilityTarget,'erwin_restore_temporal_visibility']]){
      const version=await pool.query('SELECT db_name,curr_version FROM public.schema_version WHERE version_partition=0');
      assert.equal(version.rows.length,1);
      assert.equal(version.rows[0].db_name,name);
      assert.match(version.rows[0].curr_version,/^\d+\.\d+$/);
    }
    await Promise.all([stateTarget.end(),visibilityTarget.end()]);stateTarget=visibilityTarget=undefined;
    try { compose('up','-d','--wait','target-temporal'); }
    catch (error) { console.error(compose('logs','--tail=100','target-temporal')); throw error; }
    await withWorker('target-temporal',async client=>{
      const handle=client.workflow.getHandle(workflowId,runId);
      assert.equal((await handle.describe()).runId,runId);
      assert.equal(await waitForQuery(handle),'synthetic-known-input');
      const originalHistory=await handle.fetchHistory();
      assert.ok(originalHistory.events?.length>0);
      await handle.signal('releaseRestoredFixture','resumed-on-fresh-persistence');
      assert.deepEqual(await handle.result(),{input:'synthetic-known-input',result:'resumed-on-fresh-persistence'});
      assert.equal((await handle.describe()).status.name,'COMPLETED');
    });

    // A separate isolated logical application backup demonstrates exact bigint,
    // numeric, identity sequence, FK validation and nonempty-target rejection.
    compose('exec','-T','postgres','sh','-ec','createdb -U fixture fixture_application;');
    appSource=db('fixture_application');
    await appSource.query(`CREATE TABLE parents(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, quantity numeric NOT NULL);
      CREATE TABLE children(id integer PRIMARY KEY,parent bigint REFERENCES parents(id),body jsonb);
      INSERT INTO parents(id,quantity) OVERRIDING SYSTEM VALUE VALUES (9223372036854770000,123456789123456789.123456);
      INSERT INTO children VALUES(1,9223372036854770000,'{"notice":"synthetic"}'); ALTER SEQUENCE parents_id_seq RESTART WITH 20;`);
    createTarget('fixture_application','erwin_restore_application');
    appTarget=db('erwin_restore_application');
    const appId='backup-'+randomUUID().replaceAll('-','')+'-attempt-1';
    const appRoot=join(temporary,appId);
    const postgres=await exportEncryptedPostgres(appSource,appRoot,appId,key);
    const manifest={format:encryptedBackupFormat,backupId:appId,postgres};
    await assert.rejects(()=>restorePostgresIntoEmptyTarget(appTarget,'fixture_application',appRoot,manifest,key));
    const appResult=await restorePostgresIntoEmptyTarget(appTarget,'erwin_restore_application',appRoot,manifest,key);
    assert.equal(appResult.rowsRestored,2);
    assert.deepEqual((await appTarget.query('SELECT id::text,quantity::text FROM parents')).rows,[{id:'9223372036854770000',quantity:'123456789123456789.123456'}]);
    assert.equal((await appTarget.query("INSERT INTO parents(quantity) VALUES (1) RETURNING id::text")).rows[0].id,'20');
    await assert.rejects(()=>restorePostgresIntoEmptyTarget(appTarget,'erwin_restore_application',appRoot,manifest,key));
    console.log(JSON.stringify({verifiedAt:new Date().toISOString(),durationMs:Date.now()-startedAt,fixture:true,
      temporalActiveExecutionResumed:true,applicationRowsRestored:appResult.rowsRestored,stateTables:captured.stateTables,visibilityTables:captured.visibilityTables}));
  }finally{
    await Promise.allSettled([statePool,visibilityPool,stateTarget,visibilityTarget,appSource,appTarget].filter(Boolean).map(pool=>pool.end()));
    try{compose('down','--volumes','--remove-orphans');}finally{await rm(temporary,{recursive:true,force:true});}
  }
});
