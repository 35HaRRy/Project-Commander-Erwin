import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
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

function temporalCli(args, input) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'temporal', 'temporal', ...args,
    '--address', 'temporal:7233', '--command-timeout', '15s'],
  { encoding: 'utf8', timeout: 20_000, stdio: ['pipe', 'pipe', 'pipe'], ...(input && { input }) }).trim();
}

function temporalCliOrEmpty(args) {
  try {
    return temporalCli(args);
  } catch {
    return '';
  }
}

async function startTemporalWorkflow(args, workflowId) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      temporalCli(args);
      return;
    } catch (error) {
      lastError = error;
      await delay(250);
      const description = temporalCliOrEmpty(['workflow', 'describe', '--workflow-id', workflowId]);
      if (/\bRUNNING\b/.test(description)) return;
    }
  }
  throw lastError;
}

function workerNode(script) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
    { encoding: 'utf8', timeout: 20_000, input: script }).trim();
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
  assert.equal(record.body.actor, 'service:local-dev-cli');
  assert.equal(record.body.reason, 'stop this Run only');
  assert.equal(record.body.scope, 'run');
  assert.equal(record.body.artifacts.length, 3);
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'worktree').status, 'marked');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'branch').status, 'marked');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'pull-request').status, 'marked');
  assert.ok(record.body.artifacts.every(({ cleanupDetail }) => cleanupDetail.evidencePreserved === true));
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'worktree').detail.evidence, 'workspace log');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'branch').detail.head, 'abc123');
  assert.equal(record.body.artifacts.find(({ artifactType }) => artifactType === 'pull-request').detail.state, 'open');

  const duplicate = await request(`/runs/${jiraKey}/1/cancel`, { actor: 'someone-else@example.com' });
  assert.equal(duplicate.status, 200);
  const afterDuplicate = await cancellation(active);
  assert.equal(afterDuplicate.body.actor, 'service:local-dev-cli');
  assert.equal(afterDuplicate.body.cleanupCompletedAt, record.body.cleanupCompletedAt);

  const rows = await events(active);
  assert.ok(!rows.some(({ step, outcome }) => step === 'verify' && outcome !== 'cancelled'));
  assert.ok(rows.some(({ step, outcome }) => step === 'verify' && outcome === 'cancelled'));
  const budget = await until(async () => (await request(`/tasks/${jiraKey}/budget`)).body,
    (body) => body.task?.reservedMicros === 0 && body.reservations?.length === 5);
  assert.equal(budget.reservations.at(-1).terminalOutcome, 'failed');
  assert.ok(budget.reservations.at(-1).actualCostMicros > 0);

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

