import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const baseUrl = process.env.MAINTENANCE_URL ?? 'http://127.0.0.1:3001';
const apiBaseUrl = process.env.API_URL ?? 'http://127.0.0.1:3000';
const maintenanceToken = process.env.MAINTENANCE_API_TOKEN ?? 'local-maintenance-token';
const maintenanceWriterPassword = process.env.MAINTENANCE_WRITER_PASSWORD ?? 'local-maintenance-writer';

async function request(path, body) {
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(5_000),
    headers: {
      authorization: `Bearer ${maintenanceToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined && {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function until(read, predicate, message = 'expected maintenance state') {
  const deadline = Date.now() + 90_000;
  let lastError;
  do {
    try {
      const current = await read();
      if (predicate(current)) return current;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${message}${lastError ? `: ${lastError.message}` : ''}`);
}

function psql(sql) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin',
    '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8', timeout: 20_000 }).trim();
}

function psqlAsMaintenanceWriter(sql) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql',
    `postgresql://maintenance_writer:${encodeURIComponent(maintenanceWriterPassword)}@localhost:5432/erwin`,
    '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8', timeout: 20_000 }).trim();
}

function maintenanceWorkerShell(command) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'maintenance-worker', 'sh', '-lc', command],
    { encoding: 'utf8', timeout: 20_000 }).trim();
}

