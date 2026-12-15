import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(1, 1_000_000_000);

async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(baseUrl + path, {
    method,
    signal: AbortSignal.timeout(5_000),
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function startRun(body) {
  const response = await request('/simulated-runs', body);
  assert.equal(response.status, 202, JSON.stringify(response.body));
  return response.body;
}

async function events({ jiraKey, run }) {
  const response = await request(`/simulated-runs/${jiraKey}/${run}/events`);
  assert.equal(response.status, 200);
  return response.body;
}

async function cancellation({ jiraKey, run }) {
  return request(`/runs/${jiraKey}/${run}/cancellation`);
}

async function until(read, predicate) {
  const deadline = Date.now() + 90_000;
  do {
    const current = await read();
    if (predicate(current)) return current;
    await delay(200);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the expected cancellation state');
}

function psql(sql) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin',
    '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8', timeout: 20_000 }).trim();
}

test('single Run cancellation stops active work, marks artifacts idempotently and leaves other Runs active', async () => {
  const jiraKey = `CANCEL-${suffix}`;
  const otherKey = `OTHERC-${suffix}`;
  const active = await startRun({ jiraKey, run: 1, scenario: 'retry' });
  const other = await startRun({ jiraKey: otherKey, run: 1 });
  await until(() => events(active), (rows) =>
    rows.some(({ step, outcome }) => step === 'implement' && outcome === 'succeeded'));

  psql(`INSERT INTO run_artifacts (jira_key, run, artifact_type, artifact_key, status, detail) VALUES
    ('${jiraKey}', 1, 'worktree', 'worktrees/${jiraKey}/1/implementer', 'active', '{"evidence":"workspace log"}'),
    ('${jiraKey}', 1, 'branch', 'pc-erwin/${jiraKey}/1', 'active', '{"head":"abc123"}'),
    ('${jiraKey}', 1, 'pull-request', 'https://example.test/pr/1', 'active', '{"state":"open"}')`);

  assert.equal((await request(`/runs/${jiraKey}/1/cancel`, { actor: '   ' })).status, 400);

  const cancelled = await request(`/runs/${jiraKey}/1/cancel`, {
    actor: 'operator@example.com', reason: 'stop this Run only',
  });
  assert.equal(cancelled.status, 202, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.workflowId, active.workflowId);
  assert.equal(cancelled.body.executionId, active.executionId);

  const record = await until(() => cancellation(active), ({ status, body }) =>
    status === 200 && body.cleanupCompletedAt && body);
  assert.equal(record.body.actor, 'operator@example.com');
  assert.equal(record.body.reason, 'stop this Run only');
  assert.equal(record.body.scope, 'run');
  assert.equal(record.body.artifacts.length, 3);
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'worktree').status, 'marked');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'branch').status, 'marked');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'pull-request').status, 'marked');
  assert.ok(record.body.artifacts.every(({ detail }) => detail.evidencePreserved === true));
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'worktree').detail.evidence, 'workspace log');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'branch').detail.head, 'abc123');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'pull-request').detail.state, 'open');

  const duplicate = await request(`/runs/${jiraKey}/1/cancel`, { actor: 'someone-else@example.com' });
  assert.equal(duplicate.status, 200);
  const afterDuplicate = await cancellation(active);
  assert.equal(afterDuplicate.body.actor, 'operator@example.com');
  assert.equal(afterDuplicate.body.cleanupCompletedAt, record.body.cleanupCompletedAt);

  const rows = await events(active);
  assert.ok(!rows.some(({ step }) => step === 'verify'));
  const budget = await until(async () => (await request(`/tasks/${jiraKey}/budget`)).body,
    (body) => body.task?.reservedMicros === 0 && body.reservations?.length === 5);
  assert.equal(budget.reservations.at(-1).terminalOutcome, 'failed');

  const otherRows = await until(() => events(other), (timeline) => timeline.length >= 22);
  assert.equal(otherRows.at(-1).step, 'close');
  assert.equal(otherRows.at(-1).outcome, 'succeeded');

  const sameRun = await request('/simulated-runs', { jiraKey, run: 1 });
  assert.equal(sameRun.status, 202);
  assert.equal(sameRun.body.executionId, active.executionId);
  const followup = await request('/simulated-runs', { jiraKey, run: 2 });
  assert.equal(followup.status, 202, JSON.stringify(followup.body));
  const followupRows = await until(() => events(followup.body), (timeline) => timeline.length >= 22);
  assert.equal(followupRows.at(-1).step, 'close');
  assert.equal(followupRows.at(-1).outcome, 'succeeded');
});

