import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgBudgetStore } from './dist/budget-store.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = pgBudgetStore(pool);
const suffix = randomInt(1, 1_000_000_000);
const jiraKey = `BUD-${suffix}`;
const run = { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: randomUUID() };
const budget = {
  globalAccountId: `global:budget-test-${suffix}`,
  globalCeilingMicros: 10_000,
  projectAccountId: `project:budget-test-${suffix}`,
  projectCeilingMicros: 5_000,
  taskCeilingMicros: 1_000,
};
const reserve = (stepNumber, cost, runNumber = 1) => store.reserveStep({
  run: { ...run, run: runNumber }, stepNumber, step: 'implement', estimatedCostMicros: cost, budget,
});
const settle = (stepNumber, actual, terminalOutcome = 'succeeded') => store.settleStep({
  run, stepNumber, step: 'implement', actualCostMicros: actual, terminalOutcome,
});

try {
  const initial = await reserve(1, 700);
  assert.equal(initial.status, 'reserved');
  assert.equal(initial.duplicate, false);
  const retry = await reserve(1, 700);
  assert.equal(retry.status, 'reserved');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.reservation.reservationId, initial.reservation.reservationId);

  const settled = await settle(1, 500);
  assert.equal(settled.status, 'settled');
  assert.equal(settled.actualCostMicros, 500);
  assert.equal(settled.releasedCostMicros, 200);
  const duplicate = await settle(1, 600);
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.actualCostMicros, 500);

  const [left, right] = await Promise.all([reserve(2, 300), reserve(3, 300)]);
  assert.deepEqual([left.status, right.status].sort(), ['approval-required', 'reserved']);
  const raceWinner = left.status === 'reserved' ? { ...left, stepNumber: 2 } : { ...right, stepNumber: 3 };
  const raceLoser = left.status === 'approval-required' ? left : right;
  assert.equal(raceWinner.warning, true);
  assert.deepEqual(raceWinner.warnings.map(({ scope }) => scope), ['task']);
  assert.equal(raceLoser.requiredIncreaseMicros, 100);

  const racedRetry = await reserve(raceWinner.stepNumber, 300);
  assert.equal(racedRetry.status, 'reserved');
  assert.equal(racedRetry.duplicate, true);
  const racedSettlement = await settle(raceWinner.stepNumber, 250);
  assert.equal(racedSettlement.releasedCostMicros, 50);

  const failed = await reserve(4, 200);
  assert.equal(failed.status, 'reserved');
  const failedSettlement = await settle(4, 50, 'failed');
  assert.equal(failedSettlement.releasedCostMicros, 150);

  const blocked = await reserve(5, 300);
  assert.equal(blocked.status, 'approval-required');
  assert.equal(blocked.requiredIncreaseMicros, 100);
  const refusal = await store.recordTaskBudgetDecision({
    jiraKey, run: run.run, stepNumber: 5, actor: 'U123456', action: 'refuse-increase',
    increaseMicros: 100, reason: 'No more budget', decisionId: `refuse-${jiraKey}`, budget,
  });
  assert.equal(refusal.duplicate, false);
  const stillBlocked = await reserve(5, 300);
  assert.equal(stillBlocked.status, 'approval-required');

  const approval = await store.recordTaskBudgetDecision({
    jiraKey, run: run.run, stepNumber: 5, actor: 'U123456', action: 'approve-increase',
    increaseMicros: 100, decisionId: `approve-${jiraKey}`, budget,
  });
  assert.equal(approval.duplicate, false);
  const approved = await reserve(5, 300);
  assert.equal(approved.status, 'reserved');
  assert.equal(approved.duplicate, false);

  const balance = await store.readTaskBudget(jiraKey);
  assert.equal(balance.task.ceilingMicros, 1_000);
  assert.equal(balance.task.approvedIncreaseMicros, 100);
  assert.equal(balance.task.effectiveCeilingMicros, 1_100);
  assert.equal(balance.task.spentMicros, 800);
  assert.equal(balance.task.reservedMicros, 300);
  assert.equal(balance.task.committedMicros, 1_100);
  assert.equal(balance.task.warning, true);
  assert.equal(balance.decisions.length, 2);
  assert.equal(balance.decisions[0].action, 'refuse-increase');
  assert.equal(balance.decisions[1].action, 'approve-increase');
  assert.ok(balance.warnings.some(({ scope, committedMicros }) => scope === 'task' && committedMicros === 800));

  const parentKey = `PARENT-${suffix}`;
  const parentRun = { ...run, jiraKey: parentKey };
  const parent = await store.reserveStep({
    run: parentRun, stepNumber: 1, step: 'implement', estimatedCostMicros: 6_000,
    budget: { ...budget, taskCeilingMicros: 10_000 },
  });
  assert.equal(parent.status, 'blocked');
  assert.equal(parent.blockedScope, 'project');

  const globalKey = `GLOBAL-${suffix}`;
  const globalBlocked = await store.reserveStep({
    run: { ...run, jiraKey: globalKey }, stepNumber: 1, step: 'implement', estimatedCostMicros: 11_000,
    budget: {
      globalAccountId: `global:hard-test-${suffix}`, globalCeilingMicros: 10_000,
      projectAccountId: `project:hard-test-${suffix}`, projectCeilingMicros: 20_000,
      taskCeilingMicros: 20_000,
    },
  });
  assert.equal(globalBlocked.status, 'blocked');
  assert.equal(globalBlocked.blockedScope, 'global');

  const reopenedKey = `REOPEN-${suffix}`;
  const customBudget = { ...budget, taskCeilingMicros: 1_500 };
  const customFirst = await store.reserveStep({
    run: { ...run, jiraKey: reopenedKey }, stepNumber: 1, step: 'intake', estimatedCostMicros: 100, budget: customBudget,
  });
  assert.equal(customFirst.status, 'reserved');
  const reopenedWithoutOverride = await store.reserveStep({
    run: { ...run, jiraKey: reopenedKey, run: 2, executionId: randomUUID() },
    stepNumber: 1, step: 'intake', estimatedCostMicros: 100,
    budget: {
      globalAccountId: budget.globalAccountId,
      projectAccountId: budget.projectAccountId,
    },
  });
  assert.equal(reopenedWithoutOverride.status, 'reserved');
  await assert.rejects(store.reserveStep({
    run: { ...run, jiraKey: reopenedKey, run: 3, executionId: randomUUID() },
    stepNumber: 1, step: 'intake', estimatedCostMicros: 100,
    budget: { ...customBudget, taskCeilingMicros: 2_000 },
  }), /different scope, parent, or ceiling/);

  const declaredKey = `DECLARE-${suffix}`;
  const declaredRun = { ...run, jiraKey: declaredKey, executionId: randomUUID() };
  const declared = await store.reserveStep({
    run: declaredRun, stepNumber: 1, step: 'intake', estimatedCostMicros: 100, reservedCostMicros: 200, budget,
  });
  assert.equal(declared.status, 'reserved');
  assert.equal(declared.reservation.estimatedCostMicros, 100);
  assert.equal(declared.reservation.reservedCostMicros, 200);
  const declaredSettlement = await store.settleStep({
    run: declaredRun, stepNumber: 1, step: 'intake', actualCostMicros: 200, terminalOutcome: 'succeeded',
  });
  assert.equal(declaredSettlement.releasedCostMicros, 0);
  assert.equal(declaredSettlement.reservation.estimatedCostMicros, 100);
  assert.equal(declaredSettlement.reservation.reservedCostMicros, 200);
  assert.equal(declaredSettlement.reservation.actualCostMicros, 200);
  await assert.rejects(store.reserveStep({
    run: { ...declaredRun, jiraKey: `UNDER-${suffix}` }, stepNumber: 1, step: 'intake',
    estimatedCostMicros: 100, reservedCostMicros: 99, budget,
  }), /reservedCostMicros must cover estimatedCostMicros/);

  const cancelledKey = `CANCELLED-${suffix}`;
  const cancelledExecution = randomUUID();
  await pool.query(
    `INSERT INTO run_cancellations (jira_key, run, workflow_id, execution_id, actor, scope)
     VALUES ($1, 1, $2, $3, 'operator@example.com', 'run')`,
    [cancelledKey, `lead/${cancelledKey}/1`, cancelledExecution],
  );
  const cancelledReservation = await store.reserveStep({
    run: { ...run, jiraKey: cancelledKey, executionId: cancelledExecution },
    stepNumber: 1, step: 'intake', estimatedCostMicros: 100, budget,
  });
  assert.equal(cancelledReservation.status, 'cancelled');
  const cancelledRows = await pool.query(
    'SELECT count(*) FROM step_budget_reservations WHERE jira_key = $1 AND run = 1', [cancelledKey],
  );
  assert.equal(cancelledRows.rows[0].count, '0');

  for (let round = 0; round < 10; round += 1) {
    const concurrentTasks = await Promise.all(['A', 'B'].map((letter) => store.reserveStep({
      run: { ...run, jiraKey: `CONCURRENT-${suffix}-${round}-${letter}`, executionId: randomUUID() },
      stepNumber: 1, step: 'intake', estimatedCostMicros: 1, budget,
    })));
    assert.ok(concurrentTasks.every(({ status }) => status === 'reserved'));
  }

  console.log(`PostgreSQL budget ledger verified for ${jiraKey}: race, retry, duplicate settlement, warning, refusal, approval and concurrent Tasks`);
} finally {
  await pool.end();
}
