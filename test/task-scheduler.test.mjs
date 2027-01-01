import assert from 'node:assert/strict';
import { test } from 'node:test';

function enqueueInput(overrides) {
  const input = {
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'medium',
    readyAt: '2026-12-15T10:00:00.000Z',
    plannedFiles: ['src/payments/ledger.ts'],
    planRevision: 'plan-1',
    payload: { dispatch: { type: 'simulated', input: { jiraKey: 'ALPHA-1', run: 1 } } },
    ...overrides,
  };
  return input;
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
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-4', priority: 'highest', readyAt: '2026-12-15T13:00:00.000Z',
    plannedFiles: ['src/notifications/email.ts'],
  }));

  const leased = await store.leaseEligible({ now: new Date('2026-12-15T12:00:00.000Z'), batchSize: 10 });

  assert.deepEqual(leased.map(({ jiraKey }) => jiraKey), ['ALPHA-2', 'BETA-1']);
  const waiting = (await store.listTasks()).filter(({ status }) => status === 'queued').map(({ jiraKey }) => jiraKey).sort();
  assert.deepEqual(waiting, ['ALPHA-1', 'ALPHA-3', 'ALPHA-4']);
});

test('orders equal-priority ready work by queue age', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  let now = new Date('2026-12-15T12:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  await store.configureLimit({ scope: 'project', limit: 2, actor: 'scheduler-test' });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-2', priority: 'medium', plannedFiles: ['src/reporting/report.ts'] }));
  now = new Date('2026-12-15T12:01:00.000Z');
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', priority: 'medium', plannedFiles: ['src/payments/ledger.ts'] }));

  const leased = await store.leaseEligible({ now });
  assert.deepEqual(leased.map(({ jiraKey }) => jiraKey), ['ALPHA-2', 'ALPHA-1']);
});

test('serializes a shared module across projects while independent work proceeds', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', priority: 'high', plannedFiles: ['src/shared/service.ts'] }));
  await store.enqueue(enqueueInput({
    jiraKey: 'BETA-1', projectKey: 'BETA', priority: 'high', plannedFiles: ['src/shared/client.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'GAMMA-1', projectKey: 'GAMMA', priority: 'medium', plannedFiles: ['src/independent/worker.ts'],
  }));

  const leased = await store.leaseEligible({ now: new Date('2026-12-15T12:00:00.000Z'), batchSize: 3 });
  assert.deepEqual(leased.map(({ jiraKey }) => jiraKey), ['ALPHA-1', 'GAMMA-1']);
  assert.equal((await store.readTask({ jiraKey: 'BETA-1', run: 1 })).status, 'queued');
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
    payload: {
      dispatch: {
        type: 'simulated',
        input: { jiraKey: 'ALPHA-2', run: 1, task: { affectedPaths: ['src/reporting/report.ts'] } },
      },
    },
  });

  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-2']);
});

test('waits for Jira blockers and uses scheduler completion to re-evaluate eligibility', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore();
  await store.configureLimit({ scope: 'global', limit: 2, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'project', limit: 2, actor: 'scheduler-test' });
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-1', priority: 'highest', blockedBy: ['BETA-1'],
    plannedFiles: ['src/payments/ledger.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'BETA-1', projectKey: 'BETA', priority: 'low',
    plannedFiles: ['src/reporting/report.ts'],
  }));

  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['BETA-1']);
  assert.deepEqual(await store.leaseEligible(), []);

  const lease = (await store.readTask({ jiraKey: 'BETA-1', run: 1 })).leaseToken;
  assert.equal(await store.markStarted({ jiraKey: 'BETA-1', run: 1 }, lease, 'execution-beta'), true);
  await store.finish({ jiraKey: 'BETA-1', run: 1 }, 'completed');

  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-1']);
});

