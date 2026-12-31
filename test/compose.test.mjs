import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(1, 1_000_000_000);
const steps = [
  'intake', 'triage', 'clarity-gate', 'plan', 'implement', 'verify',
  'independent-review', 'human-approval', 'merge-and-deploy', 'post-merge', 'close',
];

async function request(path, body) {
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(5_000),
    // Tests synchronously stop/restart the API. Do not carry a pooled HTTP
    // connection across that boundary or retry a potentially committed POST.
    headers: { connection: 'close', ...(body && { 'content-type': 'application/json' }) },
    ...(body && {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function start(jiraKey, run, scenario) {
  const response = await request('/simulated-runs', { jiraKey, run, scenario });
  assert.equal(response.status, 202);
  assert.equal(response.body.workflowId, `lead/${jiraKey}/${run}`);
  assert.match(response.body.executionId, /^[a-f\d-]{36}$/);
  return response.body;
}

async function events({ jiraKey, run }) {
  const response = await request(`/simulated-runs/${jiraKey}/${run}/events`);
  assert.equal(response.status, 200);
  return response.body;
}

async function until(read, predicate) {
  const deadline = Date.now() + 90_000;
  do {
    const current = await read();
    if (predicate(current)) return current;
    await delay(200);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the expected timeline');
}

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000,
  });
}

async function temporalWorkflowResult(...args) {
  for (let attempt = 0;; attempt++) {
    try {
      return execFileSync('docker', ['compose', ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
      });
    } catch (error) {
      if (attempt === 2 || !/context deadline exceeded/i.test(String(error.stderr))) throw error;
      await delay(250 * (attempt + 1));
    }
  }
}

function verifyTimeline(rows, identity, failed = false) {
  const expected = (failed ? steps.slice(0, 5) : steps).flatMap((step) => [
    [step, 'started'], [step, failed && step === 'implement' ? 'failed' : 'succeeded'],
  ]);
  assert.deepEqual(rows.map(({ step, outcome }) => [step, outcome]), expected);
  for (const [i, event] of rows.entries()) {
    assert.equal(event.jiraKey, identity.jiraKey);
    assert.equal(event.run, identity.run);
    assert.equal(event.workflowId, identity.workflowId);
    assert.equal(event.executionId, identity.executionId);
    assert.equal(event.simulated, true);
    assert.ok(event.detail.length);
    assert.ok(Number.isFinite(Date.parse(event.occurredAt)));
    if (event.outcome === 'started') {
      assert.equal(event.durationMs, null);
    } else {
      assert.ok(Number.isInteger(event.durationMs) && event.durationMs >= 0);
      assert.equal(event.durationMs, Date.parse(event.occurredAt) - Date.parse(rows[i - 1].occurredAt));
    }
  }
}

test('smoke: validates intake and completes the eleven simulated steps once per Run', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/simulated-runs', { jiraKey: 'not-jira', run: 1 })).status, 400);
  assert.equal((await request('/simulated-runs', { jiraKey: 'DEMO-1', run: '1' })).status, 400);
  const jiraKey = `SMOKE-${suffix}`;
  const [first, second] = await Promise.all([start(jiraKey, 1), start(jiraKey, 1)]);
  assert.deepEqual(first, second);
  const rows = await until(() => events(first), (timeline) => timeline.length >= 22);
  verifyTimeline(rows, first);
  const planResponse = await request(`/runs/${first.jiraKey}/${first.run}/plan`);
  assert.equal(planResponse.status, 200);
  assert.equal(planResponse.body.plannerAgent, 'claude-code');
  assert.equal(planResponse.body.plannerMode, 'simulated');
  assert.deepEqual(Object.keys(planResponse.body.plan).sort(), [
    'acceptanceCriteria', 'intendedFiles', 'specification', 'subtasks',
  ]);
  assert.deepEqual(planResponse.body.writeScope, [
    `specs/${first.jiraKey}/specification.md`,
    `specs/${first.jiraKey}/acceptance-criteria.md`,
    `specs/${first.jiraKey}/subtasks.md`,
    `specs/${first.jiraKey}/intended-files.json`,
  ]);
  assert.equal(planResponse.body.clarity.status, 'complete');
  assert.equal(planResponse.body.clarity.action, null);
  const implementationResponse = await request(`/runs/${first.jiraKey}/${first.run}/implementation`);
  assert.equal(implementationResponse.status, 404);
  await temporalWorkflowResult('exec', '-T', 'temporal', 'temporal', 'workflow', 'result', '--address', 'temporal:7233',
    '--workflow-id', first.workflowId, '--run-id', first.executionId, '--command-timeout', '15s');
  assert.deepEqual(await start(jiraKey, 1), first);
  assert.deepEqual(await events(first), rows);

  const budgetBody = await until(
    async () => (await request(`/tasks/${jiraKey}/budget`)).body,
    (body) => body.jiraKey === jiraKey && body.task?.reservedMicros === 0 && body.reservations?.length === 11,
  );
  assert.equal(budgetBody.task.effectiveCeilingMicros, 10_000_000);
  assert.ok(budgetBody.task.spentMicros > 0);
  assert.ok(budgetBody.reservations.every((reservation) => reservation.status === 'settled'));
  assert.ok(budgetBody.reservations.every((reservation) => reservation.actualCostMicros < reservation.estimatedCostMicros));

  const reopened = await start(jiraKey, 2);
  assert.notEqual(reopened.executionId, first.executionId);
  verifyTimeline(await until(() => events(reopened), (timeline) => timeline.length >= 22), reopened);

  const canMutate = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT has_table_privilege('event_writer', 'lead_events', 'UPDATE,DELETE,TRUNCATE')").trim();
  assert.equal(canMutate, 'f');
  const controlCanMutateEvents = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT has_table_privilege('control_writer', 'lead_events', 'INSERT,UPDATE,DELETE,TRUNCATE')").trim();
  assert.equal(controlCanMutateEvents, 'f');
  const privilege = (role, table, column) => compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    `SELECT has_column_privilege('${role}', '${table}', '${column}', 'UPDATE')`).trim();
  assert.equal(privilege('event_writer', 'run_cancellations', 'actor'), 'f');
  assert.equal(privilege('event_writer', 'run_cancellations', 'cleanup'), 't');
  assert.equal(privilege('control_writer', 'run_cancellations', 'actor'), 'f');
  assert.equal(privilege('control_writer', 'run_cancellations', 'recovery_actor'), 't');
  assert.equal(privilege('event_writer', 'run_artifacts', 'detail'), 'f');
  assert.equal(privilege('event_writer', 'run_artifacts', 'cleanup_detail'), 't');
  console.log(`Smoke: ${first.jiraKey} Run ${first.run} (${first.workflowId}, ${first.executionId}) recorded ${rows.length} simulated events; duplicate unchanged; Run 2 independent`);
  console.table(rows.filter(({ outcome }) => outcome !== 'started').map(({ step, outcome, occurredAt, durationMs }) => ({ step, outcome, occurredAt, durationMs })));
});