test('cancellation while waiting records the human actor', async () => {
  const jiraKey = `WAITC-${suffix}`;
  const waiting = await startRun({
    jiraKey,
    run: 1,
    supervisor: 'U123456',
    task: { title: 'Cancel while clarity is waiting', workType: 'standard-feature' },
  });
  await until(() => events(waiting), (rows) =>
    rows.some(({ step, outcome }) => step === 'clarity-gate' && outcome === 'started'));

  const cancelled = await request(`/runs/${jiraKey}/1/cancel`, { actor: 'supervisor@example.com' });
  assert.equal(cancelled.status, 202, JSON.stringify(cancelled.body));
  const record = await until(() => cancellation(waiting), ({ status, body }) =>
    status === 200 && body.cleanupCompletedAt && body);
  assert.equal(record.body.actor, 'supervisor@example.com');

  const rows = await until(() => events(waiting), (timeline) =>
    timeline.some(({ step, outcome }) => step === 'clarity-gate' && outcome === 'cancelled'));
  const cancelledRow = rows.find(({ step, outcome }) => step === 'clarity-gate' && outcome === 'cancelled');
  assert.match(cancelledRow.detail, /supervisor@example\.com/);
  assert.ok(!rows.some(({ step }) => step === 'plan'));
});

test('kill switch cancels active workflows and recovery is deliberate for each Task', async () => {
  const firstKey = `KILLA-${suffix}`;
  const secondKey = `KILLB-${suffix}`;
  const first = await startRun({ jiraKey: firstKey, run: 1, scenario: 'retry' });
  const second = await startRun({ jiraKey: secondKey, run: 1, scenario: 'retry' });
  await Promise.all([first, second].map((identity) =>
    until(() => events(identity), (rows) =>
      rows.some(({ step, outcome }) => step === 'implement' && outcome === 'succeeded'))));

  const unconfirmed = await request('/kill-switch', { actor: 'ops@example.com' });
  assert.equal(unconfirmed.status, 400);
  const kill = await request('/kill-switch', {
    actor: 'ops@example.com',
    confirmation: 'cancel-all-active-workflows',
    reason: 'incident response',
  });
  assert.equal(kill.status, 202, JSON.stringify(kill.body));
  assert.ok(kill.body.cancelledWorkflows.includes(first.workflowId));
  assert.ok(kill.body.cancelledWorkflows.includes(second.workflowId));

  for (const identity of [first, second]) {
    const record = await until(() => cancellation(identity), ({ status, body }) =>
      status === 200 && body.cleanupCompletedAt && body);
    assert.equal(record.body.actor, 'ops@example.com');
    assert.equal(record.body.scope, 'kill-switch');
    assert.ok(!(await events(identity)).some(({ step }) => step === 'verify'));
  }

  const blocked = await request('/simulated-runs', { jiraKey: firstKey, run: 2 });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /deliberate per-Task recovery/i);
  const recovered = await request(`/tasks/${firstKey}/recover`, { actor: 'ops@example.com' });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.ok(recovered.body.recoveredRuns >= 1);
  const restarted = await request('/simulated-runs', { jiraKey: firstKey, run: 2 });
  assert.equal(restarted.status, 202, JSON.stringify(restarted.body));
  assert.notEqual(restarted.body.executionId, first.executionId);
  const restartedRows = await until(() => events(restarted.body), (timeline) => timeline.length >= 22);
  assert.equal(restartedRows.at(-1).step, 'close');
  assert.equal(restartedRows.at(-1).outcome, 'succeeded');

  const secondBlocked = await request('/simulated-runs', { jiraKey: secondKey, run: 2 });
  assert.equal(secondBlocked.status, 409);
});

test('failure marks active artifacts without creating a cancellation record', async () => {
  const jiraKey = `FAILC-${suffix}`;
  psql(`INSERT INTO run_artifacts (jira_key, run, artifact_type, artifact_key, status, detail) VALUES
    ('${jiraKey}', 1, 'worktree', 'worktrees/${jiraKey}/1/implementer', 'active', '{"evidence":"failure log"}'),
    ('${jiraKey}', 1, 'pull-request', 'https://example.test/pr/failure', 'active', '{"state":"open"}')`);

  const failed = await startRun({ jiraKey, run: 1, scenario: 'fail' });
  await until(() => events(failed), (rows) =>
    rows.some(({ step, outcome }) => step === 'implement' && outcome === 'failed'));
  await until(async () => psql(`SELECT count(*) FROM run_artifacts
    WHERE jira_key = '${jiraKey}' AND run = 1 AND status = 'marked'
      AND detail->>'evidencePreserved' = 'true' AND detail->>'cleanupCause' = 'failed'`), (count) => count === '2');
  assert.equal((await cancellation(failed)).status, 404);
});