test('stale Jira blocker updates do not overwrite a newer status', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', blockedBy: ['BETA-1'] }));
  await store.recordJiraBlocker('BETA-1', 'done', 'jira-webhook', new Date('2026-12-15T12:05:00.000Z'));
  await store.recordJiraBlocker('BETA-1', 'blocked', 'jira-webhook', new Date('2026-12-15T12:04:00.000Z'));
  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-1']);

  const current = (await store.readTask({ jiraKey: 'ALPHA-1', run: 1 }));
  await store.finishLease(current, current.leaseToken, 'completed');
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-2', blockedBy: ['BETA-1'] }));
  await store.recordJiraBlocker('BETA-1', 'blocked', 'jira-webhook', new Date('2026-12-15T12:06:00.000Z'));
  assert.deepEqual(await store.leaseEligible(), []);
});

test('a stale Ready transition is preserved as transition evidence without overwriting the newer blocker state', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.recordJiraBlocker('BETA-1', 'ready', 'jira-webhook', new Date('2026-12-15T12:05:00.000Z'));
  await store.recordJiraBlocker('BETA-1', 'ready', 'jira-webhook', new Date('2026-12-15T12:04:00.000Z'), 'ready');
  const blockerEvents = (await store.events()).filter(({ event }) => event === 'jira-blocker-updated');
  assert.equal(blockerEvents.length, 2);
  assert.equal(blockerEvents[1].detail.transitionedTo, 'ready');
  assert.equal(blockerEvents[1].detail.occurredAt, '2026-12-15T12:04:00.000Z');
});


test('failure and cancellation release capacity exactly once and expose queue-time calibration metrics', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.configureLimit({ scope: 'global', limit: 2, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'project', limit: 2, actor: 'scheduler-test' });
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-1', priority: 'high', plannedFiles: ['src/payments/ledger.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-2', priority: 'medium', plannedFiles: ['src/reporting/report.ts'],
  }));
  await store.enqueue(enqueueInput({
    jiraKey: 'ALPHA-3', priority: 'low', plannedFiles: ['src/notifications/email.ts'],
  }));

  const firstLeases = await store.leaseEligible();
  assert.deepEqual(firstLeases.map(({ jiraKey }) => jiraKey), ['ALPHA-1', 'ALPHA-2']);
  assert.deepEqual(await store.leaseEligible(), []);
  for (const lease of firstLeases) {
    assert.equal(await store.markStarted(lease, lease.leaseToken, `execution-${lease.jiraKey}`,
      new Date('2026-12-15T12:05:00.000Z')), true);
  }

  const failed = await store.finish({ jiraKey: 'ALPHA-1', run: 1 }, 'failed', 'implementation failed');
  assert.equal(failed.capacityReleased, true);
  const failedAgain = await store.finish({ jiraKey: 'ALPHA-1', run: 1 }, 'failed', 'retry after uncertain response');
  assert.equal(failedAgain.duplicate, true);
  assert.equal(failedAgain.capacityReleased, false);

  const replacement = await store.leaseEligible();
  assert.deepEqual(replacement.map(({ jiraKey }) => jiraKey), ['ALPHA-3']);
  assert.equal(await store.markStarted(replacement[0], replacement[0].leaseToken, 'execution-ALPHA-3'), true);
  const cancelled = await store.finish({ jiraKey: 'ALPHA-2', run: 1 }, 'cancelled', 'human cancelled');
  assert.equal(cancelled.capacityReleased, true);
  await store.finish({ jiraKey: 'ALPHA-2', run: 1 }, 'cancelled', 'duplicate cancellation');

  const releaseEvents = (await store.events()).filter(({ event }) => event === 'capacity-released');
  assert.equal(releaseEvents.length, 2);
  assert.deepEqual(releaseEvents.map(({ jiraKey }) => jiraKey).sort(), ['ALPHA-1', 'ALPHA-2']);

  const metrics = await store.metrics();
  assert.equal(metrics.startedCount, 3);
  assert.deepEqual(metrics.queueTimesMs, [300000, 300000, 0]);
  assert.equal(metrics.averageQueueTimeMs, 200000);
  assert.equal(metrics.oldestQueueTimeMs, 300000);
});