test('cancellation finalizes an active subagent execution record', async () => {
  const jiraKey = `CANCELS-${suffix}`;
  const active = await startRun({
    jiraKey,
    run: 1,
    task: {
      title: 'Cancel parallel implementation',
      description: 'Run three independent subtasks and cancel during a child retry.',
      acceptanceCriteria: ['Subagent execution evidence reaches a terminal state'],
      workType: 'standard-feature',
    },
    plan: {
      subtasks: [
        { id: 'retry-child', files: ['src/cancel-a.ts'] },
        { id: 'sibling-b', files: ['src/cancel-b.ts'] },
        { id: 'sibling-c', files: ['src/cancel-c.ts'] },
      ],
    },
    subagent: { transientFailureSubtaskId: 'retry-child' },
  });
  await until(() => events(active), (rows) =>
    rows.some(({ step, outcome }) => step === 'implement' && outcome === 'started'));
  await until(async () => request(`/runs/${jiraKey}/1/subagent-execution`), ({ status, body }) =>
    status === 200 && (body.children ?? []).filter(({ status: childStatus }) => childStatus === 'succeeded').length >= 2);

  const cancelled = await request(`/runs/${jiraKey}/1/cancel`, { actor: 'operator@example.com' });
  assert.equal(cancelled.status, 202, JSON.stringify(cancelled.body));
  await until(() => cancellation(active), ({ status, body }) =>
    status === 200 && body.cleanupCompletedAt && body);
  const execution = await until(async () => request(`/runs/${jiraKey}/1/subagent-execution`), ({ status, body }) =>
    status === 200 && body.status === 'failed');
  assert.match(execution.body.detail, /cancelled by service:local-dev-cli/);
  assert.equal(execution.body.children.every(({ status }) => status === 'succeeded' || status === 'failed'), true);
  const childActualCost = execution.body.children.reduce((sum, child) => sum + (child.actualCostMicros ?? 0), 0);
  assert.ok(childActualCost >= 80_000, `child actual cost ${childActualCost} includes completed siblings`);
  const budget = await request(`/tasks/${jiraKey}/budget`);
  const implementReservation = budget.body.reservations.find(({ step }) => step === 'implement');
  assert.ok(implementReservation.actualCostMicros >= childActualCost,
    `parent implement actual ${implementReservation.actualCostMicros} covers child actual ${childActualCost}`);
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
  assert.equal(record.body.actor, 'service:local-dev-cli');

  const rows = await until(() => events(waiting), (timeline) =>
    timeline.some(({ step, outcome }) => step === 'clarity-gate' && outcome === 'cancelled'));
  const cancelledRow = rows.find(({ step, outcome }) => step === 'clarity-gate' && outcome === 'cancelled');
  assert.match(cancelledRow.detail, /service:local-dev-cli/);
  assert.ok(!rows.some(({ step }) => step === 'plan'));
});


test('cancellation before the first step event still records a terminal cancellation', async () => {
  const jiraKey = `EARLYC-${suffix}`;
  const early = await startRun({
    jiraKey,
    run: 1,
    supervisor: 'U123456',
    budget: { taskCeilingMicros: 0, approvalEvidenceUrl: 'https://example.test/evidence' },
  });

  const cancelled = await request(`/runs/${jiraKey}/1/cancel`, { actor: 'early@example.com' });
  assert.equal(cancelled.status, 202, JSON.stringify(cancelled.body));
  await until(() => cancellation(early), ({ status, body }) =>
    status === 200 && body.cleanupCompletedAt && body);
  const rows = await until(() => events(early), (timeline) =>
    timeline.some(({ step, outcome }) => step === 'intake' && outcome === 'cancelled'));
  assert.equal(rows.filter(({ outcome }) => outcome === 'cancelled').length, 1);
});