test('agent Task proposals stay in the original Run and expose durable evidence', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  assert.equal((await request('/simulated-runs', {
    jiraKey: `PROPBAD-${suffix}`,
    run: 1,
    agentTaskProposals: [{ kind: 'not-a-kind', title: 'Invalid', summary: 'Invalid' }],
  })).status, 400);
  assert.equal((await request('/simulated-runs', {
    jiraKey: `PROPBAD-${suffix}`,
    run: 2,
    agentTaskProposals: [{ kind: 'unrelated-finding', title: 'External write', summary: 'Must not be accepted through simulation input.' }],
  })).status, 400);

  const input = {
    jiraKey: `PROPOSE-${suffix}`,
    run: 1,
    agentTaskProposals: [
      { kind: 'rejection', title: 'Reviewer rejected the implementation', summary: 'Correct the same branch instead.' },
      { kind: 'in-scope-work', title: 'Add missing validation', summary: 'The acceptance criteria already require it.' },
      { kind: 'budget-extension', title: 'Use a larger budget', summary: 'Budget increases stay in the current Run.' },
    ],
  };
  const started = (await request('/simulated-runs', input)).body;
  const rows = await until(() => events(started), (timeline) => timeline.length >= 22);
  verifyTimeline(rows, started);
  const response = await request(`/runs/${started.jiraKey}/${started.run}/agent-task-proposals`);
  assert.equal(response.status, 200);
  assert.equal(response.body.proposals.length, 3);
  assert.match(response.body.taskId,/^[a-f0-9-]{36}$/);
  assert.ok(response.body.proposals.every(p => /^[a-f0-9]{64}$/.test(p.proposalIdentity)));
  assert.equal(new Set(response.body.proposals.map(p=>p.proposalIdentity)).size,3);

  assert.deepEqual(response.body.proposals.map(({ status, createdTaskKey }) => [status, createdTaskKey]), [
    ['kept-in-run', null],
    ['kept-in-run', null],
    ['kept-in-run', null],
  ]);
  assert.ok(response.body.proposals.every(({ detail }) => /original Run/.test(detail)));
});