test('permanent dispatch failure finishes the lease and frees capacity exactly once', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  const { SchedulerPermanentDispatchError } = await import('../dist/task-scheduler.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', priority: 'high' }));
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-2', priority: 'low', plannedFiles: ['src/reporting/report.ts'] }));

  const first = await evaluateSchedulerTasks(store, async () => {
    throw new SchedulerPermanentDispatchError('existing Lead does not own this lease');
  }, { batchSize: 1 });
  assert.equal(first.dispatchErrors.length, 1);
  assert.equal((await store.readTask({ jiraKey: 'ALPHA-1', run: 1 })).status, 'failed');
  assert.equal((await store.events({ jiraKey: 'ALPHA-1', run: 1 })).filter(({ event }) => event === 'capacity-released').length, 1);

  const second = await evaluateSchedulerTasks(store, async () => 'execution-alpha-2', { batchSize: 1 });
  assert.deepEqual(second.started.map(({ jiraKey }) => jiraKey), ['ALPHA-2']);
});

test('a stale lease cannot release capacity owned by a newer lease', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  let now = new Date('2026-12-15T12:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', plannedFiles: ['src/payments/ledger.ts'] }));

  const stale = (await store.leaseEligible({ leaseMs: 1000 }))[0];
  now = new Date('2026-12-15T12:00:02.000Z');
  const current = (await store.leaseEligible({ leaseMs: 1000 }))[0];
  assert.notEqual(stale.leaseToken, current.leaseToken);

  assert.equal(await store.finishLease(stale, stale.leaseToken, 'failed', 'stale workflow'), 'stale');
  assert.equal((await store.readTask(stale)).status, 'leased');
  assert.equal(await store.finishLease(current, current.leaseToken, 'cancelled', 'current workflow'), 'finished');
  assert.equal((await store.events()).filter(({ event }) => event === 'capacity-released').length, 1);
});

test('project and module concurrency limits are configurable', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore();
  await store.configureLimit({ scope: 'global', limit: 3, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'project', key: 'ALPHA', limit: 3, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'module', key: 'src/payments', limit: 2, actor: 'scheduler-test' });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', priority: 'high', plannedFiles: ['src/payments/ledger.ts'] }));
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-2', priority: 'medium', plannedFiles: ['src/payments/refunds/refund.ts'] }));
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-3', priority: 'low', plannedFiles: ['src/reporting/report.ts'] }));

  const leased = await store.leaseEligible();
  assert.deepEqual(leased.map(({ jiraKey }) => jiraKey), ['ALPHA-1', 'ALPHA-2', 'ALPHA-3']);
  const config = await store.readConfig();
  assert.equal(config.find(({ scope, key }) => scope === 'project' && key === 'ALPHA')?.limit, 3);
  assert.equal(config.find(({ scope, key }) => scope === 'module' && key === 'src/payments')?.limit, 2);
});

test('active sibling tasks count toward an occupied parent module limit', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore();
  await store.configureLimit({ scope: 'global', limit: 4, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'project', key: 'ALPHA', limit: 4, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'module', key: 'src/payments', limit: 2, actor: 'scheduler-test' });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', priority: 'highest', plannedFiles: ['src/payments/root.ts'] }));
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-2', priority: 'high', plannedFiles: ['src/payments/a/one.ts'] }));
  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-1', 'ALPHA-2']);

  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-3', priority: 'medium', plannedFiles: ['src/payments/b/two.ts'] }));
  assert.deepEqual(await store.leaseEligible(), []);
});

test('child module limits cannot oversubscribe an overlapping parent module', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T12:00:00.000Z') });
  await store.configureLimit({ scope: 'global', limit: 3, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'project', limit: 3, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'module', key: 'src', limit: 1, actor: 'scheduler-test' });
  await store.configureLimit({ scope: 'module', key: 'src/api', limit: 2, actor: 'scheduler-test' });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1', priority: 'high', plannedFiles: ['src/worker.ts'] }));
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-2', priority: 'medium', plannedFiles: ['src/api/one.ts'] }));
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-3', priority: 'low', plannedFiles: ['src/api/two.ts'] }));

  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-1']);
  await store.finish({ jiraKey: 'ALPHA-1', run: 1 }, 'completed');
  assert.deepEqual((await store.leaseEligible()).map(({ jiraKey }) => jiraKey), ['ALPHA-2', 'ALPHA-3']);
});