test('kill switch cancels active workflows and recovery is deliberate for each Task', async () => {
  const firstKey = `KILLA-${suffix}`;
  const secondKey = `KILLB-${suffix}`;
  const first = await startRun({ jiraKey: firstKey, run: 1, scenario: 'retry' });
  const second = await startRun({ jiraKey: secondKey, run: 1, scenario: 'retry' });
  await until(() => events(first), (rows) =>
    rows.some(({ step, outcome }) => step === 'implement' && outcome === 'succeeded'));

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
    assert.equal(record.body.actor, 'service:local-dev-cli');
    assert.equal(record.body.scope, 'kill-switch');
    assert.ok(!(await events(identity)).some(({ step, outcome }) => step === 'verify' && outcome !== 'cancelled'));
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



test('kill switch audit records are idempotent for a retried idempotency key', async () => {
  const idempotencyKey = `audit-${suffix}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${baseUrl}/kill-switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify({ actor: 'ops@example.com', confirmation: 'cancel-all-active-workflows' }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 202, await response.text());
  }
  const count = psql(`SELECT count(*) FROM control_actions WHERE action_id = 'kill-switch:${idempotencyKey}'`);
  assert.equal(count, '1');
});

test('kill switch escalates an existing single cancellation without losing recovery enforcement', async () => {
  const jiraKey = `ESCC-${suffix}`;
  const active = await startRun({ jiraKey, run: 1, scenario: 'retry' });
  psql(`INSERT INTO run_cancellations (jira_key, run, workflow_id, execution_id, actor, scope)
    VALUES ('${jiraKey}', 1, '${active.workflowId}', '${active.executionId}', 'first@example.com', 'run')`);

  const kill = await request('/kill-switch', {
    actor: 'ops@example.com',
    confirmation: 'cancel-all-active-workflows',
  });
  assert.equal(kill.status, 202, JSON.stringify(kill.body));
  const record = await until(() => cancellation(active), ({ status, body }) =>
    status === 200 && body.scope === 'kill-switch' && body.cleanupCompletedAt && body);
  assert.equal(record.body.actor, 'first@example.com');
  assert.equal(record.body.scope, 'kill-switch');
  const followup = await request('/simulated-runs', { jiraKey, run: 2 });
  assert.equal(followup.status, 409);
});


test('kill switch cancels Jira intake Runs whose project keys contain underscores', async () => {
  const jiraKey = `JRA_C-${suffix}`;
  const workflowId = `jira-lead/${jiraKey}/1`;
  await startTemporalWorkflow(['workflow', 'start', '--task-queue', 'simulated-lead', '--type', 'jiraLead',
    '--workflow-id', workflowId, '--input', JSON.stringify({ jiraKey, run: 1 })], workflowId);
  await until(() => temporalCliOrEmpty(['workflow', 'list', '--query', `WorkflowId="${workflowId}"`]),
    (output) => output.includes('Running'));

  const kill = await request('/kill-switch', {
    actor: 'ops@example.com',
    confirmation: 'cancel-all-active-workflows',
  });
  assert.equal(kill.status, 202, JSON.stringify(kill.body));
  assert.ok(kill.body.cancelledWorkflows.includes(workflowId));
  const recovered = await request(`/tasks/${jiraKey}/recover`, { actor: 'ops@example.com' });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  try {
    temporalCli(['workflow', 'terminate', '--workflow-id', workflowId, '--reason', 'test cleanup']);
  } catch {
    // Cancellation may already have completed the workflow.
  }
});

test('kill switch does not require recovery for a Run already ended by rejection', async () => {
  const jiraKey = `REJC-${suffix}`;
  const rejectedRun = await startRun({
    jiraKey,
    run: 1,
    supervisor: 'U123456',
    decision: {
      gate: 'human-approval',
      revision: 'reject-cleanup-test',
      reason: 'Review the simulated change',
      evidenceUrl: 'https://example.test/evidence',
      actions: ['approve', 'reject'],
    },
  });
  await until(() => events(rejectedRun), (rows) =>
    rows.some(({ step, outcome }) => step === 'human-approval' && outcome === 'started'));
  const reply = {
    jiraKey,
    run: 1,
    executionId: rejectedRun.executionId,
    gate: 'human-approval',
    revision: 'reject-cleanup-test',
    actor: 'U123456',
    action: 'reject',
    reason: 'Please revise',
  };
  const update = workerNode(`
    import { Client, Connection } from '@temporalio/client';
    const connection = await Connection.connect({ address: 'temporal:7233' });
    const client = new Client({ connection });
    const handle = client.workflow.getHandle('${rejectedRun.workflowId}', '${rejectedRun.executionId}');
    const result = await handle.executeUpdate('submitHumanDecision', { args: [${JSON.stringify(reply)}] });
    console.log(JSON.stringify(result));
    await connection.close();
  `);
  assert.equal(JSON.parse(update).status, 'accepted');
  const rows = await until(() => events(rejectedRun), (timeline) =>
    timeline.some(({ step, outcome }) => step === 'human-approval' && outcome === 'rejected') && timeline);
  assert.ok(!rows.some(({ step }) => step === 'merge-and-deploy'));
  await until(() => temporalCliOrEmpty(['workflow', 'describe', '--workflow-id', rejectedRun.workflowId]),
    (output) => /\bCOMPLETED\b/.test(output));

  const kill = await request('/kill-switch', {
    actor: 'ops@example.com',
    confirmation: 'cancel-all-active-workflows',
  });
  assert.equal(kill.status, 202, JSON.stringify(kill.body));
  assert.equal((await cancellation({ jiraKey, run: 1 })).status, 404);
  const followup = await request('/simulated-runs', { jiraKey, run: 2 });
  assert.equal(followup.status, 202, JSON.stringify(followup.body));
});


test('subagent preparation committed after cancellation starts with terminal evidence', async () => {
  const jiraKey = `PREPC-${suffix}`;
  const workflowId = `lead/${jiraKey}/1`;
  const executionId = randomUUID();
  psql(`INSERT INTO run_cancellations (jira_key, run, workflow_id, execution_id, actor, reason, scope) VALUES
    ('${jiraKey}', 1, '${workflowId}', '${executionId}', 'operator@example.com', 'cancelled during preparation', 'run')`);

  const output = workerNode(`
    import { Pool } from 'pg';
    import { buildSubagentExecutionSchedule } from '/app/dist/subagent-execution.js';
    import { pgSubagentExecutionStore } from '/app/dist/subagent-execution-store.js';
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const run = { jiraKey: '${jiraKey}', run: 1, workflowId: '${workflowId}', executionId: '${executionId}' };
    const schedule = buildSubagentExecutionSchedule([
      { id: 'first', files: ['src/first.ts'] },
      { id: 'second', files: ['src/second.ts'] },
    ], 20_000, false);
    const store = pgSubagentExecutionStore(pool);
    const record = await store.startRun(run, {
      mode: 'subagent-driven', reasons: ['independent subtasks'], schedule,
    });
    console.log(JSON.stringify({
      status: record.status,
      detail: record.detail,
      childStatuses: record.children.map(({ status }) => status),
      childDetails: record.children.map(({ detail }) => detail),
      completed: record.completedAt !== null && record.children.every(({ completedAt }) => completedAt !== null),
    }));
    await pool.end();
  `);
  const record = JSON.parse(output);
  assert.equal(record.status, 'failed');
  assert.match(record.detail, /operator@example\.com/);
  assert.deepEqual(record.childStatuses, ['failed', 'failed']);
  assert.equal(record.childDetails.every((detail) => detail === record.detail), true);
  assert.equal(record.completed, true);
});

test('cancellation cleanup retry does not duplicate a terminal event for the next step', async () => {
  const jiraKey = `RETRYC-${suffix}`;
  const workflowId = `lead/${jiraKey}/1`;
  const executionId = randomUUID();
  const output = workerNode(`
    import { Pool } from 'pg';
    import { recordCancellationOutcome } from '/app/dist/events.js';
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const run = { jiraKey: '${jiraKey}', run: 1, workflowId: '${workflowId}', executionId: '${executionId}' };
    await pool.query(
      "INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail) VALUES ('${jiraKey}', 1, '${workflowId}', '${executionId}', 5, 'implement', 'started', clock_timestamp(), NULL, true, 'started'), ('${jiraKey}', 1, '${workflowId}', '${executionId}', 5, 'implement', 'cancelled', clock_timestamp(), 0, true, 'cancelled')"
    );
    await recordCancellationOutcome(pool, run, 5, 'implement', 'retry cleanup');
    const { rows } = await pool.query(
      "SELECT step_number, step, outcome FROM lead_events WHERE jira_key = '${jiraKey}' AND run = 1 AND outcome <> 'started' ORDER BY step_number"
    );
    console.log(JSON.stringify(rows));
    await pool.end();
  `);
  assert.deepEqual(JSON.parse(output), [{ step_number: 5, step: 'implement', outcome: 'cancelled' }]);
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
      AND cleanup_detail->>'evidencePreserved' = 'true' AND cleanup_detail->>'cleanupCause' = 'failed'`), (count) => count === '2');
  assert.equal((await cancellation(failed)).status, 404);
});