test('budget denial before intake preserves the Run identity', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const jiraKey = `BUDGETD-${suffix}`;
  const input = { jiraKey, run: 1, budget: { taskCeilingMicros: 1 } };
  const first = (await request('/simulated-runs', input)).body;
  const rows = await until(() => events(first), (timeline) => timeline.length === 1);
  assert.equal(rows[0].step, 'intake');
  assert.equal(rows[0].outcome, 'failed');
  assert.equal(rows[0].durationMs, 0);
  assert.match(rows[0].detail, /Task budget is explicitly increased/);
  const duplicate = (await request('/simulated-runs', input)).body;
  assert.deepEqual(duplicate, first);
});

test('smoke: returns the original execution after Temporal removes its history', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const original = await start(`EXPIRED-${suffix}`, 1);
  const rows = await until(() => events(original), (timeline) => timeline.length >= 22);
  const workflow = ['exec', '-T', 'temporal', 'temporal', 'workflow'];
  const target = ['--address', 'temporal:7233', '--workflow-id', original.workflowId, '--command-timeout', '15s'];
  await temporalWorkflowResult(...workflow, 'result', ...target, '--run-id', original.executionId);
  compose(...workflow, 'delete', ...target, '--run-id', original.executionId);
  await until(() => {
    try {
      execFileSync('docker', ['compose', ...workflow, 'describe', ...target, '--client-connect-timeout', '3s'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
      });
      return false;
    } catch (error) {
      if (/context deadline exceeded/i.test(String(error.stderr))) return false;
      assert.match(String(error.stderr), /not found/i);
      return true;
    }
  }, Boolean);
  assert.deepEqual(await start(original.jiraKey, original.run), original);
  assert.deepEqual(await events(original), rows);
});

test('smoke: API and worker survive an idle PostgreSQL disconnect', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const before = await start(`DISCONNECT-${suffix}`, 1);
  await until(() => events(before), (timeline) => timeline.length >= 22);
  assert.equal((await request('/health')).status, 200);
  const ids = compose('ps', '-q', 'api', 'worker').trim().split(/\s+/);
  assert.equal(ids.length, 2);
  const startedAt = () => execFileSync('docker', ['inspect', '--format', '{{.State.StartedAt}}', ...ids],
    { encoding: 'utf8', timeout: 10_000 });
  const originalStarts = startedAt();
  const disconnected = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    `WITH idle_clients AS MATERIALIZED (
       SELECT usename, pid FROM pg_stat_activity
       WHERE usename IN ('control_writer', 'event_writer') AND state = 'idle'
     )
     SELECT DISTINCT usename FROM idle_clients WHERE pg_terminate_backend(pid) ORDER BY usename`);
  assert.deepEqual(disconnected.trim().split('\n'), ['control_writer', 'event_writer']);
  const after = await start(before.jiraKey, 2);
  assert.deepEqual(await start(before.jiraKey, 2), after);
  verifyTimeline(await until(() => events(after), (timeline) => timeline.length >= 22), after);
  assert.equal(startedAt(), originalStarts);
});