test('HTTP scheduler API enqueues, dispatches, finishes and reports calibration state', async (t) => {
  const { default: Fastify } = await import('fastify');
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { registerTaskScheduler } = await import('../dist/task-scheduler-api.js');
  const app = Fastify();
  t.after(() => app.close());
  let now = new Date('2026-12-15T12:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  const dispatched = [];
  let executionState = 'active';
  await app.register(registerTaskScheduler, {
    store,
    allowSimulatedWrites: true,
    async dispatch(task) {
      dispatched.push(task.jiraKey);
      return `execution-${task.jiraKey}`;
    },
    async executionProbe() { return executionState; },
  });

  const enqueue = await app.inject({
    method: 'POST',
    url: '/scheduler/tasks',
    payload: enqueueInput({
      jiraKey: 'ALPHA-1', priority: 'high', readyAt: '2026-12-15T11:55:00.000Z',
      plannedFiles: ['src/payments/ledger.ts'], payload: { dispatch: { type: 'simulated', input: { jiraKey: 'ALPHA-1', run: 1 } } },
    }),
  });
  assert.equal(enqueue.statusCode, 202, enqueue.body);
  assert.equal(enqueue.json().created, true);

  now = new Date('2026-12-15T12:05:00.000Z');
  const evaluate = await app.inject({ method: 'POST', url: '/scheduler/evaluate', payload: { batchSize: 1 } });
  assert.equal(evaluate.statusCode, 202, evaluate.body);
  assert.deepEqual(evaluate.json().started.map(({ jiraKey }) => jiraKey), ['ALPHA-1']);
  assert.deepEqual(dispatched, ['ALPHA-1']);
  assert.equal((await store.readTask({ jiraKey: 'ALPHA-1', run: 1 })).status, 'running');

  const activeFinish = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-1/1/finish',
    payload: { outcome: 'failed', reason: 'premature operator finish' },
  });
  assert.equal(activeFinish.statusCode, 409);
  assert.equal((await store.readTask({ jiraKey: 'ALPHA-1', run: 1 })).status, 'running');
  executionState = 'terminal';

  const finish = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-1/1/finish',
    payload: { outcome: 'failed', reason: 'implementation failed' },
  });
  assert.equal(finish.statusCode, 200, finish.body);
  assert.equal(finish.json().capacityReleased, true);
  const repeated = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-1/1/finish',
    payload: { outcome: 'failed', reason: 'uncertain retry' },
  });
  assert.equal(repeated.json().duplicate, true);
  assert.equal(repeated.json().capacityReleased, false);

  const metrics = await app.inject({ method: 'GET', url: '/scheduler/metrics' });
  assert.equal(metrics.statusCode, 200);
  assert.equal(metrics.json().startedCount, 1);
  assert.deepEqual(metrics.json().queueTimesMs, [300000]);
});

