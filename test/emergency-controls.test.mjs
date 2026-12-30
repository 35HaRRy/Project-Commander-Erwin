import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Fastify from 'fastify';
import { resolveRoutePolicy } from '../dist/auth-middleware.js';
import { registerEmergencyControlsApi } from '../dist/emergency-controls-api.js';
import {
  canResumeScope,
  controlConfirmationPhrase,
  evaluateQueuedIntakeAdmission,
  isValidConfirmation,
  resolveEffectiveProjectControl,
  resolveEmergencyPauseDisplayStatus,
  resolveResumeChoicesForRuns,
  validateResumeChoice,
} from '../dist/emergency-controls.js';

function makeHold(overrides = {}) {
  return {
    scope: 'global',
    scopeKey: 'global',
    holdType: 'pause-intake',
    status: 'active',
    actor: 'admin@example.com',
    reason: 'maintenance',
    activatedAt: '2026-12-29T10:00:00.000Z',
    pausedAt: null,
    liftedAt: null,
    liftedBy: null,
    liftReason: null,
    updatedAt: '2026-12-29T10:00:00.000Z',
    ...overrides,
  };
}

test('confirmation phrases are scoped and validated strictly', () => {
  assert.equal(controlConfirmationPhrase('pause-intake', 'global', 'global'), 'pause-intake:global');
  assert.equal(controlConfirmationPhrase('emergency-pause', 'project', 'DEMO'), 'emergency-pause:DEMO');
  assert.equal(controlConfirmationPhrase('emergency-stop', 'global', 'global'), 'emergency-stop:global');
  assert.equal(controlConfirmationPhrase('resume', 'project', 'DEMO'), 'resume:DEMO');

  assert.equal(isValidConfirmation('pause-intake', 'global', 'global', 'pause-intake:global'), true);
  assert.equal(isValidConfirmation('pause-intake', 'project', 'DEMO', 'pause-intake:global'), false);
  assert.equal(isValidConfirmation('emergency-stop', 'global', 'global', ''), false);
  assert.equal(validateResumeChoice('resume-from-checkpoint'), true);
  assert.equal(validateResumeChoice('restart-from-plan'), true);
  assert.equal(validateResumeChoice('restart-from-beginning'), true);
  assert.equal(validateResumeChoice('keep-paused'), true);
  assert.equal(validateResumeChoice('revive-cancelled'), false);
});

test('global hold overrides project state and project resume cannot override a global hold', () => {
  const globalHold = makeHold({ scope: 'global', scopeKey: 'global', holdType: 'emergency-pause', status: 'paused' });
  const projectHold = makeHold({ scope: 'project', scopeKey: 'DEMO', holdType: 'pause-intake', status: 'active' });

  const effectiveWithBoth = resolveEffectiveProjectControl('DEMO', globalHold, projectHold);
  assert.equal(effectiveWithBoth.intakeOpen, false);
  assert.equal(effectiveWithBoth.overriddenByGlobal, true);
  assert.equal(effectiveWithBoth.displayState, 'paused');
  assert.match(effectiveWithBoth.visibleReason ?? '', /global/i);

  const effectiveOtherProject = resolveEffectiveProjectControl('ALPHA', globalHold, null);
  assert.equal(effectiveOtherProject.intakeOpen, false);
  assert.equal(effectiveOtherProject.overriddenByGlobal, true);
  assert.equal(effectiveOtherProject.displayState, 'paused');

  const projectResumeAttempt = canResumeScope('project', 'DEMO', globalHold, projectHold);
  assert.equal(projectResumeAttempt.allowed, false);
  assert.match(projectResumeAttempt.reason, /global hold/i);

  const globalResumeAttempt = canResumeScope('global', 'global', globalHold, null);
  assert.equal(globalResumeAttempt.allowed, true);
});