test('API pool replaces terminated idle connections without replaying statements', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const fixture = await readFile(new URL('./fixtures/postgres-disconnect.mjs', import.meta.url));
  const output = execFileSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node',
    'api', '--input-type=module', '-'], { input: fixture, encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /in-flight statements were not replayed/);
});

test('Jira intake rechecks a Ready update delivered during an in-flight rejection', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const fixture = await readFile(new URL('./fixtures/jira-ready-race.mjs', import.meta.url));
  // This fixture launches its own API and workers against the test database.
  // Stop the regular pollers so they cannot consume a synthetic Task's lease.
  compose('stop', 'api', 'worker', 'maintenance-worker');
  try {
    const output = execFileSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node',
      'worker', '--input-type=module', '-'], { input: fixture, encoding: 'utf8', timeout: 60_000 });
    assert.match(output, /Ready delivery triggered a second admission check and one projection/);
  } finally {
    compose('start', '--wait', 'api', 'worker', 'maintenance-worker');
  }
});

test('Stage 1 triage pins versions, logs explanations and reassesses execution mode in PostgreSQL', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const riskyRun = await request('/simulated-runs', {
    jiraKey: `TRIAGE-${suffix}`,
    run: 1,
    task: {
      title: 'Rotate Stripe payment webhook secret',
      description: 'Plan the payment webhook secret rotation without exposing credential material.',
      acceptanceCriteria: ['The risk-labelled plan does not reach implementation without approval'],
      labels: ['risk'],
      workType: 'documentation',
      affectedPaths: ['src/payments/webhook.ts', '.env.production'],
      project: { confidential: true, permittedProviders: ['anthropic', 'openai'] },
    },
    plan: { subtasks: [{ id: 's1', files: ['src/payments/webhook.ts'] }] },
  });
  assert.equal(riskyRun.status, 202);
  const riskyRows = await until(() => events(riskyRun.body), (timeline) =>
    timeline.some(({ step, outcome }) => step === 'plan' && outcome === 'failed'));
  assert.ok(!riskyRows.some(({ step }) => step === 'implement'));
  assert.match(riskyRows.at(-1).detail, /requires human approval.*no supervisor/i);

  const riskyTriage = await request(`/runs/${riskyRun.body.jiraKey}/${riskyRun.body.run}/triage`);
  assert.equal(riskyTriage.status, 200);
  assert.ok(riskyTriage.body.pinned.versions.rules);
  assert.ok(riskyTriage.body.pinned.versions.skills);
  assert.ok(riskyTriage.body.pinned.versions.prompts);
  assert.ok(riskyTriage.body.pinned.versions.routing);
  assert.match(riskyTriage.body.pinned.bundleSha256, /^[a-f0-9]{64}$/);
  assert.equal(riskyTriage.body.decisions.length, 2);
  const [initial, reassessed] = riskyTriage.body.decisions;
  assert.equal(initial.decisionPoint, 'triage');
  assert.equal(initial.outcome.risk.isRisky, true);
  assert.equal(initial.outcome.risk.preservedHumanRiskLabel, true);
  assert.ok(initial.outcome.risk.matchedTriggers.some((t) => t.id === 'payments'));
  assert.ok(initial.outcome.risk.matchedTriggers.some((t) => t.id === 'secret-files'));
  assert.equal(initial.outcome.routing.requestedTier, 'cheap');
  assert.equal(initial.outcome.routing.tier, 'cheap');
  assert.equal(initial.outcome.routing.model, 'Haiku');
  assert.equal(reassessed.decisionPoint, 'execution-mode-reassessment');
  assert.equal(reassessed.outcome.mode, 'subagent-driven');

  const splitRun = await request('/simulated-runs', {
    jiraKey: `TRIAGE-${suffix}`,
    run: 2,
    task: {
      title: 'Add three independent dashboard panels',
      description: 'Plan three independent synthetic dashboard panels.',
      acceptanceCriteria: ['The planner preserves three independent subtasks'],
      workType: 'standard-feature',
      project: { standardsOverrides: { additionalSpecificationSections: ['Rollback'] } },
    },
    plan: {
      subtasks: [
        { id: 's1', files: ['src/panel-a.ts'] },
        { id: 's2', files: ['src/panel-b.ts'] },
        { id: 's3', files: ['src/panel-c.ts'] },
      ],
    },
    subagent: { transientFailureSubtaskId: 's2' },
  });
  assert.equal(splitRun.status, 202);
  await until(() => events(splitRun.body), (timeline) => timeline.length >= 22);

  const splitTriage = await request(`/runs/${splitRun.body.jiraKey}/${splitRun.body.run}/triage`);
  assert.equal(splitTriage.status, 200);
  assert.equal(splitTriage.body.decisions[0].outcome.executionMode.mode, 'native');
  assert.equal(splitTriage.body.decisions[1].outcome.mode, 'subagent-driven');
  assert.equal(splitTriage.body.decisions[1].outcome.changed, true);
  const splitPlan = await request(`/runs/${splitRun.body.jiraKey}/${splitRun.body.run}/plan`);
  assert.equal(splitPlan.status, 200);
  assert.equal(splitPlan.body.appliedStandards.requireAcceptanceCriteria, true);
  assert.ok(splitPlan.body.appliedStandards.requiredSpecificationSections.includes('Rollback'));
  assert.match(splitPlan.body.plan.specification, /## Rollback/);
  assert.equal(splitPlan.body.clarity.status, 'complete');

  const splitRows = await events(splitRun.body);
  const splitExecutionResponse = await request(`/runs/${splitRun.body.jiraKey}/${splitRun.body.run}/subagent-execution`);
  assert.equal(splitExecutionResponse.status, 200);
  const splitExecution = splitExecutionResponse.body;
  assert.equal(splitExecution.status, 'succeeded');
  assert.equal(splitExecution.mode, 'subagent-driven');
  assert.ok(splitExecution.reasons.some((reason) => /independent subtasks/i.test(reason)));
  assert.equal(splitExecution.children.length, 3);
  assert.deepEqual(splitExecution.children.map(({ group }) => group), [0, 0, 0]);
  assert.equal(splitExecution.children.find(({ subtaskId }) => subtaskId === 's2').attemptCount, 2);
  assert.equal(splitExecution.children.find(({ subtaskId }) => subtaskId === 's1').attemptCount, 1);
  assert.equal(splitExecution.children.every(({ status }) => status === 'succeeded'), true);
  assert.equal(splitExecution.children.every(({ workflowId }) => workflowId.includes('/subagent/')), true);
  assert.equal(splitExecution.children.every(({ executionId }) => /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(executionId)), true);
  assert.equal(splitExecution.children.every(({ reviewStatus }) => reviewStatus === 'not-required'), true);
  assert.equal(splitExecution.children.reduce((sum, child) => sum + child.actualCostMicros, 0) <= splitExecution.parentBudgetMicros, true);
  const subagentPrivilege = (table, column) => compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    `SELECT has_column_privilege('event_writer', '${table}', '${column}', 'UPDATE')`).trim();
  assert.equal(subagentPrivilege('subagent_execution_runs', 'mode'), 'f');
  assert.equal(subagentPrivilege('subagent_execution_runs', 'schedule'), 'f');
  assert.equal(subagentPrivilege('subagent_execution_runs', 'status'), 't');
  assert.equal(subagentPrivilege('subagent_child_runs', 'write_keys'), 'f');
  assert.equal(subagentPrivilege('subagent_child_runs', 'estimated_cost_micros'), 'f');
  assert.equal(subagentPrivilege('subagent_child_runs', 'attempt_count'), 't');

  const splitBudget = await request(`/tasks/${splitRun.body.jiraKey}/budget`);
  assert.equal(splitBudget.status, 200);
  assert.equal(
    splitExecution.parentBudgetMicros,
    splitBudget.body.reservations.find(({ step }) => step === 'implement').reservedCostMicros,
  );
  const splitImplementReservation = splitBudget.body.reservations.find(({ step }) => step === 'implement');
  const splitChildActualCost = splitExecution.children.reduce((sum, child) => sum + child.actualCostMicros, 0);
  assert.ok(splitImplementReservation.actualCostMicros >= splitChildActualCost,
    `parent implement actual ${splitImplementReservation.actualCostMicros} covers child actual ${splitChildActualCost}`);
  const splitImplement = splitRows.find(({ step, outcome }) => step === 'implement' && outcome === 'succeeded');
  assert.match(splitImplement.detail, /Subagent-driven execution completed 3 child workflow/);
  const splitReviewIndex = splitRows.findIndex(({ step }) => step === 'independent-review');
  const splitApprovalIndex = splitRows.findIndex(({ step }) => step === 'human-approval');
  assert.ok(splitReviewIndex >= 0 && splitReviewIndex < splitApprovalIndex);
  assert.match(splitRows[splitReviewIndex + 1].detail, /subagent-driven.*mandatory before any PR decision/i);

  const contextRun = await request('/simulated-runs', {
    jiraKey: `TRIAGE-${suffix}`,
    run: 3,
    task: {
      title: 'Inspect a separate context while editing shared state',
      description: 'Plan one separate-context research child beside serialized shared-state writes.',
      acceptanceCriteria: ['Overlapping writes are serialized while separate context selects subagent-driven mode'],
      workType: 'standard-feature',
    },
    plan: {
      subtasks: [
        { id: 'shared-a', files: ['src/shared/state.ts'], needsSeparateContext: true },
        { id: 'shared-b', files: ['src/shared/state.ts'] },
        { id: 'parallel-c', files: ['src/parallel.ts'] },
      ],
    },
  });
  assert.equal(contextRun.status, 202);
  const contextRows = await until(() => events(contextRun.body), (timeline) => timeline.length >= 22);
  const contextExecutionResponse = await request(`/runs/${contextRun.body.jiraKey}/${contextRun.body.run}/subagent-execution`);
  assert.equal(contextExecutionResponse.status, 200);
  const contextExecution = contextExecutionResponse.body;
  assert.equal(contextExecution.status, 'succeeded');
  assert.ok(contextExecution.reasons.some((reason) => /separate context/i.test(reason)));
  assert.equal(contextExecution.children.find(({ subtaskId }) => subtaskId === 'shared-a').group, 0);
  assert.equal(contextExecution.children.find(({ subtaskId }) => subtaskId === 'parallel-c').group, 0);
  assert.equal(contextExecution.children.find(({ subtaskId }) => subtaskId === 'shared-b').group, 1);
  assert.ok(contextExecution.schedule.serializationReasons.some((reason) => /Write-overlap serialization/.test(reason)));
  assert.match(contextRows.find(({ step, outcome }) => step === 'implement' && outcome === 'succeeded').detail,
    /Subagent-driven execution completed 3 child workflow/);

  const sharedRun = await request('/simulated-runs', {
    jiraKey: `TRIAGE-${suffix}`,
    run: 4,
    task: {
      title: 'Make a small shared-state update',
      description: 'Plan two small subtasks that deliberately share state.',
      acceptanceCriteria: ['Small shared-state work remains native'],
      workType: 'standard-feature',
    },
    plan: {
      subtasks: [
        { id: 'shared-a', files: ['src/shared/state.ts'] },
        { id: 'shared-b', files: ['src/shared/state.ts'] },
      ],
    },
  });
  assert.equal(sharedRun.status, 202);
  const sharedRows = await until(() => events(sharedRun.body), (timeline) => timeline.length >= 22);
  const sharedTriage = await request(`/runs/${sharedRun.body.jiraKey}/${sharedRun.body.run}/triage`);
  assert.equal(sharedTriage.body.decisions[1].outcome.mode, 'native');
  const sharedExecutionResponse = await request(`/runs/${sharedRun.body.jiraKey}/${sharedRun.body.run}/subagent-execution`);
  assert.equal(sharedExecutionResponse.status, 404);
  const sharedReviewIndex = sharedRows.findIndex(({ step }) => step === 'independent-review');
  const sharedApprovalIndex = sharedRows.findIndex(({ step }) => step === 'human-approval');
  assert.ok(sharedReviewIndex >= 0 && sharedReviewIndex < sharedApprovalIndex);
  assert.match(sharedRows[sharedReviewIndex + 1].detail, /native.*mandatory before any PR decision/i);

  const canMutateTriage = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT has_table_privilege('event_writer', 'run_pinned_versions', 'UPDATE,DELETE,TRUNCATE') OR has_table_privilege('event_writer', 'triage_decisions', 'UPDATE,DELETE,TRUNCATE')").trim();
  assert.equal(canMutateTriage, 'f');

  const tableChangeFixture = await readFile(new URL('./fixtures/triage-table-change.mjs', import.meta.url));
  const pinOutput = execFileSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node',
    'worker', '--input-type=module', '-'], { input: tableChangeFixture, encoding: 'utf8', timeout: 60_000 });
  assert.match(pinOutput, /PostgreSQL pin isolation verified/);
});