test('HTTP scheduler API updates plans, Jira blockers and concurrency configuration', async (t) => {
  const { default: Fastify } = await import('fastify');
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { registerTaskScheduler } = await import('../dist/task-scheduler-api.js');
  const app = Fastify();
  t.after(() => app.close());
  const store = inMemoryTaskSchedulerStore();
  await app.register(registerTaskScheduler, { store, allowSimulatedWrites: true, async dispatch() { return 'execution-api'; } });

  assert.equal((await app.inject({ method: 'PUT', url: '/scheduler/config', payload: { scope: 'project', key: 'ALPHA', limit: 2, actor: 'owner@example.com' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/scheduler/blockers/BETA-1', payload: { status: 'done', actor: 'jira-reconcile' } })).statusCode, 202);
  const invalid = await app.inject({ method: 'PUT', url: '/scheduler/config', payload: { scope: 'global', key: 'not-allowed', limit: 2, actor: 'owner@example.com' } });
  assert.equal(invalid.statusCode, 400);

  const mismatched = await app.inject({
    method: 'POST', url: '/scheduler/tasks',
    payload: enqueueInput({ payload: { dispatch: { type: 'simulated', input: { jiraKey: 'ALPHA-2', run: 1 } } } }),
  });
  assert.equal(mismatched.statusCode, 400);
  assert.equal((await store.readTask({ jiraKey: 'ALPHA-1', run: 1 })), null);

  await app.inject({ method: 'POST', url: '/scheduler/tasks', payload: enqueueInput({ blockedBy: ['BETA-1'] }) });
  const plan = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-1/1/plan',
    payload: {
      plannedFiles: ['src/reporting/report.ts'],
      planRevision: 'plan-2',
      payload: {
        dispatch: {
          type: 'simulated',
          input: { jiraKey: 'ALPHA-1', run: 1, task: { affectedPaths: ['src/reporting/report.ts'] } },
        },
      },
    },
  });
  assert.equal(plan.statusCode, 200, plan.body);
  assert.deepEqual(plan.json().modules, ['src/reporting']);
  const task = await app.inject({ method: 'GET', url: '/scheduler/tasks/ALPHA-1/1' });
  assert.equal(task.json().planRevision, 'plan-2');

  const fixturePayload = (file) => ({
    dispatch: {
      type: 'simulated',
      input: { jiraKey: 'ALPHA-2', run: 2, plan: { subtasks: [{ id: 'fixture', files: [file] }] } },
    },
  });
  const fixtureEnqueue = await app.inject({
    method: 'POST', url: '/scheduler/tasks',
    payload: enqueueInput({
      jiraKey: 'ALPHA-2', run: 2, plannedFiles: ['src/payments/ledger.ts'], payload: fixturePayload('src/payments/ledger.ts'),
    }),
  });
  assert.equal(fixtureEnqueue.statusCode, 202, fixtureEnqueue.body);
  const missingReplacement = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-2/2/plan',
    payload: { plannedFiles: ['src/reporting/report.ts'], planRevision: 'plan-3' },
  });
  assert.equal(missingReplacement.statusCode, 409);
  const mismatchedReplacement = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-2/2/plan',
    payload: {
      plannedFiles: ['src/reporting/report.ts'], planRevision: 'plan-3', payload: fixturePayload('src/payments/ledger.ts'),
    },
  });
  assert.equal(mismatchedReplacement.statusCode, 400);
  const replacement = await app.inject({
    method: 'POST', url: '/scheduler/tasks/ALPHA-2/2/plan',
    payload: {
      plannedFiles: ['src/reporting/report.ts'], planRevision: 'plan-3', payload: fixturePayload('src/reporting/report.ts'),
    },
  });
  assert.equal(replacement.statusCode, 200, replacement.body);
  assert.equal(replacement.json().payload.dispatch.input.plan.subtasks[0].files[0], 'src/reporting/report.ts');

  const combinedPayload = {
    dispatch: {
      type: 'simulated',
      input: {
        jiraKey: 'ALPHA-4',
        run: 4,
        task: { affectedPaths: ['src/payments/ledger.ts'] },
        plan: { subtasks: [{ id: 'fixture', files: ['src/reporting/report.ts'] }] },
      },
    },
  };
  const combinedInput = enqueueInput({ jiraKey: 'ALPHA-4', run: 4, payload: combinedPayload });
  delete combinedInput.plannedFiles;
  const combined = await app.inject({ method: 'POST', url: '/scheduler/tasks', payload: combinedInput });
  assert.equal(combined.statusCode, 202, combined.body);
  assert.deepEqual(combined.json().task.modules, ['src/payments', 'src/reporting']);
  const partial = await app.inject({
    method: 'POST', url: '/scheduler/tasks',
    payload: enqueueInput({
      jiraKey: 'ALPHA-5', run: 5, plannedFiles: ['src/reporting/report.ts'],
      payload: {
        dispatch: {
          type: 'simulated',
          input: {
            jiraKey: 'ALPHA-5', run: 5,
            task: { affectedPaths: ['src/payments/ledger.ts'] },
            plan: { subtasks: [{ id: 'fixture', files: ['src/reporting/report.ts'] }] },
          },
        },
      },
    }),
  });
  assert.equal(partial.statusCode, 202, partial.body);
  assert.deepEqual(partial.json().task.plannedFiles, ['src/reporting/report.ts']);
});

