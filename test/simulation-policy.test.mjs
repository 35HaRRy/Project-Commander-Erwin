import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

function readProductionBundleText() {
  const distDir = 'dashboard/dist';
  const assetsDir = join(distDir, 'assets');
  const files = [
    readFileSync(join(distDir, 'index.html'), 'utf8'),
    ...readdirSync(assetsDir)
      .filter((name) => name.endsWith('.js') || name.endsWith('.css'))
      .map((name) => readFileSync(join(assetsDir, name), 'utf8')),
  ];
  return files.join('\n');
}

test('loadSimulationPolicy disables simulated writes and dashboard fixtures by default and enables them only on explicit opt-in', async () => {
  const { loadSimulationPolicy } = await import('../dist/simulation-policy.js');

  assert.deepEqual(loadSimulationPolicy({}), {
    allowSimulatedWrites: false,
    allowDashboardFixtures: false,
  });
  assert.deepEqual(loadSimulationPolicy({
    NODE_ENV: 'development',
    PC_ERWIN_ALLOW_SIMULATIONS: 'false',
    PC_ERWIN_ENABLE_DASHBOARD_FIXTURES: '0',
  }), {
    allowSimulatedWrites: false,
    allowDashboardFixtures: false,
  });
  assert.deepEqual(loadSimulationPolicy({
    PC_ERWIN_ALLOW_SIMULATIONS: 'true',
  }), {
    allowSimulatedWrites: true,
    allowDashboardFixtures: false,
  });
  assert.deepEqual(loadSimulationPolicy({
    PC_ERWIN_ENABLE_DASHBOARD_FIXTURES: 'TRUE',
  }), {
    allowSimulatedWrites: false,
    allowDashboardFixtures: true,
  });
  assert.deepEqual(loadSimulationPolicy({
    VITE_ENABLE_DASHBOARD_FIXTURES: 'true',
  }), {
    allowSimulatedWrites: false,
    allowDashboardFixtures: true,
  });
});

test('POST /simulated-runs rejects simulated writes by default with zero database queries or workflow starts', async (t) => {
  const { registerSimulatedRunRoutes } = await import('../dist/simulated-runs-api.js');
  let dbCalls = 0;
  let cancellationCalls = 0;
  let temporalCalls = 0;
  const pool = {
    async query() {
      dbCalls += 1;
      throw new Error('Database must not be queried when simulated writes are disabled');
    },
  };
  const cancellationStore = {
    async readCancellation() { cancellationCalls += 1; return null; },
    async unrecoveredKillSwitchForTask() { cancellationCalls += 1; return null; },
    async registerLeadDispatch() { cancellationCalls += 1; },
    async deleteLeadDispatch() { cancellationCalls += 1; },
    async attachCancellationExecution() { cancellationCalls += 1; },
  };
  const temporal = {
    workflow: {
      async start() {
        temporalCalls += 1;
        throw new Error('Temporal must not start a workflow when simulated writes are disabled');
      },
      getHandle() {
        temporalCalls += 1;
        throw new Error('Temporal must not be called when simulated writes are disabled');
      },
    },
  };

  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  await app.register(registerSimulatedRunRoutes, {
    pool,
    temporal,
    cancellationStore,
  });
  t.after(() => app.close());

  const rejected = await app.inject({
    method: 'POST',
    url: '/simulated-runs',
    payload: { jiraKey: 'PROD-101', run: 1 },
  });
  assert.equal(rejected.statusCode, 403);
  assert.match(rejected.json().message, /simulated writes are disabled/i);
  assert.equal(dbCalls, 0);
  assert.equal(cancellationCalls, 0);
  assert.equal(temporalCalls, 0);
});