test('emergency pause displays Pausing until every affected Run and child reaches safe checkpoint, then Paused', () => {
  const hold = makeHold({ holdType: 'emergency-pause', status: 'pausing' });

  assert.equal(
    resolveEmergencyPauseDisplayStatus(
      hold,
      [{ jiraKey: 'DEMO-1', run: 1, status: 'pausing' }],
      [],
    ),
    'pausing',
  );

  assert.equal(
    resolveEmergencyPauseDisplayStatus(
      hold,
      [{ jiraKey: 'DEMO-1', run: 1, status: 'paused' }],
      [{ parentJiraKey: 'DEMO-1', parentRun: 1, childWorkflowId: 'child-1', status: 'pausing' }],
    ),
    'pausing',
  );

  assert.equal(
    resolveEmergencyPauseDisplayStatus(
      hold,
      [{ jiraKey: 'DEMO-1', run: 1, status: 'paused' }],
      [{ parentJiraKey: 'DEMO-1', parentRun: 1, childWorkflowId: 'child-1', status: 'paused' }],
    ),
    'paused',
  );

  assert.equal(resolveEmergencyPauseDisplayStatus(hold, [], []), 'paused');
});

test('resume resolves bulk choices, per-Task overrides, preserves project holds on global resume, and never revives cancelled Runs', () => {
  const pausedRuns = [
    { jiraKey: 'DEMO-1', run: 1, projectKey: 'DEMO', workflowId: 'lead/DEMO-1/1', status: 'paused' },
    { jiraKey: 'DEMO-2', run: 1, projectKey: 'DEMO', workflowId: 'lead/DEMO-2/1', status: 'paused' },
    { jiraKey: 'BETA-1', run: 1, projectKey: 'BETA', workflowId: 'lead/BETA-1/1', status: 'paused' },
    { jiraKey: 'DEMO-3', run: 1, projectKey: 'DEMO', workflowId: 'lead/DEMO-3/1', status: 'paused' },
  ];

  const plan = resolveResumeChoicesForRuns({
    scope: 'global',
    scopeKey: 'global',
    pausedRuns,
    defaultChoice: 'resume-from-checkpoint',
    taskOverrides: [
      { jiraKey: 'DEMO-2', run: 1, choice: 'restart-from-plan' },
      { jiraKey: 'DEMO-3', run: 1, choice: 'keep-paused' },
      { jiraKey: 'DEMO-9', run: 1, choice: 'restart-from-beginning' },
    ],
    activeProjectHoldKeys: new Set(['BETA']),
    cancelledRunKeys: new Set(['DEMO-9#1']),
  });

  assert.deepEqual(
    plan.actions.map((item) => ({ key: `${item.jiraKey}#${item.run}`, choice: item.choice })),
    [
      { key: 'DEMO-1#1', choice: 'resume-from-checkpoint' },
      { key: 'DEMO-2#1', choice: 'restart-from-plan' },
      { key: 'DEMO-3#1', choice: 'keep-paused' },
    ],
  );
  assert.deepEqual(
    plan.preservedByProjectHold.map((item) => `${item.jiraKey}#${item.run}`),
    ['BETA-1#1'],
  );
  assert.deepEqual(
    plan.rejectedCancelled.map((item) => `${item.jiraKey}#${item.run}`),
    ['DEMO-9#1'],
  );
});