test('scheduler requires a nonempty reservation and carries it into the Lead input', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { createTaskSchedulerDispatcher } = await import('../dist/task-scheduler-dispatch.js');
  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-15T10:00:00.000Z') });
  await assert.rejects(
    () => store.enqueue(enqueueInput({ plannedFiles: [] })),
    /at least one project-relative file/,
  );

  await store.enqueue(enqueueInput({ plannedFiles: ['src/reporting/report.ts'] }));
  await assert.rejects(
    () => store.updatePlan({ jiraKey: 'ALPHA-1', run: 1 }, { plannedFiles: [], planRevision: 'plan-2' }),
    /at least one project-relative file/,
  );
  await store.updatePlan({ jiraKey: 'ALPHA-1', run: 1 }, { plannedFiles: ['src/payments/ledger.ts'], planRevision: 'plan-2' });
  assert.deepEqual((await store.readTask({ jiraKey: 'ALPHA-1', run: 1 })).plannedFiles, ['src/payments/ledger.ts']);
  const [leased] = await store.leaseEligible({ now: new Date('2026-12-15T10:00:01.000Z') });
  assert.deepEqual(leased.plannedFiles, ['src/payments/ledger.ts']);
  let started;
  const temporal = {
    workflow: {
      async start(name, options) {
        started = { name, options };
        return { firstExecutionRunId: 'execution-scheduled', async cancel() {} };
      },
      getHandle() {
        throw new Error('not needed');
      },
    },
  };
  const cancellationStore = {
    async readCancellation() { return null; },
    async unrecoveredKillSwitchForTask() { return false; },
    async registerLeadDispatch() {},
    async attachCancellationExecution() {},
    async deleteLeadDispatch() {},
  };
  const dispatcher = createTaskSchedulerDispatcher({ temporal, cancellationStore, allowSimulatedWrites: true });
  assert.deepEqual(await dispatcher(leased), { executionId: 'execution-scheduled' });
  const input = started.options.args[0];
  assert.equal(input.schedulerCapacity.leaseToken, leased.leaseToken);
  assert.deepEqual(input.schedulerCapacity.plannedFiles, ['src/payments/ledger.ts']);
  assert.equal(started.options.memo.schedulerLeaseToken, leased.leaseToken);

  await assert.rejects(
    () => store.updatePlan(leased, { plannedFiles: ['src/reporting/report.ts'], planRevision: 'plan-3' }),
    /after it leaves the queue/,
  );
});


test('scheduled reservations replace affected paths only for triage input', async () => {
  const { triageTaskForScheduledFiles } = await import('../dist/scheduler-scope.js');
  const task = { title: 'Existing task', affectedPaths: ['src/input-hint.ts'], labels: ['backend'] };
  assert.deepEqual(triageTaskForScheduledFiles(task, ['src/reporting/report.ts']), {
    title: 'Existing task',
    affectedPaths: ['src/reporting/report.ts'],
    labels: ['backend'],
  });
  assert.deepEqual(task.affectedPaths, ['src/input-hint.ts']);
  assert.deepEqual(triageTaskForScheduledFiles(undefined, ['src/reporting/report.ts']), { affectedPaths: ['src/reporting/report.ts'] });
  assert.equal(triageTaskForScheduledFiles(task, undefined), task);
});

