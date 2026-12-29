import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
  assert.ok(backup.details.postgres.tables.lead_events.rowCount >= 0);
  assert.ok(backup.details.postgres.tables.lead_events.sha256.length === 64);
  assert.ok(Array.isArray(backup.details.temporal.executions));
  assert.ok(backup.details.memory.repositories.some((repo) => repo.fileCount > 0 && repo.sha256.length === 64));

  const rehearsalStart = await request('/maintenance/restore-rehearsals', { trigger: 'manual-test' });
  assert.equal(rehearsalStart.status, 202, JSON.stringify(rehearsalStart.body));
  const rehearsal = await waitForJob('restoreRehearsals', rehearsalStart.body.workflowId, 'verified', 'verified restore rehearsal');
  assert.equal(rehearsal.backupId, backup.backupId);
  assert.equal(rehearsal.details.isolated, true);
  assert.ok(rehearsal.details.representativeRecords.postgres.tablesChecked > 0);
  assert.ok(rehearsal.details.representativeRecords.temporal.executionsChecked >= 0);
  assert.ok(rehearsal.details.representativeRecords.memory.filesChecked > 0);

  const missing = await request('/maintenance/restore-rehearsals', { trigger: 'manual-test', backupId: 'missing-backup' });
  assert.equal(missing.status, 202, JSON.stringify(missing.body));
  const failed = await waitForJob('restoreRehearsals', missing.body.workflowId, 'failed', 'failed restore report');
  assert.match(failed.error, /missing-backup|not found/i);
  const reportAfterFailure = await reports();
  assert.ok(reportAfterFailure.failedRestores.some((job) => job.workflowId === missing.body.workflowId));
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