test('queued intake admission rechecks holds, cancellations, eligibility, dependencies, priority, WIP, budget, quota and admits gradually', () => {
  const candidates = [
    {
      jiraKey: 'DEMO-10', run: 1, projectKey: 'DEMO', priority: 'low', priorityRank: 3,
      blockedBy: [], enqueuedAt: '2026-12-29T10:01:00.000Z',
    },
    {
      jiraKey: 'DEMO-11', run: 1, projectKey: 'DEMO', priority: 'highest', priorityRank: 0,
      blockedBy: ['DEMO-99'], enqueuedAt: '2026-12-29T10:02:00.000Z',
    },
    {
      jiraKey: 'DEMO-12', run: 1, projectKey: 'DEMO', priority: 'high', priorityRank: 1,
      blockedBy: [], enqueuedAt: '2026-12-29T10:03:00.000Z',
    },
    {
      jiraKey: 'DEMO-13', run: 1, projectKey: 'DEMO', priority: 'medium', priorityRank: 2,
      blockedBy: [], enqueuedAt: '2026-12-29T10:04:00.000Z',
    },
    {
      jiraKey: 'BETA-1', run: 1, projectKey: 'BETA', priority: 'highest', priorityRank: 0,
      blockedBy: [], enqueuedAt: '2026-12-29T10:00:00.000Z',
    },
    {
      jiraKey: 'DEMO-14', run: 1, projectKey: 'DEMO', priority: 'highest', priorityRank: 0,
      blockedBy: [], enqueuedAt: '2026-12-29T10:00:30.000Z',
    },
  ];

  const evaluation = evaluateQueuedIntakeAdmission(candidates, {
    globalHold: null,
    activeProjectHoldKeys: new Set(['BETA']),
    cancelledRunKeys: new Set(['DEMO-14#1']),
    unrecoveredKillSwitchTasks: new Set(),
    readyProjects: new Set(['DEMO', 'BETA']),
    blockerStatuses: { 'DEMO-99': 'in-progress' },
    activeGlobalWip: 0,
    globalWipLimit: 5,
    activeProjectWip: { DEMO: 0 },
    projectWipLimits: { DEMO: 5 },
    budgetExhaustedScopes: new Set(),
    providerQuotaBlocked: false,
    admissionBatchSize: 1,
  });

  // Highest eligible non-blocked non-held non-cancelled task is DEMO-12 (priority high),
  // and admissionBatchSize: 1 admits only 1 gradually while deferring DEMO-13 and DEMO-10.
  assert.deepEqual(evaluation.toAdmit.map((t) => t.jiraKey), ['DEMO-12']);
  const byKey = Object.fromEntries(evaluation.remaining.map((r) => [r.task.jiraKey, r]));
  assert.equal(byKey['BETA-1'].status, 'queued');
  assert.match(byKey['BETA-1'].reason, /Project BETA hold/i);
  assert.equal(byKey['DEMO-14'].status, 'skipped-cancelled');
  assert.equal(byKey['DEMO-11'].status, 'queued');
  assert.match(byKey['DEMO-11'].reason, /DEMO-99/);
  assert.equal(byKey['DEMO-13'].status, 'deferred');
  assert.match(byKey['DEMO-13'].reason, /gradual admission/i);

  // When budget or quota is exhausted, nothing is admitted
  const quotaBlocked = evaluateQueuedIntakeAdmission(
    [candidates[2]],
    {
      globalHold: null,
      activeProjectHoldKeys: new Set(),
      cancelledRunKeys: new Set(),
      unrecoveredKillSwitchTasks: new Set(),
      readyProjects: new Set(['DEMO']),
      blockerStatuses: {},
      activeGlobalWip: 0,
      globalWipLimit: 5,
      activeProjectWip: { DEMO: 0 },
      projectWipLimits: { DEMO: 5 },
      budgetExhaustedScopes: new Set(),
      providerQuotaBlocked: true,
      admissionBatchSize: 2,
    },
  );
  assert.equal(quotaBlocked.toAdmit.length, 0);
  assert.match(quotaBlocked.remaining[0].reason, /quota/i);
});

test('auth middleware enforces global vs project RBAC and fresh auth for emergency controls', () => {
  const globalPolicy = resolveRoutePolicy({
    method: 'POST',
    url: '/api/emergency-controls/emergency-pause',
    params: {},
    query: {},
    body: { scope: 'global' },
  });
  assert.equal(globalPolicy.role, 'admin');
  assert.equal(globalPolicy.scope, 'control:kill-switch');
  assert.equal(globalPolicy.globalOnly, true);
  assert.equal(globalPolicy.requireFreshAuth, true);

  const projectPolicy = resolveRoutePolicy({
    method: 'POST',
    url: '/api/emergency-controls/pause-intake',
    params: {},
    query: {},
    body: { scope: 'project', projectKey: 'DEMO' },
  });
  assert.equal(projectPolicy.role, 'admin');
  assert.equal(projectPolicy.scope, 'control:kill-switch');
  assert.equal(projectPolicy.globalOnly, false);
  assert.equal(projectPolicy.projectKey, 'DEMO');
  assert.equal(projectPolicy.requireFreshAuth, true);

  const statusPolicy = resolveRoutePolicy({
    method: 'GET',
    url: '/api/emergency-controls/status?projectKey=DEMO',
    params: {},
    query: { projectKey: 'DEMO' },
    body: undefined,
  });
  assert.equal(statusPolicy.role, 'viewer');
  assert.equal(statusPolicy.scope, 'api:read');
  assert.equal(statusPolicy.projectKey, 'DEMO');
});

