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
  assert.equal(subtasksOverlap({ id: 'dot-module', module: './src/shared' }, { id: 'module-file', files: ['src/shared/nested.ts'] }), true);
  assert.equal(subtasksOverlap({ id: 'backslash-module', module: 'src\\shared' }, { id: 'backslash-file', files: ['src/shared/nested.ts'] }), true);

  assert.equal(buildSubagentExecutionSchedule([
    { id: 'dot-module', module: './src/shared' },
  ], 10_000, false).items[0].writeKeys[0], 'module:src/shared');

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

test('read-only separate-context research can run without write keys', async () => {
  const { buildSubagentExecutionSchedule, validateSubagentSchedule } = await import('../dist/subagent-execution.js');
  const schedule = buildSubagentExecutionSchedule([
    { id: 'research', needsSeparateContext: true },
    { id: 'implement', files: ['src/feature.ts'], dependsOn: ['research'] },
  ], 20_000, false);
  assert.deepEqual(schedule.items.find(({ id }) => id === 'research').writeKeys, []);
  assert.equal(schedule.items.find(({ id }) => id === 'research').group, 0);
  assert.equal(schedule.items.find(({ id }) => id === 'implement').group, 1);
  assert.doesNotThrow(() => validateSubagentSchedule(schedule));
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

test('evidence stores reject schedules whose totals or item identities are inconsistent', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const store = inMemorySubagentExecutionStore();
  const schedule = buildSubagentExecutionSchedule([
    { id: 'a', files: ['src/a.ts'] },
    { id: 'b', files: ['src/b.ts'] },
  ], 60_000, false);
  const tamperedTotal = { ...schedule, totalEstimatedCostMicros: schedule.totalEstimatedCostMicros - 1 };
  await assert.rejects(() => store.startRun(run, {
    mode: 'subagent-driven',
    reasons: ['Plan has 2 independent subtasks'],
    schedule: tamperedTotal,
  }), /does not match/i);

  const tamperedOrdinals = {
    ...schedule,
    items: schedule.items.map((item) => ({ ...item, ordinal: 1 })),
  };
  await assert.rejects(() => store.startRun(run, {
    mode: 'subagent-driven',
    reasons: ['Plan has 2 independent subtasks'],
    schedule: tamperedOrdinals,
  }), /ordinal/i);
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

test('cancelling a running execution finalizes incomplete parent and child evidence idempotently', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const store = inMemorySubagentExecutionStore();
  const schedule = buildSubagentExecutionSchedule([
    { id: 'active', files: ['src/a.ts'] },
    { id: 'queued', files: ['src/b.ts'], dependsOn: ['active'] },
  ], 20_000, false);
  await store.startRun(run, { mode: 'subagent-driven', reasons: ['independent subtasks'], schedule });
  await store.markChildStarted(run, 'active', childIdentity, 1);

  const cancelled = await store.cancelRun(run, 'Run cancelled during implement');
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.detail, 'Run cancelled during implement');
  assert.equal(cancelled.children.find(({ subtaskId }) => subtaskId === 'active').status, 'failed');
  assert.equal(cancelled.children.find(({ subtaskId }) => subtaskId === 'queued').status, 'failed');
  assert.equal(cancelled.children.every(({ detail }) => detail === 'Run cancelled during implement'), true);

  const repeated = await store.cancelRun(run, 'Run cancelled during implement');
  assert.equal(repeated.status, 'failed');
  await assert.rejects(
    store.finishChildImplementation(run, 'active', {
      status: 'implemented', actualCostMicros: 1, detail: 'late completion',
    }),
    /already failed/,
  );
});

test('subagent child implementation retries independently and leaves sibling children untouched', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const { createSubagentExecutionActivityLogic } = await import('../dist/subagent-execution-activities.js');
  const store = inMemorySubagentExecutionStore();
  const timeline = [];
  const logic = createSubagentExecutionActivityLogic(store, {
    async recordImplementStarted() { timeline.push('started'); },
    async recordImplementOutcome(runKey, index, outcome, detail) { timeline.push(`${outcome}:${detail}`); },
  });
  const schedule = buildSubagentExecutionSchedule([
    { id: 'retry-child', files: ['src/retry.ts'] },
    { id: 'sibling', files: ['src/sibling.ts'] },
  ], 60_000, false);
  const produced = {
    record: { plan: { subtasks: schedule.items.map(({ id, files, dependsOn, needsSeparateContext }) => ({ id, files, dependsOn, needsSeparateContext })) } },
    reassessment: { mode: 'subagent-driven', reasons: ['three independent subtasks'] },
  };
  await logic.prepareSubagentExecution(run, 5, produced, schedule.parentBudgetMicros, false);

  const retryItem = schedule.items.find(({ id }) => id === 'retry-child');
  await assert.rejects(
    logic.executeSubagentChild(run, retryItem, childIdentity, true, 1),
    /transient/i,
  );
  const result = await logic.executeSubagentChild(run, retryItem, childIdentity, true, 2);
  assert.equal(result.status, 'implemented');

  const record = await store.readRun(run);
  const retryChild = record.children.find(({ subtaskId }) => subtaskId === 'retry-child');
  const sibling = record.children.find(({ subtaskId }) => subtaskId === 'sibling');
  assert.equal(retryChild.attemptCount, 2);
  assert.equal(retryChild.status, 'succeeded');
  assert.equal(sibling.status, 'pending');
  assert.equal(sibling.attemptCount, 0);
});