async function reports() {
  const response = await request('/maintenance/reports');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

async function waitForJob(kind, workflowId, status, message) {
  const report = await until(async () => reports(), (body) =>
    body[kind]?.some((job) => job.workflowId === workflowId && job.status === status), message);
  return report[kind].find((job) => job.workflowId === workflowId);
}

test('retention policy documents periods objectives destinations and access boundaries before cleanup', async () => {
  const document = await readFile(new URL('../docs/backup-retention.md', import.meta.url), 'utf8');
  for (const required of [
    'Retention periods',
    'Recovery objectives',
    'Backup destinations',
    'Access boundaries',
    'Live workflow history',
    'audit evidence',
    'daily backups',
    'monthly restore rehearsals',
  ]) {
    assert.match(document, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  }
});

test('scheduled maintenance backs up protected data rehearse-restores it and reports failed restores', async (t) => {
  if (process.env.REPLAY_CHECK === '1') return t.skip('replay check does not exercise maintenance');
  await until(async () => request('/maintenance/health'), ({ status }) => status === 200, 'maintenance API health');

  const unauthenticated = await fetch(`${baseUrl}/maintenance/reports`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(unauthenticated.status, 401);

  const schedules = await request('/maintenance/schedules');
  assert.equal(schedules.status, 200, JSON.stringify(schedules.body));
  const byId = Object.fromEntries(schedules.body.schedules.map((schedule) => [schedule.scheduleId, schedule]));
  assert.match(byId['pc-erwin-backup-daily']?.specText ?? '', /daily|@daily|0 2/i);
  assert.match(byId['pc-erwin-restore-monthly']?.specText ?? '', /monthly|0 4 1/i);
  assert.match(byId['pc-erwin-cleanup-daily']?.specText ?? '', /daily|@daily|0 5/i);
  assert.equal(byId['pc-erwin-backup-daily'].workflowType, 'maintenanceBackupWorkflow');
  assert.equal(byId['pc-erwin-restore-monthly'].workflowType, 'maintenanceRestoreRehearsalWorkflow');
  assert.equal(byId['pc-erwin-cleanup-daily'].workflowType, 'maintenanceCleanupWorkflow');

  const backupStart = await request('/maintenance/backups', { trigger: 'manual-test' });
  assert.equal(backupStart.status, 202, JSON.stringify(backupStart.body));
  const backup = await waitForJob('backups', backupStart.body.workflowId, 'succeeded', 'successful backup');
  assert.equal(backup.details.policyVersion, '2026-12-15');
  assert.equal(backup.details.format,'encrypted-jsonl-v2');
  assert.ok(backup.details.postgres.tablesChecked > 0);
  assert.ok(backup.details.temporal.executionCount >= 0);
  assert.ok(backup.details.memory.files > 0);
  assert.equal(backup.details.storage.local,'succeeded');
  assert.equal(backup.details.storage.offsite,'not-configured');
  assert.ok(backup.details.encryptedBytes > 0);
  assert.equal(maintenanceWorkerShell(`head -c 8 /backups/${backup.backupId}/postgres/lead_events.jsonl.gz.enc`),'ERWINB02');
  const marker = JSON.parse(maintenanceWorkerShell(`cat /backups/${backup.backupId}/manifest.json`));
  assert.equal(marker.format,'encrypted-jsonl-v2');
  assert.equal(marker.postgres,undefined);
  assert.equal(marker.memory,undefined);
  assert.equal(maintenanceWorkerShell(`test ! -f /backups/${backup.backupId}/temporal/executions.json && echo encrypted`),'encrypted');

  const rehearsalStart = await request('/maintenance/restore-rehearsals', { trigger: 'manual-test' });
  assert.equal(rehearsalStart.status, 202, JSON.stringify(rehearsalStart.body));
  const rehearsal = await waitForJob('restoreRehearsals', rehearsalStart.body.workflowId, 'verified', 'verified restore rehearsal');
  assert.equal(rehearsal.backupId, backup.backupId);
  assert.equal(rehearsal.details.isolated, true);
  assert.ok(rehearsal.details.representativeRecords.postgres.tablesChecked > 0);
  assert.ok(rehearsal.details.representativeRecords.temporal.executionsChecked >= 0);
  assert.ok(rehearsal.details.representativeRecords.memory.filesChecked > 0);

  const dashboardReports = await fetch(apiBaseUrl + '/api/dashboard/maintenance', {signal:AbortSignal.timeout(5000)});
  assert.equal(dashboardReports.status,200);
  const dashboard = await dashboardReports.json();
  assert.ok(dashboard.backups.some(row=>row.backup_id===backup.backupId && row.local_status==='succeeded'));
  assert.ok(dashboard.rehearsals.some(row=>row.backup_id===backup.backupId && row.status==='verified'));
  assert.equal(dashboard.backups[0].details,undefined);
  const legacyId='backup-'+randomUUID().replaceAll('-','')+'-attempt-1';
  const hash=value=>createHash('sha256').update(value).digest('hex');
  const row=JSON.stringify({synthetic:'legacy'});
  const bytes='legacy memory fixture';
  const digest=hash(JSON.stringify([hash(row)]));
  const legacyManifest={policyVersion:'2026-12-15',backupId:legacyId,completedAt:new Date().toISOString(),
    postgres:{tables:{fixture:{rowCount:1,sha256:digest,file:'postgres/fixture.jsonl'}}},
    temporal:{sha256:hash('[]'),executions:[]},
    memory:{repositories:[{name:'fixture',files:[{path:'file',sha256:hash(bytes)}]}]}};
  const encoded=value=>Buffer.from(value).toString('base64');
  try{
    maintenanceWorkerShell(`mkdir -p /backups/${legacyId}/postgres /backups/${legacyId}/temporal /backups/${legacyId}/memory/fixture
      echo '${encoded(JSON.stringify(legacyManifest))}' | base64 -d > /backups/${legacyId}/manifest.json
      echo '${encoded(row+'\n')}' | base64 -d > /backups/${legacyId}/postgres/fixture.jsonl
      echo '${encoded('{"executions":[]}')}' | base64 -d > /backups/${legacyId}/temporal/executions.json
      echo '${encoded(bytes)}' | base64 -d > /backups/${legacyId}/memory/fixture/file`);
    const legacyStart=await request('/maintenance/restore-rehearsals',{trigger:'legacy-fixture',backupId:legacyId});
    assert.equal(legacyStart.status,202);
    const legacy=await waitForJob('restoreRehearsals',legacyStart.body.workflowId,'verified','legacy JSON restore');
    assert.equal(legacy.details.representativeRecords.memory.filesChecked,1);
  } finally { maintenanceWorkerShell(`rm -rf /backups/${legacyId}`); }

  const missing = await request('/maintenance/restore-rehearsals', { trigger: 'manual-test', backupId: 'missing-backup' });
  assert.equal(missing.status, 202, JSON.stringify(missing.body));
  const failed = await waitForJob('restoreRehearsals', missing.body.workflowId, 'failed', 'failed restore report');
  assert.match(failed.error, /missing-backup|not found/i);
  const reportAfterFailure = await reports();
  assert.ok(reportAfterFailure.failedRestores.some((job) => job.workflowId === missing.body.workflowId));
  const file=`/backups/${backup.backupId}/temporal/history.jsonl.gz.enc`;
  try {
    maintenanceWorkerShell(`cp ${file} ${file}.fixture-original; node -e 'const fs=require("node:fs");const fd=fs.openSync(process.argv[1],"r+");const byte=Buffer.alloc(1);fs.readSync(fd,byte,0,1,25);byte[0]^=255;fs.writeSync(fd,byte,0,1,25);fs.closeSync(fd)' ${file}`);
    const corrupted=await request('/maintenance/restore-rehearsals',{trigger:'corruption-fixture',backupId:backup.backupId});
    assert.equal(corrupted.status,202);
    const failure=await waitForJob('restoreRehearsals',corrupted.body.workflowId,'failed','authenticated ciphertext corruption rejection');
    assert.match(failure.error,/restore verification failed/i);
  } finally { maintenanceWorkerShell(`mv ${file}.fixture-original ${file}`); }

});

test('cleanup expires closed workflow history while retaining live history and audit evidence', async (t) => {
  if (process.env.REPLAY_CHECK === '1') return t.skip('replay check does not exercise maintenance');
  await until(async () => request('/maintenance/health'), ({ status }) => status === 200, 'maintenance API health');

  const closedExecution = randomUUID();
  const recentClosedExecution = randomUUID();
  const liveExecution = randomUUID();
  const marker = `RETENTION-${Math.floor(100000 + Math.random() * 900000)}`;
  psql(`INSERT INTO lead_events
    (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES
    ('${marker}', 1, 'lead/${marker}/1', '${closedExecution}', 1, 'intake', 'started', clock_timestamp() - interval '400 days', NULL, true, 'expired closed start'),
    ('${marker}', 1, 'lead/${marker}/1', '${closedExecution}', 1, 'intake', 'succeeded', clock_timestamp() - interval '400 days' + interval '1 second', 1000, true, 'expired closed outcome'),
    ('${marker}', 1, 'lead/${marker}/1', '${closedExecution}', 11, 'close', 'started', clock_timestamp() - interval '399 days', NULL, true, 'expired close start'),
    ('${marker}', 1, 'lead/${marker}/1', '${closedExecution}', 11, 'close', 'succeeded', clock_timestamp() - interval '399 days' + interval '1 second', 1000, true, 'expired close outcome'),
    ('${marker}', 3, 'lead/${marker}/3', '${recentClosedExecution}', 11, 'close', 'started', clock_timestamp() - interval '100 days', NULL, true, 'recent close start'),
    ('${marker}', 3, 'lead/${marker}/3', '${recentClosedExecution}', 11, 'close', 'succeeded', clock_timestamp() - interval '100 days' + interval '1 second', 1000, true, 'recent close outcome'),
    ('${marker}', 2, 'lead/${marker}/2', '${liveExecution}', 1, 'intake', 'started', clock_timestamp() - interval '400 days', NULL, true, 'live workflow history')`);

  psqlAsMaintenanceWriter(`DELETE FROM lead_events WHERE execution_id = '${liveExecution}'`);
  assert.equal(psql(`SELECT count(*) FROM lead_events WHERE execution_id = '${liveExecution}'`), '1');
  assert.throws(() => psqlAsMaintenanceWriter(`INSERT INTO maintenance_audit_archive
    (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES ('${marker}', 1, 'fabricated', '${liveExecution}', 1, 'intake', 'succeeded', clock_timestamp(), 1, true, 'fabricated')`));
  assert.equal(psqlAsMaintenanceWriter(`SELECT archive_expired_lead_events(ARRAY['${liveExecution}']::uuid[])`), '0');

  const backupSuffix = randomUUID().replaceAll('-', '');
  const incompleteBackup = `backup-${backupSuffix}-attempt-1`;
  const corruptBackup = `backup-${backupSuffix}-attempt-2`;
  const activePartialBackup = `backup-${randomUUID().replaceAll('-', '')}-attempt-1`;
  const unrelatedDirectory = `unrelated-${marker}`;
  maintenanceWorkerShell(`mkdir -p /backups/${incompleteBackup} /backups/${corruptBackup} /backups/${activePartialBackup} /backups/${unrelatedDirectory};
    echo truncated > /backups/${corruptBackup}/manifest.json;
    echo keep > /backups/${unrelatedDirectory}/keep.txt;
    touch -d '2 days ago' /backups/${incompleteBackup} /backups/${corruptBackup} /backups/${unrelatedDirectory}`);

  const started = await request('/maintenance/cleanup', { trigger: 'manual-test', eventHistoryOlderThanDays: 30 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const cleanup = await waitForJob('cleanupRuns', started.body.workflowId, 'succeeded', 'retention cleanup');
  assert.ok(cleanup.details.eventHistory.archivedRows >= 4);
  assert.ok(cleanup.details.eventHistory.deletedRows >= 4);
  assert.equal(cleanup.details.eventHistory.liveExecutionsRetained >= 1, true);

  const closedCount = psql(`SELECT count(*) FROM lead_events WHERE execution_id = '${closedExecution}'`);
  const recentClosedCount = psql(`SELECT count(*) FROM lead_events WHERE execution_id = '${recentClosedExecution}'`);
  const liveCount = psql(`SELECT count(*) FROM lead_events WHERE execution_id = '${liveExecution}'`);
  const archivedCount = psql(`SELECT count(*) FROM maintenance_audit_archive WHERE execution_id = '${closedExecution}'`);
  assert.equal(closedCount, '0');
  assert.equal(recentClosedCount, '2');
  assert.equal(liveCount, '1');
  assert.ok(Number(archivedCount) >= 4);
  assert.equal(maintenanceWorkerShell(`test -d /backups/${incompleteBackup} && echo present || echo absent`), 'absent');
  assert.equal(maintenanceWorkerShell(`test -d /backups/${corruptBackup} && echo present || echo absent`), 'present');
  assert.equal(maintenanceWorkerShell(`test -d /backups/${activePartialBackup} && echo present || echo absent`), 'present');
  assert.equal(maintenanceWorkerShell(`test -f /backups/${unrelatedDirectory}/keep.txt && echo present || echo absent`), 'present');

  const timelineResponse = await fetch(`${apiBaseUrl}/simulated-runs/${marker}/1/events`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(timelineResponse.status, 200);
  const timeline = await timelineResponse.json();
  assert.equal(timeline.length, 4);
  assert.ok(timeline.some((event) => event.stepNumber === 1 && event.executionId === closedExecution));
});

test('backup failure alerts use durable reservations and never duplicate across replica scans',async(t)=>{
  if(process.env.REPLAY_CHECK==='1')return t.skip('replay check does not exercise maintenance');
  const id='backup-'+randomUUID().replaceAll('-','')+'-attempt-1';
  psql(`INSERT INTO maintenance_backup_runs(backup_id,workflow_id,trigger,status,completed_at)
    VALUES('${id}','fixture/${id}','synthetic-alert','failed',clock_timestamp())`);
  try{
    const code=`
      const {createBoundedPool}=require('./dist/db-pool.js');
      const {maintenanceDatabaseConfig}=require('./dist/maintenance.js');
      const {scanBackupHealth,backupAlertKind}=require('./dist/maintenance-alerts.js');
      const {pgBackgroundNotifications,deliverBackgroundNotification}=require('./dist/background-notifications.js');
      const p1=createBoundedPool('maintenance-writer',maintenanceDatabaseConfig(process.env,'MAINTENANCE_WRITER','maintenance_writer'),()=>{});
      const p2=createBoundedPool('maintenance-writer',maintenanceDatabaseConfig(process.env,'MAINTENANCE_WRITER','maintenance_writer'),()=>{});
      const seen=[];
      const send=async claim=>{seen.push(claim.notificationId);};
      (async()=>{await Promise.all([scanBackupHealth(p1),scanBackupHealth(p2)]);
        await scanBackupHealth(p1);
        const reserved=await p1.query("SELECT notification_id FROM background_notifications WHERE event_key=$1",['backup-failed:${id}']);
        const notificationId=reserved.rows[0].notification_id;
        await Promise.all([p1,p2].map(pool=>deliverBackgroundNotification({store:pgBackgroundNotifications(pool),kind:backupAlertKind,notificationId,send})));
        const rows=await p1.query("SELECT notification_id,state,attempts FROM background_notifications WHERE event_key=$1",['backup-failed:${id}']);
        console.log(JSON.stringify({rows:rows.rows,seen:seen.filter(item=>item===rows.rows[0]?.notification_id)}));
      })().finally(()=>Promise.all([p1.end(),p2.end()])).catch(()=>process.exitCode=1);`;
    const result=JSON.parse(maintenanceWorkerShell(`node -e '${code.replaceAll("'", "'\\''")}'`));
    assert.equal(result.rows.length,1);
    assert.equal(result.rows[0].state,'delivered');
    assert.equal(result.rows[0].attempts,1);
    assert.equal(result.seen.length,1);
  }finally{
    psql(`DELETE FROM background_notifications WHERE event_key='backup-failed:${id}'; DELETE FROM maintenance_backup_runs WHERE backup_id='${id}'`);
  }
});

test('private backup delivery denies legacy maintenance token; actual receipt-bound leases verified with isolated mock consumer',async t=>{
  if(process.env.REPLAY_CHECK==='1')return t.skip('replay check does not exercise maintenance');
  const id='backup-pull-fixture-'+randomUUID();
  psql(`INSERT INTO background_notifications(event_key,kind,scope_key,payload,available_at)
    VALUES('${id}','backup-health','installation','{"type":"checkpoint-failed","secret":"synthetic-redacted"}','1899-01-01'),
          ('${id}-second','backup-health','installation','{"type":"checkpoint-failed"}','1900-01-01')`);
  const secondId=psql(`SELECT notification_id FROM background_notifications WHERE event_key='${id}-second'`);
  const notificationId=psql(`SELECT notification_id FROM background_notifications WHERE event_key='${id}'`);
  try{
    const unauthorized=await fetch(baseUrl+'/maintenance/backup-alerts/claim',{method:'POST',signal:AbortSignal.timeout(5000)});
    assert.equal(unauthorized.status,401);
    assert.equal((await request('/maintenance/backup-alerts/claim',{})).status,403);
    const code=`
      const {createBoundedPool}=require('./dist/db-pool.js');
      const {maintenanceDatabaseConfig}=require('./dist/maintenance.js');
      const {pgBackupDeliveryStore,digestRef}=require('./dist/backup-alert-delivery-binding.js');
      const p1=createBoundedPool('maintenance-writer',maintenanceDatabaseConfig(process.env,'MAINTENANCE_WRITER','maintenance_writer'),()=>{});
      const p2=createBoundedPool('maintenance-writer',maintenanceDatabaseConfig(process.env,'MAINTENANCE_WRITER','maintenance_writer'),()=>{});
      const binding={tokenId:'fixture-consumer',destinationRef:digestRef('fixture-destination'),senderRef:digestRef('fixture-sender')};
      (async()=>{
        const a=pgBackupDeliveryStore(p1),b=pgBackupDeliveryStore(p2),now=new Date();
        const claim=await a.claim(binding,now);
        if(!claim||claim.notificationId!=='${notificationId}')throw Error('expected isolated fixture claim');
        const base={notificationId:claim.notificationId,claimToken:claim.claimToken,destinationRef:binding.destinationRef,senderRef:binding.senderRef};
        const uncertain=await a.settle(binding,{...base,outcome:'delivery-uncertain'},now);
        const rejected=await b.settle(binding,{...base,outcome:'rejected'},now);
        const wrong=await b.settle({...binding,tokenId:'wrong'},{...base,outcome:'delivered',receiptRef:digestRef('fixture-receipt')},now);
        const receipt={...base,outcome:'delivered',receiptRef:digestRef('fixture-receipt')};
        const delivered=await b.settle(binding,receipt,now),replayed=await a.settle(binding,receipt,now);
        const mismatch=await a.settle(binding,{...receipt,receiptRef:digestRef('other-receipt')},now);
        const second=await b.claim(binding,now);
        if(second?.notificationId!=='${secondId}')throw Error('expected second isolated fixture claim');
        const secondReceipt={...receipt,notificationId:second.notificationId,claimToken:second.claimToken};
        const reuse=await b.settle(binding,secondReceipt,now);
        const secondUncertain=await b.settle(binding,{...secondReceipt,outcome:'delivery-uncertain',receiptRef:undefined},now);
        console.log(JSON.stringify({uncertain,rejected,wrong,delivered,replayed,mismatch,reuse,secondUncertain}));
      })().finally(()=>Promise.all([p1.end(),p2.end()])).catch(()=>process.exitCode=1);`;
    const result=JSON.parse(maintenanceWorkerShell(`node -e '${code.replaceAll("'", "'\\''")}'`));
    assert.deepEqual(result,{uncertain:true,rejected:false,wrong:false,delivered:true,replayed:true,mismatch:false,reuse:false,secondUncertain:true});
    assert.equal(psql(`SELECT state||':'||attempts FROM background_notifications WHERE notification_id='${notificationId}'`),'delivered:1');
    assert.equal(psql(`SELECT count(*) FROM backup_alert_delivery_attempts WHERE notification_id='${notificationId}' AND outcome='delivered'`),'1');
    assert.equal(psql(`SELECT state||':'||attempts FROM background_notifications WHERE notification_id='${secondId}'`),'uncertain:1');
  }finally{psql(`DELETE FROM background_notifications WHERE notification_id IN ('${notificationId}','${secondId}')`);}
});