test('scheduler simulated write endpoints and dispatcher reject simulated payloads by default with zero database writes', async (t) => {
  const { evaluateSchedulerTasks, registerTaskScheduler } = await import('../dist/task-scheduler-api.js');
  const { createTaskSchedulerDispatcher } = await import('../dist/task-scheduler-dispatch.js');
  const { SchedulerPermanentDispatchError } = await import('../dist/task-scheduler.js');
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');

  let writeCalls = 0;
  let dispatchCalls = 0;
  const existingTask = {
    jiraKey: 'PROD-201',
    run: 1,
    projectKey: 'PROD',
    priority: 'high',
    priorityRank: 2,
    readyAt: '2026-12-16T12:00:00.000Z',
    blockedBy: [],
    plannedFiles: ['src/api.ts'],
    planRevision: 'rev-1',
    payload: { dispatch: { type: 'simulated', input: { jiraKey: 'PROD-201', run: 1 } } },
    status: 'queued',
    leaseToken: 'lease-1',
    executionId: null,
  };
  const store = {
    async enqueue() {
      writeCalls += 1;
      throw new Error('store.enqueue must not be called when simulated writes are disabled');
    },
    async readTask() {
      return existingTask;
    },
    async updatePlan() {
      writeCalls += 1;
      throw new Error('store.updatePlan must not be called when simulated writes are disabled');
    },
    async listTasks() { return []; },
  };

  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  await app.register(registerTaskScheduler, {
    store,
    async dispatch() {
      dispatchCalls += 1;
      return 'exec-1';
    },
  });
  t.after(() => app.close());

  const enqueueResp = await app.inject({
    method: 'POST',
    url: '/scheduler/tasks',
    payload: {
      jiraKey: 'PROD-201',
      run: 1,
      projectKey: 'PROD',
      priority: 'high',
      readyAt: '2026-12-16T12:00:00.000Z',
      plannedFiles: ['src/api.ts'],
      planRevision: 'rev-1',
      payload: {
        dispatch: {
          type: 'simulated',
          input: { jiraKey: 'PROD-201', run: 1 },
        },
      },
    },
  });
  assert.equal(enqueueResp.statusCode, 403);
  assert.match(enqueueResp.json().message, /simulated writes are disabled/i);
  assert.equal(writeCalls, 0);

  const planResp = await app.inject({
    method: 'POST',
    url: '/scheduler/tasks/PROD-201/1/plan',
    payload: {
      plannedFiles: ['src/api.ts'],
      planRevision: 'rev-2',
      payload: {
        dispatch: {
          type: 'simulated',
          input: { jiraKey: 'PROD-201', run: 1 },
        },
      },
    },
  });
  assert.equal(planResp.statusCode, 403);
  assert.match(planResp.json().message, /simulated writes are disabled/i);
  assert.equal(writeCalls, 0);
  assert.equal(dispatchCalls, 0);

  let dispatcherDbCalls = 0;
  let dispatcherTemporalCalls = 0;
  const dispatcher = createTaskSchedulerDispatcher({
    temporal: {
      workflow: {
        async start() { dispatcherTemporalCalls += 1; throw new Error('must not start'); },
        getHandle() { dispatcherTemporalCalls += 1; throw new Error('must not getHandle'); },
      },
    },
    cancellationStore: {
      async readCancellation() { dispatcherDbCalls += 1; return null; },
      async unrecoveredKillSwitchForTask() { dispatcherDbCalls += 1; return null; },
      async registerLeadDispatch() { dispatcherDbCalls += 1; },
    },
  });
  await assert.rejects(
    () => dispatcher(existingTask),
    (error) => !(error instanceof SchedulerPermanentDispatchError) && /simulated writes are disabled/i.test(error.message),
  );
  assert.equal(dispatcherDbCalls, 0);
  assert.equal(dispatcherTemporalCalls, 0);

  const memoryStore = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-16T12:00:00.000Z') });
  await memoryStore.enqueue({
    jiraKey: 'PROD-202',
    run: 1,
    projectKey: 'PROD',
    priority: 'high',
    readyAt: '2026-12-16T12:00:00.000Z',
    plannedFiles: ['src/api.ts'],
    planRevision: 'rev-1',
    payload: { dispatch: { type: 'simulated', input: { jiraKey: 'PROD-202', run: 1 } } },
  });
  const evaluation = await evaluateSchedulerTasks(memoryStore, dispatcher);
  assert.equal(evaluation.started.length, 0);
  assert.equal(evaluation.dispatchErrors.length, 1);
  assert.match(evaluation.dispatchErrors[0].message, /simulated writes are disabled/i);
  const queuedAfterPause = await memoryStore.readTask({ jiraKey: 'PROD-202', run: 1 });
  assert.equal(queuedAfterPause?.status, 'queued');
});