test('replay: retries a committed Activity after a worker crash and isolates a failed Run', { skip: process.env.REPLAY_CHECK !== '1' }, async () => {
  const replay = await start(`REPLAY-${suffix}`, 1, 'retry');
  const committed = await until(() => events(replay), (timeline) =>
    timeline.some(({ step, outcome }) => step === 'implement' && outcome === 'succeeded'));
  assert.equal(committed.length, 10);
  const container = compose('ps', '-q', 'worker').trim();
  assert.ok(container);
  compose('kill', '--signal', 'SIGKILL', 'worker');
  try {
    assert.equal(compose('ps', '--status', 'exited', '-q', 'worker').trim(), container);
    assert.equal(execFileSync('docker', ['inspect', '--format', '{{.State.ExitCode}}', container],
      { encoding: 'utf8', timeout: 10_000 }).trim(), '137');
    console.log(`Killed worker ${container} after ${replay.workflowId} committed its implement outcome (${committed.length} events)`);
  } finally {
    compose('start', 'worker');
  }
  const [failed, independent] = await Promise.all([
    start(`FAIL-${suffix}`, 1, 'fail'), start(`OTHER-${suffix}`, 1),
  ]);
  const [rows, failedRows, independentRows] = await Promise.all([
    until(() => events(replay), (timeline) => timeline.length >= 22),
    until(() => events(failed), (timeline) => timeline.length >= 10),
    until(() => events(independent), (timeline) => timeline.length >= 22),
  ]);
  verifyTimeline(rows, replay);
  verifyTimeline(failedRows, failed, true);
  verifyTimeline(independentRows, independent);
  const replayBudget = await until(
    async () => (await request(`/tasks/${replay.jiraKey}/budget`)).body,
    (body) => body.task?.reservedMicros === 0 && body.reservations?.length === 11,
  );
  assert.equal(replayBudget.task.reservedMicros, 0);
  assert.equal(replayBudget.reservations.length, 11);
  assert.ok(replayBudget.reservations.every(({ status }) => status === 'settled'));
  assert.equal(new Set(replayBudget.reservations.map(({ reservationId }) => reservationId)).size, 11);
  const failedBudget = await until(
    async () => (await request(`/tasks/${failed.jiraKey}/budget`)).body,
    (body) => body.task?.reservedMicros === 0 && body.reservations?.length === 5,
  );
  assert.equal(failedBudget.task.reservedMicros, 0);
  assert.equal(failedBudget.reservations.length, 5);
  assert.equal(failedBudget.reservations.at(-1).terminalOutcome, 'failed');
  assert.ok(failedBudget.reservations.every(({ status }) => status === 'settled'));
  assert.deepEqual(rows.slice(0, committed.length), committed);
  assert.deepEqual(await start(replay.jiraKey, replay.run, 'retry'), replay);
  console.log(compose('exec', '-T', 'worker', 'node', 'dist/replay.js', replay.workflowId, replay.executionId, failed.workflowId, independent.workflowId).trim());
  console.log(`Replay: same execution, ${rows.length} events with the pre-restart rows unchanged; ${failed.workflowId} failed, ${independent.workflowId} completed`);
});

