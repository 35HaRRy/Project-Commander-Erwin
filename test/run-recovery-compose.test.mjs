import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(1, 1_000_000_000);

async function request(path, body) {
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(10_000),
    ...(body && {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function until(read, predicate, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await read();
    if (predicate(last)) return last;
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for condition. Last value: ${JSON.stringify(last)}`);
}

async function startRun(payload) {
  const response = await request('/simulated-runs', payload);
  assert.equal(response.status, 202, JSON.stringify(response.body));
  return response.body;
}

async function readEvents(jiraKey, run) {
  const response = await request(`/simulated-runs/${jiraKey}/${run}/events`);
  assert.equal(response.status, 200);
  return response.body;
}

async function readRecovery(jiraKey, run) {
  const response = await request(`/runs/${jiraKey}/${run}/recovery`);
  assert.equal(response.status, 200);
  return response.body;
}

test('budget block treats continue as explicit extra-budget approval, retries safely, rejects late replies, and keeps other workflows progressing', async () => {
  const blockedKey = `RECBUDGET-${suffix}`;
  const siblingKey = `RECSIBLINGA-${suffix}`;
  const started = await startRun({
    jiraKey: blockedKey,
    run: 1,
    scenario: 'success',
    supervisor: 'U123456',
    budget: {
      globalAccountId: `global-rec-${suffix}`,
      globalCeilingMicros: 100_000_000,
      projectAccountId: `project-rec-${suffix}`,
      projectCeilingMicros: 100_000_000,
      taskCeilingMicros: 5_000,
      approvalIncreaseMicros: 5_000_000,
      price: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 1_000_000 },
      steps: [
        { step: 'intake', estimatedInputTokens: 20_000, estimatedOutputTokens: 20_000, actualInputTokens: 10_000, actualOutputTokens: 10_000 },
      ],
    },
    recovery: { budgetBlockViaRecovery: true },
  });

  const waiting = await until(
    () => readRecovery(blockedKey, 1),
    (snapshot) => snapshot.checkpoints.some((cp) => cp.kind === 'budget-block' && cp.status === 'waiting'),
  );
  const checkpoint = waiting.checkpoints.find((cp) => cp.kind === 'budget-block' && cp.status === 'waiting');
  assert.ok(checkpoint);
  assert.ok(checkpoint.requiredBudgetIncreaseMicros > 0);

  // While blockedKey is waiting at a budget block, an unrelated workflow progresses to close.
  await startRun({ jiraKey: siblingKey, run: 1, scenario: 'success' });
  const siblingTimeline = await until(
    () => readEvents(siblingKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );
  assert.ok(siblingTimeline.some((e) => e.step === 'close' && e.outcome === 'succeeded'));

  // Issuing continue explicitly approves extra budget (with safe retry on identical commandId).
  const commandId = `cmd-budget-continue-${suffix}`;
  const first = await request(`/runs/${blockedKey}/1/recovery`, {
    command: 'continue',
    actor: 'U123456',
    channel: 'slack',
    commandId,
    checkpointId: checkpoint.checkpointId,
    executionId: started.executionId,
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'accepted');
  assert.ok(first.body.budgetDecisionId);

  // Safe retry of the exact same command returns duplicate and does NOT double-approve budget.
  const retry = await request(`/runs/${blockedKey}/1/recovery`, {
    command: 'continue',
    actor: 'U123456',
    channel: 'slack',
    commandId,
    checkpointId: checkpoint.checkpointId,
    executionId: started.executionId,
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.status, 'duplicate');
  assert.equal(retry.body.budgetDecisionId, first.body.budgetDecisionId);

  // Late reply targeting the already-resolved checkpoint is rejected as stale.
  const late = await request(`/runs/${blockedKey}/1/recovery`, {
    command: 'continue',
    actor: 'U123456',
    channel: 'slack',
    commandId: `cmd-budget-late-${suffix}`,
    checkpointId: checkpoint.checkpointId,
    executionId: started.executionId,
  });
  assert.equal(late.status, 409, JSON.stringify(late.body));
  assert.equal(late.body.status, 'stale');

  // If subsequent steps need budget too, keep approving until close, or verify the first approval took effect.
  const budgetRes = await request(`/tasks/${blockedKey}/budget`);
  assert.equal(budgetRes.status, 200);
  const approvedDecisions = budgetRes.body.decisions.filter((d) => d.action === 'approve-increase');
  assert.equal(approvedDecisions.length, 1);
  assert.equal(approvedDecisions[0].decisionId, first.body.budgetDecisionId);

  const completed = await until(
    () => readEvents(blockedKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );
  assert.ok(completed.some((e) => e.step === 'close' && e.outcome === 'succeeded'));
});

test('failed step recovers via continue and restart-from-plan, rejects late replies, and keeps other workflows progressing', async () => {
  const continueKey = `RECFAILA-${suffix}`;
  const restartKey = `RECFAILB-${suffix}`;
  const siblingKey = `RECSIBLINGB-${suffix}`;

  await startRun({
    jiraKey: continueKey,
    run: 1,
    scenario: 'fail',
    supervisor: 'U123456',
    recovery: { pauseOnFailure: true },
  });

  const waitingContinue = await until(
    () => readRecovery(continueKey, 1),
    (snapshot) => snapshot.checkpoints.some((cp) => cp.kind === 'failed-step' && cp.step === 'implement' && cp.status === 'waiting'),
  );
  const failedCp = waitingContinue.checkpoints.find((cp) => cp.kind === 'failed-step' && cp.status === 'waiting');
  assert.ok(failedCp);

  // Independent workflow completes while continueKey is paused on failure.
  await startRun({ jiraKey: siblingKey, run: 1, scenario: 'success' });
  await until(
    () => readEvents(siblingKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );

  // Recover via Jira erwin:continue label edit!
  const jiraLabelRes = await request(`/tasks/${continueKey}/jira-edits`, {
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'supervisor@example.com' },
    issue: {
      key: continueKey,
      fields: {
        labels: ['erwin:continue'],
        customfield_10001: 1,
      },
    },
    changelog: {
      id: `chg-continue-${suffix}`,
      items: [{ field: 'labels', fromString: '', toString: 'erwin:continue' }],
    },
  });
  assert.equal(jiraLabelRes.status, 202);
  assert.equal(jiraLabelRes.body.recoveryCommand, 'continue');

  await until(
    () => readEvents(continueKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );

  // Late reply after recovery completion is stale.
  const lateAfterClose = await request(`/runs/${continueKey}/1/recovery`, {
    command: 'continue',
    actor: 'U123456',
    channel: 'slack',
    commandId: `cmd-late-fail-${suffix}`,
    checkpointId: failedCp.checkpointId,
  });
  assert.equal(lateAfterClose.status, 409);
  assert.equal(lateAfterClose.body.status, 'stale');

  // Now exercise restart-from-plan after a failed step.
  await startRun({
    jiraKey: restartKey,
    run: 1,
    scenario: 'fail',
    supervisor: 'U123456',
    recovery: { pauseOnFailure: true },
  });
  const waitingRestart = await until(
    () => readRecovery(restartKey, 1),
    (snapshot) => snapshot.checkpoints.some((cp) => cp.kind === 'failed-step' && cp.step === 'implement' && cp.status === 'waiting'),
  );
  const restartCp = waitingRestart.checkpoints.find((cp) => cp.kind === 'failed-step' && cp.status === 'waiting');
  assert.ok(restartCp);

  const restartCmd = await request(`/runs/${restartKey}/1/recovery`, {
    command: 'restart-from-plan',
    actor: 'U123456',
    channel: 'slack',
    commandId: `cmd-restart-${suffix}`,
    checkpointId: restartCp.checkpointId,
  });
  assert.equal(restartCmd.status, 200);
  assert.equal(restartCmd.body.status, 'accepted');

  await until(
    () => readEvents(restartKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );
  const restartRecovery = await readRecovery(restartKey, 1);
  assert.ok(restartRecovery.events.some((e) => e.eventType === 'replan-executed'));

  // Verify retried steps created separate attempt reservations and charged both attempts.
  const continueBudgetRes = await request(`/tasks/${continueKey}/budget`);
  assert.equal(continueBudgetRes.status, 200);
  const implementAttempts = continueBudgetRes.body.reservations.filter((r) => r.run === 1 && r.step === 'implement');
  assert.equal(implementAttempts.length, 2);
  assert.deepEqual(implementAttempts.map((r) => r.attempt), [1, 2]);
  assert.ok(implementAttempts.every((r) => r.status === 'settled'));

  const restartBudgetRes = await request(`/tasks/${restartKey}/budget`);
  assert.equal(restartBudgetRes.status, 200);
  const planAttempts = restartBudgetRes.body.reservations.filter((r) => r.run === 1 && r.step === 'plan');
  assert.equal(planAttempts.length, 2);
  assert.deepEqual(planAttempts.map((r) => r.attempt), [1, 2]);
  const totalSettledMicros = restartBudgetRes.body.reservations.reduce((sum, r) => sum + (r.actualCostMicros ?? 0), 0);
  assert.equal(restartBudgetRes.body.task.spentMicros, totalSettledMicros);
});

test('Jira description change replans after the current step finishes, cancellation cleans up, and duplicate reopens allocate one new Run', async () => {
  const descKey = `RECDESC-${suffix}`;
  const cancelKey = `RECCANCEL-${suffix}`;
  const reopenKey = `RECREOPEN-${suffix}`;

  // 1. Description change while implement is paused -> finish implement, then replan once.
  await startRun({
    jiraKey: descKey,
    run: 1,
    scenario: 'success',
    supervisor: 'U123456',
    task: {
      title: 'Editable Task',
      description: 'Original description',
      acceptanceCriteria: ['Task completes cleanly'],
      affectedPaths: ['src/example.ts'],
    },
    recovery: { pauseAtStep: 'implement' },
  });

  const waitingDesc = await until(
    () => readRecovery(descKey, 1),
    (snapshot) => snapshot.checkpoints.some((cp) => cp.step === 'implement' && cp.status === 'waiting'),
  );
  const descCp = waitingDesc.checkpoints.find((cp) => cp.step === 'implement' && cp.status === 'waiting');
  assert.ok(descCp);

  const descEditPayload = {
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'lead@example.com' },
    issue: {
      key: descKey,
      fields: {
        description: 'Updated description mid-run',
        customfield_10001: 1,
      },
    },
    changelog: {
      id: `chg-desc-${suffix}`,
      items: [{ field: 'description', fromString: 'Original description', toString: 'Updated description mid-run' }],
    },
  };
  const descEdit1 = await request(`/tasks/${descKey}/jira-edits`, descEditPayload);
  const descEdit2 = await request(`/tasks/${descKey}/jira-edits`, descEditPayload);
  assert.equal(descEdit1.status, 202);
  assert.equal(descEdit2.status, 202);

  // Resume implement -> implement completes first, then replan executes ONCE and finishes through close!
  const resumeDesc = await request(`/runs/${descKey}/1/recovery`, {
    command: 'continue',
    actor: 'U123456',
    channel: 'api',
    commandId: `cmd-desc-continue-${suffix}`,
    checkpointId: descCp.checkpointId,
  });
  assert.equal(resumeDesc.status, 200);

  await until(
    () => readEvents(descKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );
  const descRecovery = await readRecovery(descKey, 1);
  const replanEvents = descRecovery.events.filter((e) => e.eventType === 'replan-executed');
  assert.equal(replanEvents.length, 1);
  assert.equal(replanEvents[0].detail.afterStep, 'implement');

  // 2. Jira cancellation cleans up the active Run.
  await startRun({
    jiraKey: cancelKey,
    run: 1,
    scenario: 'success',
    supervisor: 'U123456',
    recovery: { pauseAtStep: 'implement' },
  });
  await until(
    () => readRecovery(cancelKey, 1),
    (snapshot) => snapshot.checkpoints.some((cp) => cp.step === 'implement' && cp.status === 'waiting'),
  );

  const cancelRes = await request(`/tasks/${cancelKey}/jira-edits`, {
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'lead@example.com' },
    issue: {
      key: cancelKey,
      fields: {
        status: { name: 'Cancelled', statusCategory: { key: 'done' } },
        customfield_10001: 1,
      },
    },
    changelog: {
      id: `chg-cancel-${suffix}`,
      items: [{ field: 'status', fromString: 'In Progress', toString: 'Cancelled' }],
    },
  });
  assert.equal(cancelRes.status, 202);
  assert.equal(cancelRes.body.cancelled, true);

  const cancellation = await until(
    () => request(`/runs/${cancelKey}/1/cancellation`),
    (res) => res.status === 200 && res.body?.cleanupCompletedAt !== null,
  );
  assert.equal(cancellation.body.jiraKey, cancelKey);
  assert.equal(cancellation.body.run, 1);

  // 3. Duplicate and concurrent Jira reopen events allocate exactly ONE new Run number.
  await startRun({ jiraKey: reopenKey, run: 1, scenario: 'success' });
  await until(
    () => readEvents(reopenKey, 1),
    (events) => events.some((e) => e.step === 'close' && e.outcome === 'succeeded'),
  );

  const makeReopenPayload = (eventId) => ({
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'lead@example.com' },
    issue: {
      key: reopenKey,
      fields: {
        status: { name: 'Ready', statusCategory: { key: 'new' } },
        customfield_10001: 1,
      },
    },
    changelog: {
      id: eventId,
      items: [{ field: 'status', fromString: 'Done', toString: 'Ready' }],
    },
  });

  const reopenResponses = await Promise.all([
    request(`/tasks/${reopenKey}/jira-edits`, makeReopenPayload(`reopen-dup-${suffix}`)),
    request(`/tasks/${reopenKey}/jira-edits`, makeReopenPayload(`reopen-dup-${suffix}`)),
    request(`/tasks/${reopenKey}/jira-edits`, makeReopenPayload(`reopen-concurrent-${suffix}`)),
  ]);
  for (const res of reopenResponses) {
    assert.equal(res.status, 202);
    assert.equal(res.body.reopened, true);
  }

  const reopensRes = await request(`/tasks/${reopenKey}/reopens`);
  assert.equal(reopensRes.status, 200);
  assert.equal(reopensRes.body.reopens.length, 1);
  assert.equal(reopensRes.body.reopens[0].previousRun, 1);
  assert.equal(reopensRes.body.reopens[0].allocatedRun, 2);
});

test('real jiraLead workflow routes recovery and edits to active stored execution, supports reasoned plan rejection, checkpoint recovery, formatting-only edits, pre-merge scope recheck, restarts, and undeliverable signal reporting', async () => {
  const fixture = await readFile(new URL('./fixtures/jira-recovery-compose-runner.mjs', import.meta.url));
  const output = execFileSync(
    'docker',
    [
      'compose', 'exec', '-T',
      '-e', 'DATABASE_URL=postgresql://erwin:local-postgres@postgres:5432/erwin',
      '-e', 'TEMPORAL_ADDRESS=temporal:7233',
      '-e', 'API_URL=http://api:3000',
      'worker', 'node', '--input-type=module', '-',
    ],
    { input: fixture, encoding: 'utf8', timeout: 180_000 },
  );
  assert.match(output, /JIRA_RECOVERY_COMPOSE_OK/);
  assert.match(output, /JIRA_RECOVERY_CONTRACT_OK/);
});
