import assert from 'node:assert/strict';
import { test } from 'node:test';

function enqueueInput(overrides) {
  return {
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'medium',
    readyAt: '2026-12-15T10:00:00.000Z',
    plannedFiles: ['src/payments/ledger.ts'],
    planRevision: 'plan-1',
    payload: { dispatch: { type: 'simulated' } },
    ...overrides,
  };
}

test('orders ready work by Jira priority and age while serializing overlapping planner modules', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });

  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-1', priority: 'high', readyAt: '2026-12-15T10:05:00.000Z',
    plannedFiles: ['src/payments/ledger.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-2', priority: 'high', readyAt: '2026-12-15T10:01:00.000Z',
    plannedFiles: ['src/payments/refunds/refund.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'BETA-1', projectKey: 'BETA', priority: 'medium', readyAt: '2026-12-15T09:00:00.000Z',
    plannedFiles: ['src/reporting/report.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-3', priority: 'low', readyAt: '2026-12-15T08:00:00.000Z',
    plannedFiles: ['src/reporting/report.ts'],
  }));

  const leased = await store.leaseEligible({ now: new Date('2026-12-15T12:00:00.000Z'), batchSize: 10 });

  assert.deepEqual(leased.map(({ jiraKey }) => jiraKey), ['ALPHA-2', 'BETA-1']);
  const waiting = (await store.listTasks()).filter(({ status }) => status === 'queued').map(({ jiraKey }) => jiraKey).sort();
  assert.deepEqual(waiting, ['ALPHA-1', 'ALPHA-3']);
});

test('re-evaluates module eligibility when the planner file list changes', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.configureLimit({ scope: 'project', key: 'ALPHA', limit: 2, actor: 'planner-test' });
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-1', priority: 'high', plannedFiles: ['src/payments/ledger.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-2', priority: 'medium', plannedFiles: ['src/payments/refunds/refund.ts'],
  }));

  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-1']);
  assert.deepEqual(await store.leaseEligible(), []);

  await store.updatePlan({ jiraKey: 'ALPHA-2', run: 1 }, {
    plannedFiles: ['src/reporting/report.ts'],
    planRevision: 'plan-2',
  });

  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-2']);
});