test('PostgreSQL budget ledger reserves competitively and settles exactly once', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const fixture = await readFile(new URL('./fixtures/budget-race.mjs', import.meta.url));
  const output = execFileSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node',
    'worker', '--input-type=module', '-'], { input: fixture, encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /PostgreSQL budget ledger verified/);
});

test('CI verification returns a corrected PR to verification and blocks a persistent failure at round three', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  async function verification(identity) {
    const response = await request(`/runs/${identity.jiraKey}/${identity.run}/verification`);
    return { status: response.status, body: response.body };
  }

  const correctedKey = `VCORR-${suffix}`;
  const correctedResponse = await request('/simulated-runs', {
    jiraKey: correctedKey,
    run: 1,
    verification: { scenario: 'corrected' },
  });
  assert.equal(correctedResponse.status, 202, JSON.stringify(correctedResponse.body));
  const corrected = correctedResponse.body;
  const correctedRows = await until(() => events(corrected), (rows) =>
    rows.some(({ step, outcome }) => step === 'independent-review' && outcome === 'succeeded'));
  assert.ok(correctedRows.some(({ step, outcome }) => step === 'verify' && outcome === 'succeeded'));
  const correctedVerification = await verification(corrected);
  assert.equal(correctedVerification.status, 200);
  assert.equal(correctedVerification.body.mode, 'simulated');
  assert.equal(correctedVerification.body.status, 'verified');
  assert.equal(correctedVerification.body.currentRound, 2);
  assert.equal(correctedVerification.body.rounds.length, 2);
  assert.equal(correctedVerification.body.rounds[0].assessment.status, 'failed');
  assert.equal(correctedVerification.body.rounds[0].correction.status, 'corrected');
  assert.equal(correctedVerification.body.rounds[0].effort, 'high');
  assert.match(correctedVerification.body.rounds[0].handoff, /same branch\/PR/i);
  assert.equal(correctedVerification.body.rounds[1].assessment.status, 'passed');
  assert.ok(correctedVerification.body.rounds[1].assessment.staleIgnored >= 1);

  const blockedKey = `VBLOCK-${suffix}`;
  const blockedResponse = await request('/simulated-runs', {
    jiraKey: blockedKey,
    run: 1,
    verification: { scenario: 'persistent-failure' },
  });
  assert.equal(blockedResponse.status, 202, JSON.stringify(blockedResponse.body));
  const blocked = blockedResponse.body;
  const blockedRows = await until(() => events(blocked), (rows) =>
    rows.some(({ step, outcome }) => step === 'verify' && outcome === 'failed'));
  assert.ok(!blockedRows.some(({ step }) => step === 'independent-review'));
  const blockedVerification = await verification(blocked);
  assert.equal(blockedVerification.status, 200);
  assert.equal(blockedVerification.body.status, 'blocked');
  assert.equal(blockedVerification.body.currentRound, 3);
  assert.equal(blockedVerification.body.rounds.length, 3);
  assert.deepEqual(blockedVerification.body.rounds.map((round) => round.correction?.status ?? 'none'), [
    'corrected', 'corrected', 'none',
  ]);
  assert.equal(blockedVerification.body.supervisorEscalation.status, 'blocked');
  assert.match(blockedVerification.body.supervisorEscalation.handoff, /three-round limit/i);

  const canMutateVerification = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT has_table_privilege('event_writer', 'verification_runs', 'DELETE,TRUNCATE')").trim();
  assert.equal(canMutateVerification, 'f');
  const canMutateIndependentReview = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT has_table_privilege('event_writer', 'independent_review_runs', 'DELETE,TRUNCATE')").trim();
  assert.equal(canMutateIndependentReview, 'f');
  const missingReview = await request(`/runs/${corrected.jiraKey}/${corrected.run}/independent-review`);
  assert.equal(missingReview.status, 404);
});