test('emergency controls API validates confirmations, enforces global precedence, and signals workflows', async () => {
  const holds = new Map();
  const pausedRuns = new Map();
  const signalsSent = [];
  const cancellations = new Map();
  const controlActions = [];

  const mockStore = {
    async listActiveHolds() {
      return [...holds.values()].filter((h) => h.status !== 'lifted');
    },
    async activateHold({ scope, projectKey, holdType, actor, reason }) {
      const scopeKey = scope === 'global' ? 'global' : projectKey.toUpperCase();
      const hold = makeHold({
        scope,
        scopeKey,
        holdType,
        status: holdType === 'emergency-pause' ? 'pausing' : 'active',
        actor,
        reason: reason ?? null,
      });
      holds.set(`${scope}:${scopeKey}`, hold);
      return hold;
    },
    async liftHold({ scope, projectKey, actor, reason }) {
      const scopeKey = scope === 'global' ? 'global' : projectKey.toUpperCase();
      const existing = holds.get(`${scope}:${scopeKey}`);
      if (!existing) return null;
      const lifted = { ...existing, status: 'lifted', liftedBy: actor, liftReason: reason ?? null };
      holds.set(`${scope}:${scopeKey}`, lifted);
      return lifted;
    },
    async recordControlAction(input) {
      controlActions.push(input);
    },
    async recordPausedRunRequest({ jiraKey, run, workflowId, executionId, holdScope, holdScopeKey, actor, reason }) {
      const row = {
        jiraKey,
        run,
        projectKey: jiraKey.split('-')[0],
        workflowId,
        executionId,
        holdScope,
        holdScopeKey,
        status: 'pausing',
        checkpointStep: null,
        checkpointStepNumber: null,
        checkpointDetail: null,
        pausedBy: actor,
        pauseReason: reason ?? null,
        requestedAt: '2026-12-29T10:00:00.000Z',
        pausedAt: null,
        resumedAt: null,
        resumedBy: null,
        resumeChoice: null,
        restartedRun: null,
        updatedAt: '2026-12-29T10:00:00.000Z',
        children: [],
      };
      pausedRuns.set(`${jiraKey}#${run}`, row);
      return row;
    },
    async markPausedRunResumed({ jiraKey, run, actor, choice, restartedRun }) {
      const existing = pausedRuns.get(`${jiraKey}#${run}`);
      if (existing) {
        pausedRuns.set(`${jiraKey}#${run}`, {
          ...existing,
          status: choice === 'restart-from-beginning' ? 'restarted' : 'resumed',
          resumedBy: actor,
          resumeChoice: choice,
          restartedRun: restartedRun ?? null,
        });
      }
    },
    async refreshEmergencyPauseStatus(scope, projectKey) {
      const scopeKey = scope === 'global' ? 'global' : projectKey.toUpperCase();
      const hold = holds.get(`${scope}:${scopeKey}`) ?? null;
      if (!hold) return null;
      const hasPausing = [...pausedRuns.values()].some((r) => r.status === 'pausing');
      const updated = { ...hold, status: hasPausing ? 'pausing' : 'paused' };
      holds.set(`${scope}:${scopeKey}`, updated);
      return updated;
    },
    async listPausedRuns({ projectKey } = {}) {
      return [...pausedRuns.values()].filter((r) => (!projectKey || r.projectKey === projectKey) && (r.status === 'pausing' || r.status === 'paused'));
    },
    async listQueuedTasks() {
      return [];
    },
    async listRecentEvents() {
      return [];
    },
  };

  const mockCancellationStore = {
    async activeLeadRuns() {
      return [{ jiraKey: 'DEMO-1', run: 1, workflowId: 'lead/DEMO-1/1' }];
    },
    async readCancellation({ jiraKey, run }) {
      return cancellations.get(`${jiraKey}#${run}`) ?? null;
    },
    async escalateIncompleteRunCancellationsToKillSwitch() {},
    async requestCancellation(input) {
      cancellations.set(`${input.jiraKey}#${input.run}`, input);
      return { duplicate: false, record: input };
    },
    async registerLeadDispatch() {},
    async deleteLeadDispatch() {},
  };

  const mockTemporal = {
    workflow: {
      getHandle(workflowId) {
        return {
          async describe() {
            return { status: { name: 'RUNNING' }, runId: 'exec-1' };
          },
          async signal(name, payload) {
            signalsSent.push({ workflowId, name, payload });
          },
          async cancel() {
            signalsSent.push({ workflowId, name: 'cancel' });
          },
        };
      },
      async *list() {
        // already covered by activeLeadRuns
      },
    },
  };

  const mockPool = {
    async query() {
      return { rows: [] };
    },
  };

  const app = Fastify();
  await app.register(registerEmergencyControlsApi, {
    pool: mockPool,
    temporal: mockTemporal,
    cancellationStore: mockCancellationStore,
    emergencyControlsStore: mockStore,
  });

  // 1. Missing/wrong confirmation rejected
  const badConfirm = await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/emergency-pause',
    payload: { scope: 'global', actor: 'admin', confirmation: 'wrong' },
  });
  assert.equal(badConfirm.statusCode, 400);

  // 2. Confirmed global Emergency Pause signals active Run and reports Pausing
  const pauseRes = await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/emergency-pause',
    payload: { scope: 'global', actor: 'admin', confirmation: 'emergency-pause:global', reason: 'incident' },
  });
  assert.equal(pauseRes.statusCode, 202);
  const pauseBody = pauseRes.json();
  assert.equal(pauseBody.status, 'emergency-pausing');
  assert.equal(pauseBody.affectedCount, 1);
  assert.equal(signalsSent.length, 1);
  assert.equal(signalsSent[0].name, 'emergencyPause');

  // 3. Project Resume rejected while Global hold is active
  const blockedProjectResume = await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/resume',
    payload: { scope: 'project', projectKey: 'DEMO', actor: 'admin', confirmation: 'resume:DEMO' },
  });
  assert.equal(blockedProjectResume.statusCode, 409);

  // 4. Independent Project Pause Intake + Global Resume preserves Project hold
  await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/pause-intake',
    payload: { scope: 'project', projectKey: 'DEMO', actor: 'lead', confirmation: 'pause-intake:DEMO' },
  });
  const globalResumeRes = await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/resume',
    payload: { scope: 'global', actor: 'admin', confirmation: 'resume:global', defaultChoice: 'resume-from-checkpoint' },
  });
  assert.equal(globalResumeRes.statusCode, 200);
  const globalResumeBody = globalResumeRes.json();
  assert.equal(globalResumeBody.resumedRuns.length, 0);
  assert.equal(globalResumeBody.preservedByProjectHold.length, 1);
  assert.equal(globalResumeBody.preservedByProjectHold[0].jiraKey, 'DEMO-1');

  // 5. Project Resume lifts DEMO hold and resumes DEMO-1 from checkpoint
  const projectResumeRes = await app.inject({
    method: 'POST',
    url: '/api/emergency-controls/resume',
    payload: { scope: 'project', projectKey: 'DEMO', actor: 'lead', confirmation: 'resume:DEMO', defaultChoice: 'restart-from-plan' },
  });
  assert.equal(projectResumeRes.statusCode, 200);
  const projectResumeBody = projectResumeRes.json();
  assert.equal(projectResumeBody.resumedRuns.length, 1);
  assert.equal(projectResumeBody.resumedRuns[0].choice, 'restart-from-plan');
  assert.equal(signalsSent.at(-1).name, 'emergencyResume');
  assert.equal(signalsSent.at(-1).payload.choice, 'restart-from-plan');

  await app.close();
});

