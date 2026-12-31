import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], { encoding: 'utf8', timeout: 120_000 }).trim();
}

function temporal(...args) {
  return compose('exec', '-T', 'temporal', 'temporal', ...args, '--address', 'temporal:7233');
}

async function runInWorker(mode) {
  const fixture = await readFile(new URL('./fixtures/jira-reconciliation-compose-runner.mjs', import.meta.url));
  return execFileSync(
    'docker',
    [
      'compose', 'exec', '-T',
      '-e', `TEST_MODE=${mode}`,
      '-e', 'DATABASE_URL=postgresql://erwin:local-postgres@postgres:5432/erwin',
      '-e', 'API_URL=http://api:3000',
      'worker', 'node', '--input-type=module', '-',
    ],
    { input: fixture, encoding: 'utf8', timeout: 120_000 },
  );
}

test('compose: 15-minute Jira reconciliation Temporal schedule is registered with SKIP overlap', async () => {
  const { JIRA_RECONCILIATION_SCHEDULE_ID } = await import('../dist/jira-reconciliation.js');
  const description = temporal('schedule', 'describe', '--schedule-id', JIRA_RECONCILIATION_SCHEDULE_ID);
  assert.match(description, /jiraReconciliationWorkflow/);
  assert.match(description, /Skip/i);
});

test('compose: Jira reconciliation repairs missed intake and status drift in PostgreSQL and exposes audit API without duplicates', async () => {
  const output = await runInWorker('reconciliation');
  assert.match(output, /RECONCILIATION_COMPOSE_OK/);
});

test('compose: workflow version upgrade keeps active v1 Run pinned while new Runs use v2 and replay passes', async () => {
  const output = await runInWorker('upgrade');
  assert.match(output, /WORKFLOW_UPGRADE_COMPOSE_OK/);
});

test('compose: a changed backlog Run requires fresh scoped approval while retaining immutable receipts', async () => {
  const fixture = await readFile(new URL('./fixtures/jira-backlog-reapproval.mjs', import.meta.url));
  const output = execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
    { input: fixture, encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /JIRA_BACKLOG_REAPPROVAL_OK/);
});

test('compose: stable Task identities, independent-pool proposal and step/report comment lost acknowledgement', async () => {
  const fixture = await readFile(new URL('./fixtures/task-tracker-pg.mjs', import.meta.url));
  const output = execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
    { input: fixture, encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /TRACKER_PG_OK/);
});