test('quota reset reconsiders tasks in priority order without bypassing unrelated manual Project hold',async()=>{
  const {inMemoryTaskSchedulerStore}=await import('../dist/task-scheduler-store.js');
  const {chooseEligibleTasks,resolveSchedulerLimits}=await import('../dist/task-scheduler.js');
  const store=inMemoryTaskSchedulerStore();
  await store.enqueue(enqueueInput({jiraKey:'ALPHA-1',priority:'highest',plannedFiles:['a.ts']}));
  await store.enqueue(enqueueInput({jiraKey:'BETA-1',projectKey:'BETA',priority:'highest',plannedFiles:['b.ts']}));
  await store.enqueue(enqueueInput({jiraKey:'GAMMA-1',projectKey:'GAMMA',priority:'low',plannedFiles:['c.ts']}));
  const tasks=await store.listTasks(),limits=resolveSchedulerLimits(await store.readConfig());
  const now=new Date('2026-12-15T12:00:00Z'),manualHolds=new Set(['BETA']);
  const blocked=chooseEligibleTasks(tasks,{},limits,10,now,manualHolds,new Set(['ALPHA-1/1']));
  assert.deepEqual(blocked.eligible.map(task=>task.jiraKey),['GAMMA-1']);
  assert.ok(blocked.waiting.find(item=>item.task.jiraKey==='ALPHA-1').reasons.includes('provider-capacity'));
  const reset=chooseEligibleTasks(tasks,{},limits,10,now,manualHolds,new Set());
  assert.deepEqual(reset.eligible.map(task=>task.jiraKey),['ALPHA-1','GAMMA-1']);
  assert.ok(reset.waiting.find(item=>item.task.jiraKey==='BETA-1').reasons.includes('project-hold'));
});

test('a duplicate tick adopts the exact workflow accepted before an expired scheduler lease, without redispatch', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  let now = new Date('2026-12-15T12:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1' }));
  const original = (await store.leaseEligible({ leaseMs: 1_000 }))[0];
  now = new Date(now.getTime() + 2_000);
  let starts = 0;
  const leaseProbe = async task => {
    if (task.status === 'running') return null;
    assert.equal(task.leaseToken, original.leaseToken);
    return { executionId: 'accepted-execution', state: 'active', startedAt: new Date(now.getTime() - 1_000) };
  };
  const results = await Promise.all([
    evaluateSchedulerTasks(store, async () => { starts++; return 'duplicate'; }, { now, leaseProbe }),
    evaluateSchedulerTasks(store, async () => { starts++; return 'duplicate'; }, { now, leaseProbe }),
  ]);
  assert.equal(starts, 0);
  assert.equal((await store.readTask(original)).executionId, 'accepted-execution');
  assert.equal((await store.readTask(original)).leaseToken, original.leaseToken);
  assert.equal((await store.events(original)).filter(row => row.event === 'started').length, 1);
  assert.equal(results.flatMap(row => row.dispatchErrors).length, 0);
});

test('a Lead that marks its lease started before dispatch acknowledgement is a successful dispatch', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  const store = inMemoryTaskSchedulerStore();
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1' }));
  const result = await evaluateSchedulerTasks(store, async task => {
    assert.equal(await store.markStarted(task, task.leaseToken, 'accepted-execution'), true);
    return 'accepted-execution';
  });
  assert.equal(result.started.length, 1);
  assert.deepEqual(result.dispatchErrors, []);
  assert.equal((await store.events()).filter(row => row.event === 'started').length, 1);
});

test('ambiguous Temporal start keeps the original lease and restart adopts the accepted workflow without another start', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  const { createTaskSchedulerDispatcher, createTaskSchedulerLeaseProbe } = await import('../dist/task-scheduler-dispatch.js');
  let now = new Date('2026-12-15T12:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1' }));
  let starts = 0;
  let memo;
  const temporal = { workflow: {
    async start(_type, options) { starts++; memo = options.memo; throw new Error('lost acknowledgement'); },
    getHandle() { return { async describe() {
      return { memo, runId: 'accepted-execution', status: { name: 'RUNNING' }, startTime: now };
    } }; },
  } };
  const cancellationStore = {
    async readCancellation() { return null; }, async unrecoveredKillSwitchForTask() { return null; },
    async registerLeadDispatch() {}, async deleteLeadDispatch() { assert.fail('Do not erase ambiguous dispatch evidence'); },
  };
  const dispatcher = createTaskSchedulerDispatcher({ temporal, allowSimulatedWrites: true, cancellationStore });
  const leaseProbe = createTaskSchedulerLeaseProbe({ temporal, cancellationStore });
  const first = await evaluateSchedulerTasks(store, dispatcher, { now, leaseMs: 1_000, leaseProbe });
  assert.equal(first.dispatchErrors.length, 1);
  const reserved = await store.readTask({ jiraKey: 'ALPHA-1', run: 1 });
  assert.equal(reserved.status, 'leased');
  assert.equal(reserved.leaseToken, memo.schedulerLeaseToken);
  assert.equal((await store.events(reserved)).filter(row => row.event === 'dispatch-uncertain').length, 1);
  now = new Date(now.getTime() + 2_000);
  const second = await evaluateSchedulerTasks(store, dispatcher, { now, leaseMs: 1_000, leaseProbe });
  assert.equal(second.started.length, 1);
  assert.equal(starts, 1);
  const adopted = await store.readTask(reserved);
  assert.equal(adopted.leaseToken, reserved.leaseToken);
  assert.equal(adopted.executionId, 'accepted-execution');
});