test('migration 043 defines durable control_holds, paused_runs, paused_run_children, and intake_hold_queue', async () => {
  const sql = await readFile(new URL('../db/043-intake-emergency-controls.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_holds/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_hold_events/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS paused_runs/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS paused_run_children/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS intake_hold_queue/);
  assert.match(sql, /'pause-intake', 'emergency-pause', 'emergency-stop', 'resume'/);
});

test('emergency status respects authenticated Project scope for holds, effective rows, paused runs, queue and audit events', async (t) => {
  const { createInMemoryAuthStore } = await import('../dist/auth-store.js');
  const { registerAuthGuard } = await import('../dist/auth-middleware.js');
  const authStore = createInMemoryAuthStore();
  const alpha = await authStore.createUser({ email: 'alpha-admin@example.test', displayName: 'Alpha', projectRoles: { ALPHA: 'admin' } });
  const global = await authStore.createUser({ email: 'global-admin@example.test', displayName: 'Global', globalRole: 'admin' });
  const alphaSession = await authStore.createSession({ userId: alpha.userId, provider: 'github' });
  const globalSession = await authStore.createSession({ userId: global.userId, provider: 'github' });
  const projectKeys = ['ALPHA', 'BETA'];
  const holds = [makeHold(), ...projectKeys.map(scopeKey => makeHold({ scope: 'project', scopeKey, reason: `${scopeKey}-sensitive` }))];
  const runs = projectKeys.map(projectKey => ({ projectKey, jiraKey: `${projectKey}-1`, run: 1 }));
  const queued = projectKeys.map(projectKey => ({ projectKey, jiraKey: `${projectKey}-2`, run: 1 }));
  const events = [{ scope: 'global', scopeKey: 'global', detail: { affectedRuns: ['ALPHA-1', 'BETA-1'] } }, ...projectKeys.map(scopeKey => ({ scope: 'project', scopeKey, detail: { sensitive: `${scopeKey}-audit` } }))];
  const app = Fastify(); t.after(() => app.close());
  await registerAuthGuard(app, { store: authStore });
  await app.register(registerEmergencyControlsApi, {
    pool: { query: async () => ({ rows: projectKeys.map(project_key => ({ project_key })) }) }, temporal: {}, cancellationStore: {},
    emergencyControlsStore: {
      listActiveHolds: async () => holds,
      listPausedRuns: async (filter) => runs.filter(run => !filter.projectKey || filter.projectKey === run.projectKey),
      listQueuedTasks: async (filter) => queued.filter(task => !filter.projectKey || filter.projectKey === task.projectKey),
      listRecentEvents: async () => events,
    },
  });
  const url = '/api/emergency-controls/status';
  const get = (session, query = '') => app.inject({ method: 'GET', url: url + query, headers: { cookie: `erwin_session=${session.rawToken}` } });
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  assert.equal((await get(alphaSession, '?projectKey=BETA')).statusCode, 403);
  for (const query of ['', '?projectKey=ALPHA']) {
    const response = await get(alphaSession, query); assert.equal(response.statusCode, 200);
    const json = response.json();
    assert.equal(json.globalHold.scope, 'global');
    assert.deepEqual(json.projectHolds.map(hold => hold.scopeKey), ['ALPHA']);
    assert.deepEqual(json.effectiveProjects.map(project => project.projectKey), ['ALPHA']);
    assert.deepEqual(json.pausedRuns.map(run => run.projectKey), ['ALPHA']);
    assert.deepEqual(json.queuedTasks.map(task => task.projectKey), ['ALPHA']);
    assert.deepEqual(json.recentEvents.map(event => event.scopeKey), ['ALPHA']);
    assert.ok(!response.body.includes('BETA'), 'unauthorized Project data cannot leak through any response field');
  }
  const full = await get(globalSession); assert.equal(full.statusCode, 200);
  const json = full.json();
  assert.deepEqual(json.projectHolds.map(hold => hold.scopeKey), projectKeys);
  assert.deepEqual(json.effectiveProjects.map(project => project.projectKey), projectKeys);
  assert.deepEqual(json.pausedRuns.map(run => run.projectKey), projectKeys);
  assert.deepEqual(json.queuedTasks.map(task => task.projectKey), projectKeys);
  assert.deepEqual(json.recentEvents.map(event => event.scopeKey), ['global', ...projectKeys]);
  const globalScoped = await get(globalSession, '?projectKey=ALPHA'); assert.equal(globalScoped.statusCode, 200);
  assert.ok(!globalScoped.body.includes('BETA'), 'explicit Project filter limits the full status response');
});