test('emergency-controls admission defers queued simulated runs without starting workflows when simulations are disabled', async (t) => {
  const { registerEmergencyControlsApi } = await import('../dist/emergency-controls-api.js');
  let temporalStarts = 0;
  let leadDispatches = 0;
  const statusUpdates = [];
  const app = Fastify();
  await app.register(registerEmergencyControlsApi, {
    pool: {
      async query(sql) {
        if (sql.includes('FROM project_lifecycle')) return { rows: [{ project_key: 'PROD', state: 'ready' }] };
        return { rows: [] };
      },
    },
    temporal: {
      workflow: {
        async start() {
          temporalStarts += 1;
          throw new Error('Temporal must not start simulated workflow when simulations are disabled');
        },
        async signalWithStart() {
          temporalStarts += 1;
          throw new Error('Temporal must not signalWithStart simulated workflow when simulations are disabled');
        },
        getHandle() {
          throw new Error('unexpected getHandle');
        },
        async *list() {},
      },
    },
    cancellationStore: {
      async registerLeadDispatch() { leadDispatches += 1; },
      async deleteLeadDispatch() {},
      async activeLeadRuns() { return []; },
    },
    emergencyControlsStore: {
      async listActiveHolds() { return []; },
      async listQueuedTasks() {
        return [{
          jiraKey: 'PROD-301',
          run: 1,
          projectKey: 'PROD',
          priority: 'P2',
          priorityRank: 2,
          blockedBy: [],
          source: 'simulated-run',
          status: 'queued',
          holdReason: 'Paused earlier',
          payload: { jiraKey: 'PROD-301', run: 1 },
          enqueuedAt: '2026-12-16T12:00:00.000Z',
        }];
      },
      async updateQueuedTaskStatus(key, status, reason) {
        statusUpdates.push({ key, status, reason });
      },
      async markQueuedTaskAdmitted() {
        throw new Error('must not mark simulated run admitted when simulations are disabled');
      },
    },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/admit-queued',
    payload: { scope: 'global', maxAdmitBatch: 5 },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.admittedTasks.length, 0);
  assert.equal(body.deferredTasks.length, 1);
  assert.match(body.deferredTasks[0].reason, /simulated writes are disabled/i);
  assert.equal(temporalStarts, 0);
  assert.equal(leadDispatches, 0);
  assert.equal(statusUpdates.length, 1);
  assert.equal(statusUpdates[0].status, 'deferred');
});

test('production dashboard bundle omits synthetic fixture data and the design baseline view', () => {
  const bundle = readProductionBundleText();
  const forbiddenFixtureMarkers = [
    'BETA-42',
    'ALPHA-101',
    'ALPHA-108',
    '2026-12-16T12:00:00.000Z',
    '2026-12-16T11:00:00.000Z',
    'Already rejected in Slack',
    'U123456',
    'Dashboard design baseline',
    'Baseline pending decisions table',
    'Weekly pace decision recorded (fixture preview)',
    'fixtureAgentsSettings',
    'fixtureProjectHealth',
    'fixtureBudgetsQuotas',
    'fixtureRunReportsScorecards',
    'fixtureTaskDetail',
    'fixtureQueueItems',
    'supervisor@example.test',
  ];
  for (const marker of forbiddenFixtureMarkers) {
    assert.equal(
      bundle.includes(marker),
      false,
      `production dashboard bundle must omit fixture marker "${marker}"`,
    );
  }
});

test('production dashboard bundle ignores fixture query selectors including the baseline view', async (t) => {
  let queueApiCalls = 0;
  const app = Fastify();
  app.get('/api/dashboard/queue', async () => {
    queueApiCalls += 1;
    return { generatedAt: '2026-12-29T00:00:00.000Z', projects: [], items: [] };
  });
  await registerDashboardStatic(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const page = await launchChromePage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  const baseUrl = `http://127.0.0.1:${app.server.address().port}/dashboard/`;

  await page.navigate(`${baseUrl}?fixture=queue`);
  await untilBrowser(page, `document.body.innerText.includes('0 pending')`, 'live queue count');
  const queueBody = await page.evaluate('document.body.innerText');
  assert.ok(queueApiCalls >= 1, 'production bundle should still call live queue API when ?fixture=queue is passed');
  assert.equal(queueBody.includes('BETA-42'), false, 'production bundle must not render fixture queue items');

  await page.navigate(`${baseUrl}baseline?fixture=baseline`);
  await untilBrowser(page, `document.body.innerText.includes('0 pending')`, 'fallback to live queue');
  const baselineBody = await page.evaluate('document.body.innerText');
  assert.equal(baselineBody.includes('Dashboard design baseline'), false, 'production bundle must not render baseline view');
  assert.equal(baselineBody.includes('Design baseline'), false, 'production bundle must not show baseline navigation');
  assert.equal(baselineBody.includes('BETA-42'), false, 'production bundle must not render fixture data on baseline route');
});