test('restart retries exact accepted execution cancellation including when Lead already marked started', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  const { createTaskSchedulerDispatcher, createTaskSchedulerLeaseProbe } = await import('../dist/task-scheduler-dispatch.js');
  for (const alreadyStarted of [false, true]) {
    let now = new Date('2026-12-15T12:00:00.000Z');
    const store = inMemoryTaskSchedulerStore({ clock: () => now });
    await store.enqueue(enqueueInput({ jiraKey: 'ALPHA-1' }));
    let starts = 0;
    let memo;
    let cancellation = null;
    let cancels = 0;
    let attached = null;
    let status = 'RUNNING';
    const temporal = { workflow: {
      async start(_type, options) {
        starts++; memo = options.memo;
        cancellation = { scope: 'kill-switch', executionId: 'pending-placeholder', cleanupCompletedAt: null, recoveredAt: null };
        throw new Error('lost acknowledgement');
      },
      getHandle(workflowId, exactId) {
        assert.equal(workflowId, 'lead/ALPHA-1/1');
        return {
          async describe() { return { memo, runId: 'accepted-execution', status: { name: status }, startTime: now }; },
          async cancel() {
            assert.equal(exactId, 'accepted-execution');
            assert.equal(attached, exactId);
            if (++cancels === 1) throw new Error('temporary cancellation transport failure');
          },
        };
      },
    } };
    const cancellationStore = {
      async readCancellation() { return cancellation; }, async unrecoveredKillSwitchForTask() { return null; },
      async registerLeadDispatch() {}, async attachCancellationExecution(_key, id) { attached = id; },
    };
    const dispatcher = createTaskSchedulerDispatcher({ temporal, allowSimulatedWrites: true, cancellationStore });
    const leaseProbe = createTaskSchedulerLeaseProbe({ temporal, cancellationStore });
    await evaluateSchedulerTasks(store, dispatcher, { now, leaseMs: 1_000, leaseProbe });
    const reserved = await store.readTask({ jiraKey: 'ALPHA-1', run: 1 });
    if (alreadyStarted) await store.markStarted(reserved, reserved.leaseToken, 'accepted-execution');
    now = new Date(now.getTime() + 2_000);
    await assert.rejects(() => evaluateSchedulerTasks(store, dispatcher, { now, leaseProbe }), /uncertain/i);
    const retained = await store.readTask(reserved);
    assert.equal(retained.leaseToken, reserved.leaseToken);
    assert.equal(retained.status, alreadyStarted ? 'running' : 'leased');
    await evaluateSchedulerTasks(store, dispatcher, { now, leaseProbe });
    assert.equal(cancels, 2);
    assert.equal(starts, 1);
    assert.equal((await store.events(reserved)).filter(row => row.event === 'started').length, 1);
    status = 'CANCELLED';
    await evaluateSchedulerTasks(store, dispatcher, { now, leaseProbe });
    assert.equal((await store.readTask(reserved)).status, 'cancelled');
    assert.equal((await store.events(reserved)).filter(row => row.event === 'capacity-released').length, 1);
    assert.equal(cancels, 2);
    assert.equal(starts, 1);
  }
});