test('subagent child review retries are idempotent for approved and rejected outcomes', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const { createSubagentExecutionActivityLogic } = await import('../dist/subagent-execution-activities.js');
  const store = inMemorySubagentExecutionStore();
  const logic = createSubagentExecutionActivityLogic(store, {
    async recordImplementStarted() {},
    async recordImplementOutcome() {},
  });
  const schedule = buildSubagentExecutionSchedule([{ id: 'reviewed', files: ['src/reviewed.ts'] }], 20_000, true);
  const item = schedule.items[0];
  await store.startRun(run, { mode: 'subagent-driven', reasons: ['risk-labelled'], schedule });
  await store.markChildStarted(run, item.id, childIdentity, 1);
  await store.finishChildImplementation(run, item.id, {
    status: 'implemented',
    actualCostMicros: item.estimatedCostMicros,
    detail: 'Simulated child implementation completed',
  });
  await store.finishChildReview(run, item.id, { status: 'rejected', detail: 'Rejected child output' });
  const repeated = await logic.reviewSubagentChild(run, item);
  assert.equal(repeated.status, 'rejected');
});

test('risky child review evidence remains bounded for large write scopes', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const { createSubagentExecutionActivityLogic } = await import('../dist/subagent-execution-activities.js');
  const store = inMemorySubagentExecutionStore();
  const logic = createSubagentExecutionActivityLogic(store, {
    async recordImplementStarted() {},
    async recordImplementOutcome() {},
  });
  const files = Array.from({ length: 8 }, (_, index) => `src/${'long-scope'.repeat(24)}-${index}.ts`);
  const schedule = buildSubagentExecutionSchedule([{ id: 'wide-review', files }], 20_000, true);
  const item = schedule.items[0];
  await store.startRun(run, { mode: 'subagent-driven', reasons: ['risk-labelled'], schedule });
  await store.markChildStarted(run, item.id, childIdentity, 1);
  await store.finishChildImplementation(run, item.id, {
    status: 'implemented',
    actualCostMicros: item.estimatedCostMicros,
    detail: 'Simulated child implementation completed',
  });
  const review = await logic.reviewSubagentChild(run, item);
  assert.equal(review.status, 'approved');
  assert.ok(review.detail.length <= 2000);
});

test('risk-labelled subagent children require individual review before success', async () => {
  const { buildSubagentExecutionSchedule } = await import('../dist/subagent-execution.js');
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const { createSubagentExecutionActivityLogic } = await import('../dist/subagent-execution-activities.js');
  const store = inMemorySubagentExecutionStore();
  const logic = createSubagentExecutionActivityLogic(store, {
    async recordImplementStarted() {},
    async recordImplementOutcome() {},
  });
  const schedule = buildSubagentExecutionSchedule([
    { id: 'risky-a', files: ['src/a.ts'] },
    { id: 'risky-b', files: ['src/b.ts'] },
  ], 60_000, true);
  const produced = {
    record: { plan: { subtasks: schedule.items.map(({ id, files, dependsOn, needsSeparateContext }) => ({ id, files, dependsOn, needsSeparateContext })) } },
    reassessment: { mode: 'subagent-driven', reasons: ['Task is risk-labelled'] },
  };
  await logic.prepareSubagentExecution(run, 5, produced, schedule.parentBudgetMicros, true);

  for (const [index, item] of schedule.items.entries()) {
    await logic.executeSubagentChild(run, item, {
      workflowId: `lead/SUB-1/1/subagent/${index + 1}-${item.id}`,
      executionId: `44444444-4444-4444-8444-${String(index + 1).padStart(12, '0')}`,
    }, false, 1);
    const beforeReview = await store.readChild(run, item.id);
    assert.equal(beforeReview.status, 'implemented');
    assert.equal(beforeReview.reviewStatus, 'pending');
    const review = await logic.reviewSubagentChild(run, item);
    assert.equal(review.status, 'approved');
  }

  const finished = await logic.finishSubagentExecution(run, 5);
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.children.every(({ reviewStatus }) => reviewStatus === 'approved'), true);
  assert.equal(finished.children.every(({ status }) => status === 'succeeded'), true);
});
