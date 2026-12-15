import assert from 'node:assert/strict';
import { test } from 'node:test';

const run = {
  jiraKey: 'SUB-1',
  run: 1,
  workflowId: 'lead/SUB-1/1',
  executionId: '11111111-1111-4111-8111-111111111111',
};

const childIdentity = {
  workflowId: 'lead/SUB-1/1/subagent/1-a',
  executionId: '22222222-2222-4222-8222-222222222222',
};

test('three independent subtasks form one parallel group with bounded positive budget allocations', async () => {
  const { buildSubagentExecutionSchedule, groupSubtasks } = await import('../dist/subagent-execution.js');
  const schedule = buildSubagentExecutionSchedule([
    { id: 'alpha', files: ['src/alpha.ts'] },
    { id: 'beta', files: ['src/beta.ts'] },
    { id: 'gamma', files: ['src/gamma.ts'] },
  ], 120_000, false);

  assert.deepEqual(groupSubtasks(schedule).map((group) => group.map(({ id }) => id)), [['alpha', 'beta', 'gamma']]);
  assert.equal(schedule.parentBudgetMicros, 120_000);
  assert.equal(schedule.totalEstimatedCostMicros, 120_000);
  assert.equal(schedule.items.reduce((sum, item) => sum + item.estimatedCostMicros, 0), 120_000);
  assert.ok(schedule.items.every((item) => item.estimatedCostMicros > 0));
  assert.ok(schedule.items.every((item) => item.requiresReview === false));
});

test('dependency and overlapping writes are serialized into later groups', async () => {
  const { buildSubagentExecutionSchedule, groupSubtasks, subtasksOverlap } = await import('../dist/subagent-execution.js');
  const sharedFile = { id: 'shared-file', files: ['src/shared/state.ts'] };
  const sharedModule = { id: 'shared-module', module: 'src/shared' };
  const containedFile = { id: 'contained-file', files: ['src/shared/nested.ts'] };
  assert.equal(subtasksOverlap(sharedFile, sharedFile), true);
  assert.equal(subtasksOverlap(sharedModule, containedFile), true);
  assert.equal(subtasksOverlap({ id: 'left', module: 'src/payments' }, { id: 'right', module: 'src/payments/webhooks' }), true);
  assert.equal(subtasksOverlap({ id: 'left', files: ['src/a.ts'] }, { id: 'right', files: ['src/b.ts'] }), false);

  const schedule = buildSubagentExecutionSchedule([
    { id: 'base', files: ['src/shared/state.ts'] },
    { id: 'overlap', files: ['src/shared/state.ts'] },
    { id: 'dependent', files: ['src/other.ts'], dependsOn: ['base'] },
    { id: 'parallel', files: ['src/parallel.ts'] },
  ], 80_000, true);
  const groups = groupSubtasks(schedule).map((group) => group.map(({ id }) => id));

  assert.equal(groups.findIndex((group) => group.includes('overlap')) > groups.findIndex((group) => group.includes('base')), true);
  assert.equal(groups.findIndex((group) => group.includes('dependent')) > groups.findIndex((group) => group.includes('base')), true);
  assert.deepEqual(groups[0].sort(), ['base', 'parallel']);
  assert.ok(schedule.items.every((item) => item.requiresReview));
  assert.ok(schedule.serializationReasons.some((reason) => /overlap/i.test(reason)));
  assert.ok(schedule.serializationReasons.some((reason) => /dependent|depends/i.test(reason)));
});

test('invalid plans, dependency cycles and unusable parent budgets are rejected', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  assert.throws(() => buildSubagentExecutionSchedule([], 10, false), /at least one/i);
  assert.throws(() => buildSubagentExecutionSchedule([
    { id: 'a', files: ['src/a.ts'], dependsOn: ['b'] },
    { id: 'b', files: ['src/b.ts'], dependsOn: ['a'] },
  ], 10, false), /cycle/i);
  assert.throws(() => buildSubagentExecutionSchedule([
    { id: 'a', files: ['src/a.ts'], dependsOn: ['missing'] },
  ], 10, false), /unknown dependency/i);
  assert.throws(() => buildSubagentExecutionSchedule([
    { id: 'same', files: ['src/a.ts'] },
    { id: 'same', files: ['src/b.ts'] },
  ], 10, false), /unique/i);
  assert.throws(() => buildSubagentExecutionSchedule([{ id: 'a', files: ['src/a.ts'] }], 0, false), /positive/i);
});

test('in-memory evidence store records independent retry attempts and returns immutable copies', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const store = inMemorySubagentExecutionStore();
  const schedule = buildSubagentExecutionSchedule([
    { id: 'a', files: ['src/a.ts'] },
    { id: 'b', files: ['src/b.ts'] },
  ], 60_000, false);

  const created = await store.startRun(run, {
    mode: 'subagent-driven',
    reasons: ['Plan has 2 independent subtasks'],
    schedule,
  });
  assert.equal(created.status, 'running');
  assert.equal(created.children.length, 2);
  assert.deepEqual(created.children.map(({ status }) => status), ['pending', 'pending']);

  const repeated = await store.startRun(run, {
    mode: 'subagent-driven',
    reasons: ['Plan has 2 independent subtasks'],
    schedule,
  });
  assert.equal(repeated.children.length, 2);

  await store.markChildStarted(run, 'a', childIdentity, 1);
  await store.markChildStarted(run, 'a', childIdentity, 2);
  await store.finishChildImplementation(run, 'a', {
    status: 'implemented',
    actualCostMicros: schedule.items[0].estimatedCostMicros,
    detail: 'Simulated child implementation completed',
  });
  await store.markChildStarted(run, 'b', {
    workflowId: 'lead/SUB-1/1/subagent/2-b',
    executionId: '33333333-3333-4333-8333-333333333333',
  }, 1);
  await store.finishChildImplementation(run, 'b', {
    status: 'implemented',
    actualCostMicros: schedule.items[1].estimatedCostMicros,
    detail: 'Simulated child implementation completed',
  });
  await store.finishRun(run, 'succeeded', 'All children succeeded');
  const record = await store.readRun(run);
  assert.equal(record.status, 'succeeded');
  assert.equal(record.children.find(({ subtaskId }) => subtaskId === 'a').attemptCount, 2);
  assert.equal(record.children.find(({ subtaskId }) => subtaskId === 'b').attemptCount, 1);
  assert.equal(record.children.every(({ status }) => status === 'succeeded'), true);
  assert.equal(record.children.reduce((sum, child) => sum + child.actualCostMicros, 0), schedule.parentBudgetMicros);

  record.children[0].status = 'corrupted';
  const fresh = await store.readRun(run);
  assert.equal(fresh.children[0].status, 'succeeded');
});
