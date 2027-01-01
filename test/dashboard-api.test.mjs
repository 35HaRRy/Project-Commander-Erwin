import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';

const { registerDashboardApi } = await import('../dist/dashboard-api.js');
const { registerAuthGuard } = await import('../dist/auth-middleware.js');
const { createInMemoryAuthStore } = await import('../dist/auth-store.js');

const fixedNow = new Date('2026-12-16T12:00:00.000Z');
const executionId = '4f341c33-ff90-4ece-9382-d3efb39d4f49';
const planSha = 'a'.repeat(64);
const headSha = '0123456789abcdef0123456789abcdef01234567';

function planRow(overrides = {}) {
  return {
    jira_key: 'ALPHA-101',
    run: 1,
    workflow_id: 'lead/ALPHA-101/1',
    execution_id: executionId,
    plan_sha256: planSha,
    created_at: new Date('2026-12-16T10:30:00.000Z'),
    plan: {
      specification: '# Plan\n\nAdd the queue.',
      acceptanceCriteria: ['Queue shows the decision'],
      intendedFiles: ['dashboard/src/App.tsx'],
      subtasks: [{ id: 'ui', files: ['dashboard/src/App.tsx'] }],
    },
    triage_outcome: {
      risk: { requiresPlanApproval: true },
    },
    ...overrides,
  };
}

function prRow(overrides = {}) {
  return {
    jira_key: 'BETA-42',
    run: 2,
    workflow_id: 'lead/BETA-42/2',
    execution_id: '5f341c33-ff90-4ece-9382-d3efb39d4f49',
    status: 'awaiting-decision',
    current_round: 1,
    pull_request: {
      number: 73,
      url: 'https://github.example.test/acme/project/pull/73',
      title: 'Reviewed implementation',
      branch: 'pc-erwin/beta-42/run-2',
    },
    rounds: [{
      round: 1,
      revision: headSha,
      requestedAt: '2026-12-16T09:00:00.000Z',
      status: 'awaiting-decision',
      evidence: {
        plan: {
          sha256: planSha,
          specification: '# Specification\n\nImplement it.',
          acceptanceCriteria: ['CI passes'],
          intendedFiles: ['src/feature.ts'],
          subtasks: [{ id: 'implementation', files: ['src/feature.ts'] }],
        },
        pullRequest: {
          number: 73,
          url: 'https://github.example.test/acme/project/pull/73',
          title: 'Reviewed implementation',
          branch: 'pc-erwin/beta-42/run-2',
          headSha,
        },
        ci: { status: 'verified', detail: 'CI passed', currentRound: 1, verifiedHeadSha: headSha, requiredChecks: [], rounds: [] },
        independentReview: { status: 'approved', detail: 'Approved', currentRound: 1, reviewedHeadSha: headSha, reviewerProvider: 'codex', reviewerTier: 'mid', rounds: [] },
      },
      decision: null,
      invalidatedAt: null,
      invalidationReason: null,
    }],
    approved_revision: null,
    approved_by: null,
    detail: 'PR approval is awaiting the supervisor',
    created_at: new Date('2026-12-16T08:55:00.000Z'),
    updated_at: new Date('2026-12-16T09:00:00.000Z'),
    ...overrides,
  };
}


function verificationRow(overrides = {}) {
  return {
    workflow_id: 'lead/BETA-42/2',
    execution_id: '5f341c33-ff90-4ece-9382-d3efb39d4f49',
    mode: 'simulated',
    status: 'blocked',
    current_round: 3,
    base_effort: 'medium',
    pull_request: { number: 73, url: 'https://example.test/pr/73', title: 'Reviewed implementation', branch: 'branch' },
    required_checks: [],
    rounds: [],
    detail: 'PR reached Blocked after the three-round verification limit',
    supervisor_escalation: null,
    created_at: new Date('2026-12-16T09:00:00.000Z'),
    updated_at: new Date('2026-12-16T10:00:00.000Z'),
    ...overrides,
  };
}

function poolWith({
  plans = [],
  approvals = [],
  projects = [],
  queuedTasks = [],
  timeline = [],
  planDetail = null,
  triageDetail = null,
  implementation = null,
  verification = null,
  review = null,
  approvalDetail = null,
  budgetAccounts = [],
  dailySpendRows = [],
  monthlySpendRows = [],
  budgetEvents = [],
  openBudgetDecisions = [],
  openDecisionRequests = openBudgetDecisions,
  budgetCheckpoints = [],
  approvedTaskIncreases = [],
  providerPolicies = [],
  providerSteps = [],
  providerNotifications = [],
} = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, values = []) {
      const text = String(sql);
      calls.push({ sql: text, values });
      if (text.includes('FROM project_lifecycle')) return { rows: projects };
      if (text.includes('FROM task_scheduler_tasks')) return { rows: queuedTasks };
      if (text.includes('FROM task_plans tp')) return { rows: plans };
      if (text.includes('FROM pr_approval_runs') && text.includes("status = 'awaiting-decision'")) return { rows: approvals };
      if (text.includes('FROM run_recovery_checkpoints')) return { rows: budgetCheckpoints };
      if (text.includes('FROM human_decision_requests')) {
        if (values.length >= 2) {
          return {
            rows: openBudgetDecisions.filter((row) => row.jira_key === values[0] && Number(row.run) === Number(values[1])),
          };
        }
        return { rows: openDecisionRequests };
      }
      if (text.includes('FROM lead_events_with_archive')) return { rows: timeline };
      if (text.includes('FROM run_pinned_versions')) return { rows: [] };
      if (text.includes('FROM task_plans') && text.includes('WHERE jira_key = $1 AND run = $2')) return { rows: planDetail ? [planDetail] : [] };
      if (text.includes('FROM triage_decisions') && text.includes('WHERE jira_key = $1 AND run = $2')) return { rows: triageDetail ? [triageDetail] : [] };
      if (text.includes('FROM implementation_runs')) return { rows: implementation ? [implementation] : [] };
      if (text.includes('FROM verification_runs')) return { rows: verification ? [verification] : [] };
      if (text.includes('FROM independent_review_runs')) return { rows: review ? [review] : [] };
      if (text.includes('FROM pr_approval_runs') && text.includes('WHERE jira_key = $1 AND run = $2')) return { rows: approvalDetail ? [approvalDetail] : [] };
      if (text.includes('FROM budget_accounts')) return { rows: budgetAccounts };
      if (text.includes('FROM task_budget_decisions')) {
        assert.ok(text.includes('SUM(increase_micros)'), 'task_budget_decisions query must use increase_micros column');
        assert.ok(text.includes("action = 'approve-increase'"), 'task_budget_decisions query must filter action = approve-increase');
        return { rows: approvedTaskIncreases };
      }
      if (text.includes('FROM step_budget_reservations') && text.includes('monthly_micros')) return { rows: monthlySpendRows };
      if (text.includes('FROM step_budget_reservations')) return { rows: dailySpendRows };
      if (text.includes('FROM budget_events')) return { rows: budgetEvents };
      if (text.includes('FROM provider_capacity_policies')) return { rows: providerPolicies };
      if (text.includes('FROM provider_capacity_steps')) return { rows: providerSteps };
      if (text.includes('FROM provider_capacity_notifications')) return { rows: providerNotifications };
      throw new Error(`Unexpected SQL: ${text}`);
    },
  };
}

async function dashboardApp(options) {
  const app = Fastify();
  await registerDashboardApi(app, {
    now: () => fixedNow,
    submitDecision: async () => ({ status: 'accepted', current: null }),
    ...options,
  });
  return app;
}

test('queue returns an empty project-filtered response with generated time', async () => {
  const app = await dashboardApp({ pool: poolWith() });
  const response = await app.inject({ method: 'GET', url: '/api/dashboard/queue?project=ALPHA' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    generatedAt: '2026-12-16T12:00:00.000Z',
    projects: [],
    items: [],
  });
});

test('queue projects pending risk-labelled plans and reviewed PRs with elapsed waits', async () => {
  const app = await dashboardApp({
    pool: poolWith({
      plans: [planRow(), planRow({
        jira_key: 'OTHER-9', execution_id: '6f341c33-ff90-4ece-9382-d3efb39d4f49',
        triage_outcome: { risk: { requiresPlanApproval: false } },
      })],
      approvals: [prRow()],
    }),
  });

  const response = await app.inject({ method: 'GET', url: '/api/dashboard/queue' });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(body.projects, ['ALPHA', 'BETA']);
  assert.equal(body.items.length, 2);
  const plan = body.items.find((item) => item.gate === 'plan-approval');
  assert.equal(plan.jiraKey, 'ALPHA-101');
  assert.equal(plan.projectKey, 'ALPHA');
  assert.equal(plan.revision, planSha);
  assert.equal(plan.decisionRound, 1);
  assert.equal(plan.waitingMs, 90 * 60 * 1000);
  assert.equal(plan.requestedAt, '2026-12-16T10:30:00.000Z');
  assert.deepEqual(plan.actions, ['approve', 'reject']);
  assert.match(plan.reason, /Risk-labelled Task plan/);
  assert.equal(plan.evidenceUrl, '/runs/ALPHA-101/1/plan');
  assert.equal(plan.title, 'Task plan aaaaaaaaaaaa');

  const pr = body.items.find((item) => item.gate === 'pr-approval');
  assert.equal(pr.jiraKey, 'BETA-42');
  assert.equal(pr.projectKey, 'BETA');
  assert.equal(pr.revision, headSha);
  assert.equal(pr.decisionRound, 1);
  assert.equal(pr.waitingMs, 3 * 60 * 60 * 1000);
  assert.equal(pr.title, 'Reviewed implementation');
  assert.equal(pr.evidenceUrl, '/runs/BETA-42/2/pr-approval');
  assert.match(pr.reason, /PR #73/);
});

test('queue filters items by project key', async () => {
  const app = await dashboardApp({ pool: poolWith({ plans: [planRow()], approvals: [prRow()] }) });
  const response = await app.inject({ method: 'GET', url: '/api/dashboard/queue?project=BETA' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().projects, ['ALPHA', 'BETA']);
  assert.deepEqual(response.json().items.map((item) => item.jiraKey), ['BETA-42']);
});

test('task detail aggregates real run evidence and pending decision state', async () => {
  const approval = prRow();
  const app = await dashboardApp({
    pool: poolWith({
      timeline: [
        { jiraKey: 'BETA-42', run: 2, workflowId: approval.workflow_id, executionId: approval.execution_id, stepNumber: 8, step: 'human-approval', outcome: 'started', occurredAt: '2026-12-16T09:00:00.000Z', durationMs: null, simulated: false, detail: 'Real execution started' },
      ],
      planDetail: {
        workflowId: approval.workflow_id,
        executionId: approval.execution_id,
        plannerAgent: 'claude-code',
        plannerMode: 'simulated',
        planSha256: planSha,
        plan: {
          specification: '# Specification\n\nImplement it.',
          acceptanceCriteria: ['CI passes'],
          intendedFiles: ['src/feature.ts'],
          subtasks: [{ id: 'implementation', files: ['src/feature.ts'] }],
        },
        appliedStandards: {},
        clarity: { status: 'complete', action: null, answer: null },
        writeScope: [],
        createdAt: '2026-12-16T08:00:00.000Z',
      },
      approvalDetail: approval,
      approvals: [approval],
    }),
  });

  const response = await app.inject({ method: 'GET', url: '/api/dashboard/tasks/BETA-42/2' });
  if (response.statusCode !== 200) console.error(response.body);
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.jiraKey, 'BETA-42');
  assert.equal(body.projectKey, 'BETA');
  assert.equal(body.status, 'Awaiting Human');
  assert.equal(body.currentStep, 'human-approval');
  assert.equal(body.pendingDecision.gate, 'pr-approval');
  assert.equal(body.pendingDecision.revision, headSha);
  assert.equal(body.plan.planSha256, planSha);
  assert.equal(body.prApproval.target.number, 73);
  assert.equal(body.prApproval.rounds[0].evidence.ci.status, 'verified');
  assert.equal(body.timeline.length, 1);
});



test('task detail projects canonical Blocked and Waiting statuses from lifecycle evidence', async () => {
  const timeline = [
    { jiraKey: 'BETA-42', run: 2, workflowId: 'lead/BETA-42/2', executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 6, step: 'verify', outcome: 'started', occurredAt: '2026-12-16T09:00:00.000Z', durationMs: null, simulated: false, detail: 'Verification started' },
  ];
  const blocked = await dashboardApp({ pool: poolWith({ timeline, verification: verificationRow() }) });
  const blockedResponse = await blocked.inject({ method: 'GET', url: '/api/dashboard/tasks/BETA-42/2' });
  assert.equal(blockedResponse.statusCode, 200);
  assert.equal(blockedResponse.json().status, 'Blocked');

  const waitingVerification = verificationRow({
    status: 'in-progress',
    current_round: 1,
    detail: 'CI verification is backing off before another attempt',
    rounds: [{
      round: 1,
      effort: 'medium',
      assessment: { headSha, status: 'retry', checks: [{ name: 'test', kind: 'tests', outcome: 'transient', detail: 'rate limited', url: null, observedAt: null, staleIgnored: 0 }], failures: [], retryReasons: ['test is transient'], staleIgnored: 0 },
      handoff: null,
      correction: null,
    }],
  });
  const waiting = await dashboardApp({ pool: poolWith({ timeline, verification: waitingVerification }) });
  const waitingResponse = await waiting.inject({ method: 'GET', url: '/api/dashboard/tasks/BETA-42/2' });
  assert.equal(waitingResponse.statusCode, 200);
  assert.equal(waitingResponse.json().status, 'Waiting');
});

test('queue ignores an awaiting round that is not the current PR approval round', async () => {
  const staleRoundApproval = prRow({
    current_round: 2,
    rounds: prRow().rounds.map((round) => ({ ...round, round: 1 })),
  });
  const app = await dashboardApp({ pool: poolWith({ approvals: [staleRoundApproval] }) });
  const response = await app.inject({ method: 'GET', url: '/api/dashboard/queue' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().items.length, 0);
});

test('dashboard reads require authentication and exclude unauthorized Projects when auth guard is active', async () => {
  const store = createInMemoryAuthStore();
  const viewer = await store.createUser({
    email: 'alpha-viewer@example.com',
    displayName: 'Alpha Viewer',
    projectRoles: { ALPHA: 'viewer' },
  });
  const session = await store.createSession({ userId: viewer.userId, provider: 'github' });
  const app = Fastify();
  await registerAuthGuard(app, { store });
  await registerDashboardApi(app, {
    pool: poolWith({ plans: [planRow()], approvals: [prRow()] }),
    submitDecision: async () => ({ status: 'accepted', current: null }),
    now: () => fixedNow,
  });

  // Unauthenticated reads rejected with 401
  for (const url of ['/api/dashboard/config', '/api/dashboard/queue', '/api/dashboard/tasks/ALPHA-101/1']) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 401, url);
  }

  // Authenticated ALPHA viewer sees only ALPHA items (BETA excluded) and cannot access BETA directly
  const queueResp = await app.inject({
    method: 'GET',
    url: '/api/dashboard/queue',
    headers: { cookie: `erwin_session=${session.rawToken}` },
  });
  assert.equal(queueResp.statusCode, 200);
  assert.deepEqual(queueResp.json().projects, ['ALPHA']);
  assert.equal(queueResp.json().items.length, 1);
  assert.equal(queueResp.json().items[0].jiraKey, 'ALPHA-101');

  const crossProject = await app.inject({
    method: 'GET',
    url: '/api/dashboard/tasks/BETA-42/2',
    headers: { cookie: `erwin_session=${session.rawToken}` },
  });
  assert.equal(crossProject.statusCode, 403);
  await app.close();
});

test('configuration exposes supervisor identity without leaking a per-process decisionToken', async () => {
  const configured = await dashboardApp({ pool: poolWith(), supervisor: 'U123456' });
  assert.deepEqual((await configured.inject({ method: 'GET', url: '/api/dashboard/config' })).json(), { supervisor: 'U123456', decisionToken: null });
  const local = await dashboardApp({ pool: poolWith() });
  assert.deepEqual((await local.inject({ method: 'GET', url: '/api/dashboard/config' })).json(), { supervisor: null, decisionToken: null });
});

test('decision posts require authenticated Operator session with CSRF and overwrite forged actor', async () => {
  const submitted = [];
  const store = createInMemoryAuthStore();
  const operator = await store.createUser({
    email: 'alpha-op@example.com',
    displayName: 'Alpha Operator',
    projectRoles: { ALPHA: 'operator' },
  });
  const session = await store.createSession({ userId: operator.userId, provider: 'github' });
  const app = Fastify();
  await registerAuthGuard(app, { store });
  await registerDashboardApi(app, {
    pool: poolWith(),
    submitDecision: async (reply) => {
      submitted.push(reply);
      return { status: 'accepted', current: null };
    },
    now: () => fixedNow,
  });
  const payload = {
    jiraKey: 'ALPHA-101', run: 1, executionId, gate: 'plan-approval', revision: planSha,
    actor: 'forged-owner@example.com', action: 'approve',
  };
  assert.equal((await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload })).statusCode, 401);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/dashboard/decisions', payload,
    headers: { cookie: `erwin_session=${session.rawToken}` },
  })).statusCode, 403);
  assert.equal(submitted.length, 0);

  const valid = await app.inject({
    method: 'POST', url: '/api/dashboard/decisions', payload,
    headers: { cookie: `erwin_session=${session.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': session.session.csrfToken },
  });
  assert.equal(valid.statusCode, 200);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].actor, 'alpha-op@example.com');
  await app.close();
});

test('decision replies are forwarded to the owning Lead without mutation', async () => {
  const submitted = [];
  const current = {
    gate: 'plan-approval', revision: planSha, actor: 'U123456', action: 'reject', reason: 'Missing rollback',
    decidedAt: '2026-12-16T12:00:00.000Z',
  };
  const app = await dashboardApp({
    pool: poolWith(),
    supervisor: 'U123456',
    submitDecision: async (reply) => {
      submitted.push(reply);
      return { status: 'accepted', current };
    },
  });
  const reply = {
    jiraKey: 'ALPHA-101', run: 1, executionId, gate: 'plan-approval', revision: planSha,
    actor: 'U123456', action: 'reject', reason: 'Missing rollback',
  };
  const response = await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload: reply });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'accepted', current });
  assert.deepEqual(submitted, [{ ...reply, decisionRound: 1 }]);
});

test('decision posts forward a Run-specific supervisor when a default supervisor is configured', async () => {
  const submitted = [];
  const app = await dashboardApp({
    pool: poolWith(),
    supervisor: 'USLACK',
    submitDecision: async (reply) => {
      submitted.push(reply);
      return reply.actor === 'URUN' ? { status: 'accepted', current: null } : { status: 'unauthorized' };
    },
  });
  const payload = {
    jiraKey: 'ALPHA-101', run: 1, executionId, gate: 'plan-approval', revision: planSha,
    actor: 'URUN', action: 'approve',
  };
  const response = await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(submitted, [{ ...payload, decisionRound: 1 }]);
  const wrongActor = await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload: { ...payload, actor: 'USLACK' } });
  assert.equal(wrongActor.statusCode, 403);
});

test('decision validation preserves reject reasons before Lead authorization', async () => {
  let calls = 0;
  const app = await dashboardApp({
    pool: poolWith(),
    supervisor: 'U123456',
    submitDecision: async () => {
      calls += 1;
      return { status: 'accepted', current: null };
    },
  });
  const base = {
    jiraKey: 'ALPHA-101', run: 1, executionId, gate: 'plan-approval', revision: planSha,
    actor: 'U123456', action: 'reject',
  };
  const missingReason = await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload: base });
  assert.equal(missingReason.statusCode, 400);
  const longReason = await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload: { ...base, reason: 'x'.repeat(501) } });
  assert.equal(longReason.statusCode, 400);
  assert.equal(calls, 0);
});

test('task detail rejects run numbers outside the PostgreSQL integer range before querying', async () => {
  const pool = poolWith({ timeline: [{ stepNumber: 1 }] });
  const app = await dashboardApp({ pool });
  const response = await app.inject({ method: 'GET', url: '/api/dashboard/tasks/ALPHA-101/2147483648' });
  assert.equal(response.statusCode, 400);
  assert.equal(pool.calls.some(({ sql }) => sql.includes('LIMIT 1')), false);
});

test('duplicate stale and invalid Lead results are returned for the dashboard to render', async () => {
  for (const status of ['duplicate', 'stale', 'invalid']) {
    const current = { actor: 'U123456', action: 'approve', decidedAt: '2026-12-16T11:00:00.000Z', gate: 'plan-approval', revision: planSha };
    const app = await dashboardApp({
      pool: poolWith(),
      submitDecision: async () => ({ status, current }),
    });
    const response = await app.inject({
      method: 'POST', url: '/api/dashboard/decisions',
      payload: {
        jiraKey: 'ALPHA-101', run: 1, executionId, gate: 'plan-approval', revision: planSha,
        actor: 'U123456', action: 'approve',
      },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status, current });
  }
});

test('health endpoint aggregates project-filtered Task counts, overdue decisions, stalled Runs and delivery rates', async () => {
  const { inMemoryTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  const overduePr = prRow({
    jira_key: 'BETA-42',
    run: 2,
    rounds: [{
      ...prRow().rounds[0],
      requestedAt: '2026-12-15T09:00:00.000Z',
    }],
  });
  const recentPlan = planRow({
    jira_key: 'ALPHA-101',
    run: 1,
    created_at: new Date('2026-12-16T10:30:00.000Z'),
  });

  const reportStore = inMemoryTaskPrReportStore([
    {
      jiraKey: 'BETA-42',
      run: 2,
      workflowId: 'lead/BETA-42/2',
      executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'BETA-42', run: 2, workflowId: 'lead/BETA-42/2', executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-15T08:00:00.000Z', durationMs: 100, detail: 'ok' },
        { jiraKey: 'BETA-42', run: 2, workflowId: 'lead/BETA-42/2', executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 8, step: 'human-approval', outcome: 'started', occurredAt: '2026-12-15T09:00:00.000Z', durationMs: null, detail: 'awaiting' },
      ],
      triageDecisions: [],
      budgetReservations: [],
      routingSessions: [],
      routingInterventions: [],
      implementation: { status: 'succeeded', pullRequest: { number: 73, url: 'https://example.test/pr/73', title: 'Reviewed implementation', branch: 'pc-erwin/beta-42/run-2' } },
      verification: { status: 'verified', currentRound: 1, rounds: [{ round: 1, assessment: { status: 'passed', failures: [] } }] },
      independentReview: { status: 'approved', currentRound: 1, rounds: [{ round: 1, review: { status: 'approved', findings: [] } }] },
      prApproval: null,
      humanDecisionRequests: [],
      humanDecisions: [],
      budgetDecisions: [],
      postMerge: null,
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    },
    {
      jiraKey: 'ALPHA-95',
      run: 1,
      workflowId: 'lead/ALPHA-95/1',
      executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'ALPHA-95', run: 1, workflowId: 'lead/ALPHA-95/1', executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-15T10:00:00.000Z', durationMs: 100, detail: 'ok' },
        { jiraKey: 'ALPHA-95', run: 1, workflowId: 'lead/ALPHA-95/1', executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 11, step: 'close', outcome: 'succeeded', occurredAt: '2026-12-15T11:00:00.000Z', durationMs: 50, detail: 'closed' },
      ],
      triageDecisions: [],
      budgetReservations: [],
      routingSessions: [],
      routingInterventions: [],
      implementation: { status: 'succeeded', pullRequest: { number: 68, url: 'https://example.test/pr/68', title: 'Isolate queue', branch: 'pc-erwin/alpha-95/run-1' } },
      verification: {
        status: 'verified',
        currentRound: 2,
        rounds: [
          { round: 1, assessment: { status: 'retry', failures: [{ name: 'test', kind: 'deterministic', cause: 'assertion', detail: 'failed' }] } },
          { round: 2, assessment: { status: 'passed', failures: [] } },
        ],
        supervisorEscalation: { reason: 'retry-limit', detail: 'Escalated once', surfacedAt: '2026-12-15T10:30:00.000Z' },
      },
      independentReview: null,
      prApproval: null,
      humanDecisionRequests: [],
      humanDecisions: [],
      budgetDecisions: [],
      postMerge: { status: 'succeeded', pullRequest: { number: 68, url: 'https://example.test/pr/68', title: 'Isolate queue', branch: 'pc-erwin/alpha-95/run-1' }, mergeCommitSha: 'abc1234', mergedAt: '2026-12-15T10:55:00.000Z' },
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    },
    {
      jiraKey: 'ALPHA-108',
      run: 1,
      workflowId: 'lead/ALPHA-108/1',
      executionId: '7f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'ALPHA-108', run: 1, workflowId: 'lead/ALPHA-108/1', executionId: '7f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 5, step: 'implement', outcome: 'started', occurredAt: '2026-12-16T11:18:00.000Z', durationMs: null, detail: 'running' },
      ],
      triageDecisions: [],
      budgetReservations: [],
      routingSessions: [],
      routingInterventions: [],
      implementation: null,
      verification: null,
      independentReview: null,
      prApproval: null,
      humanDecisionRequests: [],
      humanDecisions: [],
      budgetDecisions: [],
      postMerge: null,
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    },
  ]);

  const stuckWorkStore = {
    async listActive() {
      return [{
        incidentId: 'inc-alpha-108',
        jiraKey: 'ALPHA-108',
        run: 1,
        workflowId: 'lead/ALPHA-108/1',
        executionId: '7f341c33-ff90-4ece-9382-d3efb39d4f49',
        step: 'implement',
        activityId: 'implement-1',
        activityType: 'runImplementation',
        status: 'alerting',
        reason: 'delayed-heartbeat',
        lastHeartbeatAt: '2026-12-16T11:48:00.000Z',
        activityStartedAt: '2026-12-16T11:18:00.000Z',
        heartbeatAgeMs: 12 * 60 * 1000,
        elapsedMs: 42 * 60 * 1000,
        firstDetectedAt: '2026-12-16T11:48:00.000Z',
        lastEvaluatedAt: '2026-12-16T12:00:00.000Z',
        lastAlertedAt: '2026-12-16T11:48:00.000Z',
        alertCount: 2,
        suppressedCount: 0,
        recoveredAt: null,
        recoveryDetail: null,
        diagnosticLinks: {},
        detail: 'No heartbeat for 12m',
        createdAt: '2026-12-16T11:48:00.000Z',
        updatedAt: '2026-12-16T12:00:00.000Z',
      }];
    },
  };

  const app = await dashboardApp({
    pool: poolWith({
      plans: [recentPlan],
      approvals: [overduePr],
      projects: [
        { project_key: 'ALPHA', repository: 'acme/alpha', lifecycle_status: 'active', intake_enabled: true },
        { project_key: 'BETA', repository: 'acme/beta', lifecycle_status: 'active', intake_enabled: true },
      ],
    }),
    reportStore,
    stuckWorkStore,
  });

  const allRes = await app.inject({ method: 'GET', url: '/api/dashboard/health' });
  assert.equal(allRes.statusCode, 200);
  const all = allRes.json();
  assert.equal(all.generatedAt, '2026-12-16T12:00:00.000Z');
  assert.deepEqual(all.projects, ['ALPHA', 'BETA']);
  assert.equal(all.waitingDecisions.length, 2);
  assert.equal(all.waitingDecisions.find((item) => item.jiraKey === 'BETA-42').overdue, true);
  assert.equal(all.waitingDecisions.find((item) => item.jiraKey === 'ALPHA-101').overdue, false);
  assert.equal(all.stalledRuns.length, 1);
  assert.equal(all.stalledRuns[0].jiraKey, 'ALPHA-108');
  assert.equal(all.stalledRuns[0].taskHref, '/dashboard/tasks/ALPHA-108/1');
  assert.equal(all.deliveryRates.firstPassCi.numerator, 1);
  assert.equal(all.deliveryRates.firstPassCi.denominator, 2);
  assert.equal(all.deliveryRates.merge.numerator, 1);
  assert.equal(all.deliveryRates.merge.denominator, 1);
  assert.equal(all.deliveryRates.escalation.numerator, 1);
  assert.equal(all.deliveryRates.escalation.denominator, 3);
  assert.equal(all.taskCounts.totalTasks, 3);
  assert.equal(all.taskCounts.byStatus['Awaiting Human'], 1);
  assert.equal(all.taskCounts.byStatus['In Progress'], 1);
  assert.equal(all.taskCounts.byStatus.Done, 1);

  const betaRes = await app.inject({ method: 'GET', url: '/api/dashboard/health?project=BETA' });
  assert.equal(betaRes.statusCode, 200);
  const beta = betaRes.json();
  assert.equal(beta.selectedProject, 'BETA');
  assert.deepEqual(beta.projects, ['ALPHA', 'BETA']);
  assert.equal(beta.waitingDecisions.length, 1);
  assert.equal(beta.waitingDecisions[0].jiraKey, 'BETA-42');
  assert.equal(beta.waitingDecisions[0].overdue, true);
  assert.equal(beta.stalledRuns.length, 0);
  assert.equal(beta.deliveryRates.firstPassCi.numerator, 1);
  assert.equal(beta.deliveryRates.firstPassCi.denominator, 1);
  assert.equal(beta.taskCounts.totalTasks, 1);

  const invalidProject = await app.inject({
    method: 'GET',
    url: '/api/dashboard/health?project=bad-project',
  });
  assert.equal(invalidProject.statusCode, 400);

  const longProjectKey = 'LONG_PROJECT_KEY_WITH_UP_TO_40_CHARS_123';
  assert.equal(longProjectKey.length, 40);
  const longProject = await app.inject({
    method: 'GET',
    url: `/api/dashboard/health?project=${longProjectKey}`,
  });
  assert.equal(longProject.statusCode, 200);
  assert.equal(longProject.json().selectedProject, longProjectKey);
});

test('health endpoint classifies blocked verification/review Runs as Blocked in active WIP even after failed step events', async () => {
  const { inMemoryTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  const reportStore = inMemoryTaskPrReportStore([
    {
      jiraKey: 'ALPHA-201',
      run: 1,
      workflowId: 'lead/ALPHA-201/1',
      executionId: '8f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'ALPHA-201', run: 1, workflowId: 'lead/ALPHA-201/1', executionId: '8f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 6, step: 'verify', outcome: 'failed', occurredAt: '2026-12-16T11:00:00.000Z', durationMs: 100, detail: 'blocked after retries' },
      ],
      triageDecisions: [],
      budgetReservations: [],
      routingSessions: [],
      routingInterventions: [],
      implementation: null,
      verification: { status: 'blocked', currentRound: 3, rounds: [] },
      independentReview: null,
      prApproval: null,
      humanDecisionRequests: [],
      humanDecisions: [],
      budgetDecisions: [],
      postMerge: null,
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    },
  ]);

  const app = await dashboardApp({
    pool: poolWith(),
    reportStore,
    stuckWorkStore: { async listActive() { return []; } },
  });

  const res = await app.inject({ method: 'GET', url: '/api/dashboard/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.taskCounts.byStatus.Blocked, 1);
  assert.equal(body.taskCounts.byStatus.Failed, 0);
  assert.equal(body.taskCounts.activeWip, 1);
});

test('health endpoint classifies unanswered clarity-gate requests as Awaiting Human', async () => {
  const { inMemoryTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  const reportStore = inMemoryTaskPrReportStore([
    {
      jiraKey: 'ALPHA-202',
      run: 1,
      workflowId: 'lead/ALPHA-202/1',
      executionId: '9f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'ALPHA-202', run: 1, workflowId: 'lead/ALPHA-202/1', executionId: '9f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 3, step: 'clarity-gate', outcome: 'started', occurredAt: '2026-12-16T11:00:00.000Z', durationMs: null, detail: 'waiting for clarification' },
      ],
      triageDecisions: [],
      budgetReservations: [],
      routingSessions: [],
      routingInterventions: [],
      implementation: null,
      verification: null,
      independentReview: null,
      prApproval: null,
      humanDecisionRequests: [
        { gate: 'clarity-gate', revision: 'rev-1', decisionRound: 1, requestedAt: '2026-12-16T11:00:00.000Z' },
      ],
      humanDecisions: [],
      budgetDecisions: [],
      postMerge: null,
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    },
  ]);

  const app = await dashboardApp({
    pool: poolWith({openDecisionRequests: [{
      jira_key: 'ALPHA-202', run: 1, execution_id: '9f341c33-ff90-4ece-9382-d3efb39d4f49',
      gate: 'clarity-gate', revision: 'rev-1', decision_round: 1, requested_at: '2026-12-16T11:00:00.000Z',
    }]}),
    reportStore,
    stuckWorkStore: { async listActive() { return []; } },
  });

  const res = await app.inject({ method: 'GET', url: '/api/dashboard/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.taskCounts.byStatus['Awaiting Human'], 1);
  assert.equal(body.taskCounts.byStatus['In Progress'], 0);
});

test('health endpoint ignores superseded approval requests once a replacement revision is answered', async () => {
  const { inMemoryTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  const reportStore = inMemoryTaskPrReportStore([
    {
      jiraKey: 'ALPHA-203',
      run: 1,
      workflowId: 'lead/ALPHA-203/1',
      executionId: 'af341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'ALPHA-203', run: 1, workflowId: 'lead/ALPHA-203/1', executionId: 'af341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 9, step: 'merge', outcome: 'started', occurredAt: '2026-12-16T11:30:00.000Z', durationMs: null, detail: 'merging approved revision' },
      ],
      triageDecisions: [],
      budgetReservations: [],
      routingSessions: [],
      routingInterventions: [],
      implementation: null,
      verification: null,
      independentReview: null,
      prApproval: null,
      humanDecisionRequests: [
        { gate: 'pr-approval', revision: 'rev-1', decisionRound: 1, requestedAt: '2026-12-16T10:00:00.000Z' },
        { gate: 'pr-approval', revision: 'rev-2', decisionRound: 2, requestedAt: '2026-12-16T11:00:00.000Z' },
        { gate: 'clarity-gate', revision: 'c-1', decisionRound: 1, requestedAt: '2026-12-16T09:00:00.000Z' },
        { gate: 'clarity-gate', revision: 'c-2', decisionRound: 2, requestedAt: '2026-12-16T09:10:00.000Z' },
      ],
      humanDecisions: [
        { gate: 'pr-approval', revision: 'rev-2', decisionRound: 2, action: 'approve', actor: 'supervisor', decidedAt: '2026-12-16T11:15:00.000Z' },
        { gate: 'clarity-gate', revision: 'c-2', decisionRound: 2, action: 'answer', actor: 'supervisor', decidedAt: '2026-12-16T09:15:00.000Z' },
      ],
      budgetDecisions: [],
      postMerge: null,
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    },
  ]);

  const app = await dashboardApp({
    pool: poolWith(),
    reportStore,
    stuckWorkStore: { async listActive() { return []; } },
  });

  const res = await app.inject({ method: 'GET', url: '/api/dashboard/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.taskCounts.byStatus['Awaiting Human'], 0);
  assert.equal(body.taskCounts.byStatus['In Progress'], 1);
});

test('health endpoint includes queued scheduler Tasks in Ready and total Task counts', async () => {
  const { inMemoryTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  const app = await dashboardApp({
    pool: poolWith({
      queuedTasks: [
        { jira_key: 'GAMMA-12', run: 1, project_key: 'GAMMA', ready_at: '2026-12-16T11:45:00.000Z' },
      ],
    }),
    reportStore: inMemoryTaskPrReportStore([]),
    stuckWorkStore: { async listActive() { return []; } },
  });

  const res = await app.inject({ method: 'GET', url: '/api/dashboard/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.projects, ['GAMMA']);
  assert.equal(body.taskCounts.totalTasks, 1);
  assert.equal(body.taskCounts.byStatus.Ready, 1);
  assert.equal(body.taskCounts.activeWip, 0);
  assert.equal(body.projectSummaries[0].totalTasks, 1);
});

test('budgets endpoint aggregates daily/monthly spend, measured vs estimated provider quotas, blocked reservations, timed waits vs approvals, and project filters', async () => {
  const pool = poolWith({
    projects: [
      { project_key: 'ALPHA', repository: 'acme/alpha', lifecycle_status: 'active', intake_enabled: true },
      { project_key: 'BETA', repository: 'acme/beta', lifecycle_status: 'active', intake_enabled: true },
    ],
    approvals: [prRow()],
    budgetAccounts: [
      {
        account_id: 'global:stage1',
        scope: 'global',
        parent_account_id: null,
        initial_ceiling_micros: '250000000',
        ceiling_micros: '250000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '12000000',
        spent_micros: '148500000',
        subscription_spent_micros: '118500000',
        api_spent_micros: '30000000',
      },
      {
        account_id: 'project:ALPHA',
        scope: 'project',
        parent_account_id: 'global:stage1',
        initial_ceiling_micros: '120000000',
        ceiling_micros: '120000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '6000000',
        spent_micros: '108500000',
        subscription_spent_micros: '84500000',
        api_spent_micros: '24000000',
      },
      {
        account_id: 'project:BETA',
        scope: 'project',
        parent_account_id: 'global:stage1',
        initial_ceiling_micros: '100000000',
        ceiling_micros: '100000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '6000000',
        spent_micros: '40000000',
        subscription_spent_micros: '34000000',
        api_spent_micros: '6000000',
      },
      {
        account_id: 'task:ALPHA-108',
        scope: 'task',
        parent_account_id: 'project:ALPHA',
        initial_ceiling_micros: '15000000',
        ceiling_micros: '15000000',
        buffer_percent: 0,
        current_period: '2026-12',
        reserved_micros: '1500000',
        spent_micros: '13500000',
        subscription_spent_micros: '11000000',
        api_spent_micros: '2500000',
      },
    ],
    dailySpendRows: [
      { project_key: 'ALPHA', billing_mode: 'subscription', total_micros: '19200000' },
      { project_key: 'ALPHA', billing_mode: 'api', total_micros: '5600000' },
      { project_key: 'BETA', billing_mode: 'subscription', total_micros: '11400000' },
    ],
    budgetEvents: [
      {
        event_id: '108',
        account_id: 'task:ALPHA-108',
        jira_key: 'ALPHA-108',
        run: 1,
        step_number: 5,
        event_type: 'approval-required',
        amount_micros: '3500000',
        detail: {
          step: 'implement',
          provider: 'claude-code',
          billingMode: 'subscription',
          requiredIncreaseMicros: 2_000_000,
          committedMicros: 15_000_000,
          ceilingMicros: 15_000_000,
        },
        occurred_at: new Date('2026-12-16T11:20:00.000Z'),
      },
    ],
    openBudgetDecisions: [
      {
        jira_key: 'ALPHA-108',
        run: 1,
        execution_id: '6f341c33-ff90-4ece-9382-d3efb39d4f49',
        gate: 'task-budget',
        revision: '5-2000000-15000000',
        decision_round: 1,
        requested_at: new Date('2026-12-16T11:20:00.000Z'),
      },
    ],
    providerPolicies: [
      {
        provider: 'claude-code',
        billing_choice: 'subscription',
        quota_source: 'provider-reading',
        five_hour_limit_tokens: '500000',
        five_hour_used_tokens: '410000',
        five_hour_window_started_at: new Date('2026-12-16T09:00:00.000Z'),
        five_hour_reset_at: new Date('2026-12-16T14:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '2000000',
        weekly_used_tokens: '1240000',
        week_started_at: new Date('2026-12-12T06:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-19T06:00:00.000Z'),
        weekly_full_until: null,
        pace_buffer_percent: 5,
        pace_status: 'awaiting-decision',
        active_pace_decision: null,
        pace_decision_actor: null,
        pace_decision_reason: null,
        pace_decided_at: null,
        last_reading_at: new Date('2026-12-16T11:56:00.000Z'),
      },
      {
        provider: 'codex',
        billing_choice: 'subscription',
        quota_source: 'token-estimate',
        five_hour_limit_tokens: '300000',
        five_hour_used_tokens: '300000',
        five_hour_window_started_at: new Date('2026-12-16T10:00:00.000Z'),
        five_hour_reset_at: new Date('2026-12-16T15:00:00.000Z'),
        five_hour_full_until: new Date('2026-12-16T15:00:00.000Z'),
        weekly_limit_tokens: '1500000',
        weekly_used_tokens: '640000',
        week_started_at: new Date('2026-12-12T06:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-19T06:00:00.000Z'),
        weekly_full_until: null,
        pace_buffer_percent: 5,
        pace_status: 'within-pace',
        active_pace_decision: null,
        pace_decision_actor: null,
        pace_decision_reason: null,
        pace_decided_at: null,
        last_reading_at: null,
      },
    ],
    providerSteps: [
      {
        step_check_id: 'cap-beta-42',
        jira_key: 'BETA-42',
        run: 2,
        step_number: 7,
        requested_provider: 'codex',
        assigned_provider: 'codex',
        billing_choice: 'subscription',
        estimated_tokens: '65000',
        decision_status: 'wait',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:35:00.000Z'),
      },
      {
        step_check_id: 'cap-alpha-101',
        jira_key: 'ALPHA-101',
        run: 1,
        step_number: 4,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '90000',
        decision_status: 'paused-for-pace-decision',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:42:00.000Z'),
      },
      {
        step_check_id: 'cap-running-1',
        jira_key: 'ALPHA-105',
        run: 1,
        step_number: 3,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '40000',
        decision_status: 'allowed',
        lifecycle_status: 'running',
        started_at: new Date('2026-12-16T11:50:00.000Z'),
      },
    ],
    providerNotifications: [
      {
        notification_id: 'notif-1',
        provider: 'claude-code',
        event_type: 'weekly-pace-exceeded',
        billing_choice: 'subscription',
        reason: 'Weekly usage exceeded elapsed-week pace',
        reset_at: new Date('2026-12-19T06:00:00.000Z'),
        fallback_provider: null,
        created_at: new Date('2026-12-16T11:42:00.000Z'),
      },
    ],
  });

  const app = await dashboardApp({ pool });
  const allRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(allRes.statusCode, 200);
  const all = allRes.json();

  assert.equal(all.generatedAt, '2026-12-16T12:00:00.000Z');
  assert.equal(all.periodMonth, '2026-12');
  assert.equal(all.dayUtc, '2026-12-16');
  assert.equal(all.selectedProject, null);
  assert.deepEqual(all.projects, ['ALPHA', 'BETA']);
  assert.equal(all.spendSummary.dailySpendMicros, 36_200_000);
  assert.equal(all.spendSummary.dailySubscriptionMicros, 30_600_000);
  assert.equal(all.spendSummary.dailyApiMicros, 5_600_000);
  assert.equal(all.spendSummary.monthlySpendMicros, 148_500_000);
  assert.equal(all.spendSummary.remainingGlobalMicros, 89_500_000);
  assert.equal(all.spendSummary.remainingProjectMicros, 59_500_000);
  assert.equal(all.spendSummary.newTasksAllowed, false);

  const claude = all.providerQuotas.find((p) => p.provider === 'claude-code');
  const codex = all.providerQuotas.find((p) => p.provider === 'codex');
  assert.equal(claude.quotaSource, 'provider-reading');
  assert.equal(claude.waitKind, 'human-approval');
  assert.equal(claude.runningStepsCount, 1);
  assert.equal(claude.interactiveReserveTokens, 400_000);
  assert.equal(claude.agentWeeklyLimitTokens, 1_600_000);
  assert.equal(codex.quotaSource, 'token-estimate');
  assert.equal(codex.waitKind, 'timed-wait');
  assert.equal(codex.nextResetAt, '2026-12-16T15:00:00.000Z');

  assert.equal(all.blockedReservations.length, 3);
  const budgetBlock = all.blockedReservations.find((item) => item.source === 'budget');
  const timedWait = all.blockedReservations.find((item) => item.waitKind === 'timed-wait');
  const paceBlock = all.blockedReservations.find((item) => item.reasonCode === 'weekly-pace-exceeded');
  assert.equal(budgetBlock.waitKind, 'human-approval');
  assert.equal(budgetBlock.pendingDecisionHref, '/dashboard/tasks/ALPHA-108/1');
  assert.equal(budgetBlock.requiredIncreaseMicros, 2_000_000);
  assert.equal(timedWait.jiraKey, 'BETA-42');
  assert.equal(timedWait.retryAfter, '2026-12-16T15:00:00.000Z');
  assert.equal(timedWait.pendingDecisionHref, null);
  assert.equal(paceBlock.waitKind, 'human-approval');
  assert.equal(paceBlock.pendingDecisionHref, '#pace-decision-claude-code');

  assert.ok(all.pendingDecisions.some((item) => item.kind === 'budget-approval' && item.jiraKey === 'ALPHA-108'));
  assert.ok(all.pendingDecisions.some((item) => item.kind === 'pace-decision' && item.provider === 'claude-code'));
  assert.ok(all.pendingDecisions.some((item) => item.kind === 'task-gate' && item.jiraKey === 'BETA-42'));

  // Project-filtered view
  const betaRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets?project=BETA' });
  assert.equal(betaRes.statusCode, 200);
  const beta = betaRes.json();
  assert.equal(beta.selectedProject, 'BETA');
  assert.equal(beta.spendSummary.dailySpendMicros, 11_400_000);
  assert.equal(beta.spendSummary.monthlySpendMicros, 40_000_000);
  assert.equal(beta.spendSummary.remainingProjectMicros, 54_000_000);
  assert.equal(beta.spendSummary.newTasksAllowed, true);
  assert.equal(beta.budgetAccounts.some((a) => a.accountId === 'project:ALPHA'), false);
  assert.equal(beta.budgetAccounts.some((a) => a.accountId === 'project:BETA'), true);
  assert.equal(beta.blockedReservations.length, 1);
  assert.equal(beta.blockedReservations[0].jiraKey, 'BETA-42');
});

test('budgets endpoint returns empty projection when no budget or provider capacity records exist', async () => {
  const app = await dashboardApp({ pool: poolWith() });
  const res = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.budgetAccounts.length, 0);
  assert.equal(body.providerQuotas.length, 0);
  assert.equal(body.blockedReservations.length, 0);
  assert.equal(body.pendingDecisions.length, 0);
  assert.equal(body.spendSummary.dailySpendMicros, 0);
  assert.equal(body.spendSummary.monthlySpendMicros, 0);
});

test('pace decision endpoint rejects expired weekly pace decisions with 409 after weekly reset', async () => {
  const pool = poolWith({
    providerPolicies: [
      {
        provider: 'claude-code',
        billing_choice: 'subscription',
        quota_source: 'provider-reading',
        five_hour_limit_tokens: '1000000',
        five_hour_used_tokens: '500000',
        five_hour_window_started_at: new Date('2026-12-16T08:00:00.000Z'),
        five_hour_reset_at: new Date('2026-12-16T13:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '10000000',
        weekly_used_tokens: '6500000',
        week_started_at: new Date('2026-12-09T00:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-16T00:00:00.000Z'),
        weekly_full_until: null,
        pace_buffer_percent: 15,
        pace_status: 'awaiting-decision',
        active_pace_decision: null,
        pace_decision_actor: null,
        pace_decision_reason: null,
        pace_decided_at: null,
        last_reading_at: new Date('2026-12-15T23:50:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });

  // GET budgets resets expired weekly pace to within-pace
  const getRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.json().providerQuotas[0].paceStatus, 'within-pace');

  // POST pace-decision rejects the stale form with 409
  const postRes = await app.inject({
    method: 'POST',
    url: '/api/dashboard/budgets/pace-decision',
    payload: {
      provider: 'claude-code',
      decision: 'stop-all-new-work',
      actor: 'operator@example.test',
    },
  });
  assert.equal(postRes.statusCode, 409);
  assert.match(postRes.json().message, /no longer pending/i);
});

test('task detail surfaces open task-budget approvals and budgets omits failed parent/step ceiling blocks from pending decisions', async () => {
  const pool = poolWith({
    budgetEvents: [
      {
        event_id: 80,
        account_id: 'task:ALPHA-108',
        jira_key: 'ALPHA-108',
        run: 1,
        step_number: 5,
        event_type: 'approval-required',
        amount_micros: '3000000',
        detail: { requiredIncreaseMicros: 2_000_000, committedMicros: 15_000_000, ceilingMicros: 15_000_000 },
        occurred_at: new Date('2026-12-16T11:40:00.000Z'),
      },
      {
        event_id: 81,
        account_id: 'task:ALPHA-109',
        jira_key: 'ALPHA-109',
        run: 1,
        step_number: 4,
        event_type: 'parent-ceiling-blocked',
        amount_micros: '5000000',
        detail: { committedMicros: 120_000_000, ceilingMicros: 120_000_000 },
        occurred_at: new Date('2026-12-16T11:45:00.000Z'),
      },
    ],
    openBudgetDecisions: [
      {
        jira_key: 'ALPHA-108',
        run: 1,
        execution_id: '6f341c33-ff90-4ece-9382-d3efb39d4f49',
        gate: 'task-budget',
        revision: '5-2000000-15000000',
        decision_round: 1,
        requested_at: new Date('2026-12-16T11:40:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });

  // Budgets endpoint only lists ALPHA-108 as a pending decision, not failed ALPHA-109 parent-ceiling-blocked
  const budgetsRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(budgetsRes.statusCode, 200);
  const budgetsBody = budgetsRes.json();
  const alpha108Block = budgetsBody.blockedReservations.find((b) => b.jiraKey === 'ALPHA-108');
  const alpha109Block = budgetsBody.blockedReservations.find((b) => b.jiraKey === 'ALPHA-109');
  assert.equal(alpha108Block.pendingDecisionHref, '/dashboard/tasks/ALPHA-108/1');
  assert.equal(alpha109Block.pendingDecisionHref, null);
  assert.equal(budgetsBody.pendingDecisions.filter((d) => d.kind === 'budget-approval').length, 1);
  assert.equal(budgetsBody.pendingDecisions[0].jiraKey, 'ALPHA-108');

  // Task detail returns the pending task-budget decision so DecisionPanel can approve or reject it
  const detailRes = await app.inject({ method: 'GET', url: '/api/dashboard/tasks/ALPHA-108/1' });
  assert.equal(detailRes.statusCode, 200);
  const detailBody = detailRes.json();
  assert.equal(detailBody.status, 'Awaiting Human');
  assert.equal(detailBody.pendingDecision.kind, 'budget');
  assert.equal(detailBody.pendingDecision.gate, 'task-budget');
  assert.deepEqual(detailBody.pendingDecision.actions, ['approve', 'reject']);
});

test('budgets hides retried blocked steps, reports zero remaining on full provider windows, and uses weekly reset for weekly-reserve waits', async () => {
  const pool = poolWith({
    providerPolicies: [
      {
        provider: 'claude-code',
        billing_choice: 'subscription',
        quota_source: 'provider-reading',
        five_hour_limit_tokens: '500000',
        five_hour_used_tokens: '200000',
        five_hour_window_started_at: new Date('2026-12-16T09:00:00.000Z'),
        five_hour_reset_at: new Date('2026-12-16T14:00:00.000Z'),
        five_hour_full_until: new Date('2026-12-16T14:00:00.000Z'),
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '750000',
        week_started_at: new Date('2026-12-12T06:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-19T06:00:00.000Z'),
        weekly_full_until: null,
        pace_buffer_percent: 5,
        pace_status: 'within-pace',
        active_pace_decision: null,
        pace_decision_actor: null,
        pace_decision_reason: null,
        pace_decided_at: null,
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
      },
      {
        provider: 'codex',
        billing_choice: 'subscription',
        quota_source: 'token-estimate',
        five_hour_limit_tokens: '500000',
        five_hour_used_tokens: '200000',
        five_hour_window_started_at: new Date('2026-12-16T09:00:00.000Z'),
        five_hour_reset_at: new Date('2026-12-16T14:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '750000',
        week_started_at: new Date('2026-12-12T06:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-19T06:00:00.000Z'),
        weekly_full_until: null,
        pace_buffer_percent: 5,
        pace_status: 'within-pace',
        active_pace_decision: null,
        pace_decision_actor: null,
        pace_decision_reason: null,
        pace_decided_at: null,
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
      },
    ],
    providerSteps: [
      // Earlier blocked attempt for ALPHA-201 step 3, superseded by a completed retry
      {
        step_check_id: 'cap-old-blocked',
        jira_key: 'ALPHA-201',
        run: 1,
        step_number: 3,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '30000',
        decision_status: 'wait',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:00:00.000Z'),
      },
      {
        step_check_id: 'cap-retried-ok',
        jira_key: 'ALPHA-201',
        run: 1,
        step_number: 3,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '30000',
        decision_status: 'allowed',
        lifecycle_status: 'completed',
        started_at: new Date('2026-12-16T11:10:00.000Z'),
      },
      // Step that crosses agentWeeklyLimitTokens (800k) with 750k used + 80k estimated = 830k while 5h has room
      {
        step_check_id: 'cap-weekly-reserve',
        jira_key: 'ALPHA-202',
        run: 1,
        step_number: 4,
        requested_provider: 'codex',
        assigned_provider: 'codex',
        billing_choice: 'subscription',
        estimated_tokens: '80000',
        decision_status: 'wait',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:50:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });
  const res = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(res.statusCode, 200);
  const body = res.json();

  // BUG_0006: five_hour_full_until forces remainingFiveHourTokens to 0 even when used < limit
  assert.equal(body.providerQuotas[0].remainingFiveHourTokens, 0);

  // BUG_0004: ALPHA-201 retried step is not shown as blocked
  assert.equal(body.blockedReservations.some((b) => b.jiraKey === 'ALPHA-201'), false);

  // BUG_0005: ALPHA-202 crossing weekly interactive reserve gets weekly reset retry time
  const weeklyBlock = body.blockedReservations.find((b) => b.jiraKey === 'ALPHA-202');
  assert.ok(weeklyBlock);
  assert.equal(weeklyBlock.reasonCode, 'interactive-reserve-reached');
  assert.equal(weeklyBlock.retryAfter, '2026-12-19T06:00:00.000Z');
});

test('budgets includes approved Task increases in effective balance and sums/matches multiple global accounts accurately', async () => {
  const pool = poolWith({
    budgetAccounts: [
      {
        account_id: 'global:east',
        scope: 'global',
        parent_account_id: null,
        initial_ceiling_micros: '100000000',
        ceiling_micros: '100000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '0',
        spent_micros: '30000000',
        subscription_spent_micros: '30000000',
        api_spent_micros: '0',
      },
      {
        account_id: 'global:west',
        scope: 'global',
        parent_account_id: null,
        initial_ceiling_micros: '200000000',
        ceiling_micros: '200000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '10000000',
        spent_micros: '50000000',
        subscription_spent_micros: '40000000',
        api_spent_micros: '10000000',
      },
      {
        account_id: 'project:WEST',
        scope: 'project',
        parent_account_id: 'global:west',
        initial_ceiling_micros: '80000000',
        ceiling_micros: '80000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '10000000',
        spent_micros: '50000000',
        subscription_spent_micros: '40000000',
        api_spent_micros: '10000000',
      },
      {
        account_id: 'task:WEST-9',
        scope: 'task',
        parent_account_id: 'project:WEST',
        initial_ceiling_micros: '10000000',
        ceiling_micros: '10000000',
        buffer_percent: 0,
        current_period: '2026-12',
        reserved_micros: '0',
        spent_micros: '10000000',
        subscription_spent_micros: '10000000',
        api_spent_micros: '0',
      },
    ],
    approvedTaskIncreases: [
      { task_account_id: 'task:WEST-9', approved_increase_micros: '5000000' },
    ],
  });
  const app = await dashboardApp({ pool });

  // All projects: sums BOTH global:east ($30) + global:west ($50) = $80 spent, $70 + $140 = $210 remaining
  const allRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(allRes.statusCode, 200);
  const allBody = allRes.json();
  assert.equal(allBody.spendSummary.monthlySpendMicros, 80_000_000);
  assert.equal(allBody.spendSummary.remainingGlobalMicros, 210_000_000);

  // BUG_0007: task:WEST-9 includes its $5 approved increase (effective ceiling $15, remaining $5, not exhausted)
  const taskAccount = allBody.budgetAccounts.find((a) => a.accountId === 'task:WEST-9');
  assert.equal(taskAccount.ceilingMicros, 15_000_000);
  assert.equal(taskAccount.remainingMicros, 5_000_000);
  assert.equal(taskAccount.exhausted, false);

  // BUG_0008: filtering to WEST matches global:west ($140 remaining), NOT global:east ($70 remaining)
  const westRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets?project=WEST' });
  assert.equal(westRes.statusCode, 200);
  const westBody = westRes.json();
  assert.equal(westBody.spendSummary.remainingGlobalMicros, 140_000_000);
  assert.deepEqual(
    westBody.budgetAccounts.filter((a) => a.scope === 'global').map((a) => a.accountId),
    ['global:west'],
  );
});

test('budgets project filter retains shared differently-named project and global budgets funding its tasks', async () => {
  const pool = poolWith({
    budgetAccounts: [
      {
        account_id: 'global:shared-platform',
        scope: 'global',
        parent_account_id: null,
        initial_ceiling_micros: '300000000',
        ceiling_micros: '300000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '0',
        spent_micros: '100000000',
        subscription_spent_micros: '100000000',
        api_spent_micros: '0',
      },
      {
        account_id: 'project:platform-pool',
        scope: 'project',
        parent_account_id: 'global:shared-platform',
        initial_ceiling_micros: '120000000',
        ceiling_micros: '120000000',
        buffer_percent: 10,
        current_period: '2026-12',
        reserved_micros: '0',
        spent_micros: '40000000',
        subscription_spent_micros: '40000000',
        api_spent_micros: '0',
      },
      {
        account_id: 'task:OPS-12',
        scope: 'task',
        parent_account_id: 'project:platform-pool',
        initial_ceiling_micros: '15000000',
        ceiling_micros: '15000000',
        buffer_percent: 0,
        current_period: '2026-12',
        reserved_micros: '0',
        spent_micros: '5000000',
        subscription_spent_micros: '5000000',
        api_spent_micros: '0',
      },
      {
        account_id: 'task:OPS-11',
        scope: 'task',
        parent_account_id: 'project:platform-pool',
        initial_ceiling_micros: '15000000',
        ceiling_micros: '15000000',
        buffer_percent: 0,
        current_period: '2026-11',
        reserved_micros: '0',
        spent_micros: '9000000',
        subscription_spent_micros: '9000000',
        api_spent_micros: '0',
      },
    ],
    monthlySpendRows: [
      { project_key: 'OPS', billing_mode: 'subscription', monthly_micros: '7000000' },
      { project_key: 'CORE', billing_mode: 'subscription', monthly_micros: '33000000' },
    ],
  });
  const app = await dashboardApp({ pool });

  const opsRes = await app.inject({ method: 'GET', url: '/api/dashboard/budgets?project=OPS' });
  assert.equal(opsRes.statusCode, 200);
  const opsBody = opsRes.json();
  // Uses settled current-month reservations for OPS ($7), excluding CORE ($33) and prior-month spend
  assert.equal(opsBody.spendSummary.monthlySpendMicros, 7_000_000);
  assert.equal(opsBody.spendSummary.remainingGlobalMicros, 200_000_000);
  assert.equal(opsBody.spendSummary.remainingProjectMicros, 80_000_000);
  assert.deepEqual(
    opsBody.budgetAccounts.map((a) => a.accountId),
    ['global:shared-platform', 'project:platform-pool', 'task:OPS-12', 'task:OPS-11'],
  );
});

test('budgets prefers five-hour retry time when both five-hour and weekly reserve are crossed and hides expired pace waits', async () => {
  const pool = poolWith({
    providerPolicies: [
      {
        provider: 'codex',
        billing_choice: 'subscription',
        quota_source: 'token-estimate',
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
        five_hour_limit_tokens: '100000',
        five_hour_used_tokens: '90000',
        five_hour_reset_at: new Date('2026-12-16T15:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '795000',
        week_started_at: new Date('2026-12-13T00:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-20T00:00:00.000Z'),
        weekly_full_until: null,
        interactive_reserve_percent: 20,
        pace_buffer_percent: 10,
        pace_status: 'within-pace',
        active_pace_decision: null,
        pace_decided_by: null,
        pace_decided_at: null,
      },
      {
        provider: 'claude-code',
        billing_choice: 'subscription',
        quota_source: 'provider-reading',
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
        five_hour_limit_tokens: '100000',
        five_hour_used_tokens: '10000',
        five_hour_reset_at: new Date('2026-12-16T15:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '100000',
        week_started_at: new Date('2026-12-08T00:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-15T00:00:00.000Z'),
        weekly_full_until: null,
        interactive_reserve_percent: 20,
        pace_buffer_percent: 10,
        pace_status: 'awaiting-decision',
        active_pace_decision: null,
        pace_decided_by: null,
        pace_decided_at: null,
      },
    ],
    providerSteps: [
      {
        step_check_id: 201,
        jira_key: 'BETA-50',
        run: 1,
        step_number: 2,
        requested_provider: 'codex',
        assigned_provider: 'codex',
        billing_choice: 'subscription',
        estimated_tokens: '20000',
        decision_status: 'limit-blocked',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:50:00.000Z'),
      },
      {
        step_check_id: 202,
        jira_key: 'ALPHA-99',
        run: 1,
        step_number: 1,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '5000',
        decision_status: 'paused-for-pace-decision',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-14T20:00:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });
  const res = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(res.statusCode, 200);
  const body = res.json();

  // Five-hour limit takes precedence over weekly reserve (matches evaluateProviderCapacity)
  const beta50 = body.blockedReservations.find((b) => b.jiraKey === 'BETA-50');
  assert.ok(beta50);
  assert.equal(beta50.reasonCode, 'five-hour-window-full');
  assert.equal(beta50.retryAfter, '2026-12-16T15:00:00.000Z');

  // Expired pace wait after weekly_reset_at is omitted instead of linking to a hidden form
  assert.equal(body.blockedReservations.find((b) => b.jiraKey === 'ALPHA-99'), undefined);
});

test('task detail formats fractional-cent task-budget increases without rounding to $0.00', async () => {
  const pool = poolWith({
    openBudgetDecisions: [
      {
        jira_key: 'ALPHA-115',
        run: 1,
        execution_id: '7a9d35b1-7f4e-4d1c-91a6-57cc9a9f3e21',
        gate: 'task-budget',
        revision: '3-2500-15000000',
        decision_round: 1,
        requested_at: new Date('2026-12-16T11:50:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });
  const res = await app.inject({ method: 'GET', url: '/api/dashboard/tasks/ALPHA-115/1' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.ok(body.pendingDecision);
  assert.equal(body.pendingDecision.title, 'Task budget increase approval (+$0.0025)');
  assert.match(body.pendingDecision.reason, /\+\$0\.0025/);
});

test('budgets ignores expired full_until timestamps for retryAfter and keeps pace-stopped steps visible until weekly reset', async () => {
  const pool = poolWith({
    providerPolicies: [
      {
        provider: 'codex',
        billing_choice: 'subscription',
        quota_source: 'token-estimate',
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
        five_hour_limit_tokens: '100000',
        five_hour_used_tokens: '95000',
        five_hour_reset_at: new Date('2026-12-16T15:00:00.000Z'),
        five_hour_full_until: new Date('2026-12-16T11:00:00.000Z'), // expired!
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '100000',
        week_started_at: new Date('2026-12-13T00:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-20T00:00:00.000Z'),
        weekly_full_until: null,
        interactive_reserve_percent: 20,
        pace_buffer_percent: 10,
        pace_status: 'within-pace',
        active_pace_decision: null,
        pace_decided_by: null,
        pace_decided_at: null,
      },
      {
        provider: 'claude-code',
        billing_choice: 'subscription',
        quota_source: 'provider-reading',
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
        five_hour_limit_tokens: '100000',
        five_hour_used_tokens: '10000',
        five_hour_reset_at: new Date('2026-12-16T15:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '400000',
        week_started_at: new Date('2026-12-13T00:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-20T00:00:00.000Z'),
        weekly_full_until: null,
        interactive_reserve_percent: 20,
        pace_buffer_percent: 10,
        pace_status: 'decided',
        active_pace_decision: 'stop-all-new-work',
        pace_decided_by: 'operator@example.test',
        pace_decided_at: new Date('2026-12-16T11:30:00.000Z'),
      },
    ],
    providerSteps: [
      {
        step_check_id: 301,
        jira_key: 'BETA-60',
        run: 1,
        step_number: 2,
        requested_provider: 'codex',
        assigned_provider: 'codex',
        billing_choice: 'subscription',
        estimated_tokens: '10000',
        decision_status: 'limit-blocked',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:50:00.000Z'),
      },
      {
        step_check_id: 302,
        jira_key: 'ALPHA-120',
        run: 1,
        step_number: 1,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '5000',
        decision_status: 'paused-for-pace-decision',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:20:00.000Z'),
      },
      {
        step_check_id: 303,
        jira_key: 'ALPHA-120',
        run: 1,
        step_number: 1,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '5000',
        decision_status: 'stopped-by-pace-decision',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:35:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });
  const res = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(res.statusCode, 200);
  const body = res.json();

  // Expired five_hour_full_until must NOT be returned; falls back to five_hour_reset_at
  const beta60 = body.blockedReservations.find((b) => b.jiraKey === 'BETA-60');
  assert.ok(beta60);
  assert.equal(beta60.retryAfter, '2026-12-16T15:00:00.000Z');

  // Repeated blocked checks for ALPHA-120 step 1 are deduplicated to one stopped-by-pace-decision wait
  const alpha120Matches = body.blockedReservations.filter((b) => b.jiraKey === 'ALPHA-120');
  assert.equal(alpha120Matches.length, 1);
  const alpha120 = alpha120Matches[0];
  assert.equal(alpha120.waitKind, 'timed-wait');
  assert.equal(alpha120.reasonCode, 'stopped-by-pace-decision');
  assert.equal(alpha120.retryAfter, '2026-12-20T00:00:00.000Z');
  assert.equal(alpha120.pendingDecisionHref, null);
});

test('budgets does not let a cleared pace pause hide an active quota wait for the same step', async () => {
  const pool = poolWith({
    providerPolicies: [
      {
        provider: 'claude-code',
        billing_choice: 'subscription',
        quota_source: 'provider-reading',
        last_reading_at: new Date('2026-12-16T11:55:00.000Z'),
        five_hour_limit_tokens: '500000',
        five_hour_used_tokens: '100000',
        five_hour_reset_at: new Date('2026-12-16T15:00:00.000Z'),
        five_hour_full_until: null,
        weekly_limit_tokens: '1000000',
        weekly_used_tokens: '800000',
        week_started_at: new Date('2026-12-13T00:00:00.000Z'),
        weekly_reset_at: new Date('2026-12-20T00:00:00.000Z'),
        weekly_full_until: null,
        interactive_reserve_percent: 20,
        pace_buffer_percent: 10,
        pace_status: 'decided',
        active_pace_decision: 'continue-past-pace',
        pace_decided_by: 'operator@example.test',
        pace_decided_at: new Date('2026-12-16T11:45:00.000Z'),
      },
    ],
    providerSteps: [
      {
        step_check_id: 401,
        jira_key: 'ALPHA-130',
        run: 1,
        step_number: 2,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '5000',
        decision_status: 'limit-blocked',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:40:00.000Z'),
      },
      {
        step_check_id: 402,
        jira_key: 'ALPHA-130',
        run: 1,
        step_number: 2,
        requested_provider: 'claude-code',
        assigned_provider: 'claude-code',
        billing_choice: 'subscription',
        estimated_tokens: '5000',
        decision_status: 'paused-for-pace-decision',
        lifecycle_status: 'blocked',
        started_at: new Date('2026-12-16T11:42:00.000Z'),
      },
    ],
  });
  const app = await dashboardApp({ pool });
  const res = await app.inject({ method: 'GET', url: '/api/dashboard/budgets' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  const alpha130 = body.blockedReservations.find((b) => b.jiraKey === 'ALPHA-130');
  assert.ok(alpha130);
  assert.equal(alpha130.reasonCode, 'interactive-reserve-reached');
  assert.equal(alpha130.retryAfter, '2026-12-20T00:00:00.000Z');
});

test('reports endpoint returns project-filtered run reports, usage, role scorecard, scorecard-to-run trace, and routing proposal PR', async () => {
  const proposalId = '11111111-2222-4333-8444-555555555555';
  const runEvidenceByKey = new Map([
    ['BETA-42#2', {
      jiraKey: 'BETA-42',
      run: 2,
      workflowId: 'lead/BETA-42/2',
      executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'BETA-42', run: 2, workflowId: 'lead/BETA-42/2', executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-11-18T08:00:00.000Z', durationMs: 1000, detail: 'Intake' },
        { jiraKey: 'BETA-42', run: 2, workflowId: 'lead/BETA-42/2', executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 5, step: 'implement', outcome: 'succeeded', occurredAt: '2026-11-18T09:00:00.000Z', durationMs: 2_820_000, detail: 'Implemented' },
        { jiraKey: 'BETA-42', run: 2, workflowId: 'lead/BETA-42/2', executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 11, step: 'close', outcome: 'succeeded', occurredAt: '2026-11-18T14:25:00.000Z', durationMs: 5000, detail: 'Closed' },
      ],
      triageDecisions: [
        { decisionPoint: 'triage', outcome: { workType: 'standard-feature', risk: { isRisky: true, label: 'high-risk' }, executionMode: { mode: 'native' }, routing: { tier: 'top', effort: 'high', model: 'Opus', provider: 'claude-code' } } },
      ],
      budgetReservations: [
        { reservationId: 'res-b1', jiraKey: 'BETA-42', run: 2, stepNumber: 5, step: 'implement', actualCostMicros: 9_800_000, status: 'settled', terminalOutcome: 'succeeded', provider: 'claude-code', model: 'Opus', inputTokens: 410_000, outputTokens: 135_000 },
      ],
      routingSessions: [
        { sessionId: 'sess-b1', jiraKey: 'BETA-42', run: 2, stepNumber: 5, role: 'implementer', attemptNumber: 1, round: 1, tier: 'top', effort: 'high', model: 'Opus', provider: 'claude-code', status: 'completed' },
      ],
      routingInterventions: [],
      implementation: {
        status: 'completed',
        pullRequest: { number: 73, url: 'https://github.example.test/acme/beta/pull/73', title: 'Harden retry serialization', branch: 'pc-erwin/beta-42/run-2', headSha, changedFiles: ['src/a.ts', 'src/b.ts'], linesAdded: 120, linesDeleted: 30 },
      },
      verification: {
        status: 'verified',
        currentRound: 2,
        rounds: [
          { round: 1, assessment: { headSha, status: 'retry', failures: [{ name: 'test', kind: 'tests', cause: 'deterministic', detail: 'failed' }] } },
          { round: 2, assessment: { headSha, status: 'verified', failures: [] } },
        ],
      },
      independentReview: {
        status: 'approved',
        currentRound: 3,
        reviewerProvider: 'codex',
        rounds: [
          { round: 1, review: { status: 'changes-requested', findings: [{ severity: 'major', detail: 'Fix race' }] } },
          { round: 2, review: { status: 'changes-requested', findings: [{ severity: 'minor', detail: 'Add test' }] } },
          { round: 3, review: { status: 'approved', findings: [] } },
        ],
      },
      prApproval: null,
      humanDecisionRequests: [
        { gate: 'pr-approval', revision: headSha, decisionRound: 1, requestedAt: '2026-11-18T10:00:00.000Z' },
      ],
      humanDecisions: [
        { gate: 'pr-approval', revision: headSha, decisionRound: 1, actor: 'supervisor', action: 'approve', reason: null, decidedAt: '2026-11-18T13:30:00.000Z' },
      ],
      budgetDecisions: [],
      postMerge: {
        status: 'completed',
        mergeEvent: {
          pullRequest: { number: 73, url: 'https://github.example.test/acme/beta/pull/73', title: 'Harden retry serialization', branch: 'pc-erwin/beta-42/run-2', headSha },
          mergedAt: '2026-11-18T14:20:00.000Z',
        },
        metrics: { changedFiles: ['src/a.ts', 'src/b.ts'], linesAdded: 120, linesDeleted: 30, outcome: 'merged' },
      },
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    }],
    ['ALPHA-108#1', {
      jiraKey: 'ALPHA-108',
      run: 1,
      workflowId: 'lead/ALPHA-108/1',
      executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49',
      leadEvents: [
        { jiraKey: 'ALPHA-108', run: 1, workflowId: 'lead/ALPHA-108/1', executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-11-21T09:15:00.000Z', durationMs: 1000, detail: 'Intake' },
        { jiraKey: 'ALPHA-108', run: 1, workflowId: 'lead/ALPHA-108/1', executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 5, step: 'implement', outcome: 'succeeded', occurredAt: '2026-11-21T10:00:00.000Z', durationMs: 1_200_000, detail: 'Implemented' },
        { jiraKey: 'ALPHA-108', run: 1, workflowId: 'lead/ALPHA-108/1', executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49', stepNumber: 11, step: 'close', outcome: 'succeeded', occurredAt: '2026-11-21T11:30:00.000Z', durationMs: 5000, detail: 'Closed' },
      ],
      triageDecisions: [
        { decisionPoint: 'triage', outcome: { workType: 'standard-feature', risk: { isRisky: false }, executionMode: { mode: 'native' }, routing: { tier: 'mid', effort: 'medium', model: 'Sonnet', provider: 'claude-code' } } },
      ],
      budgetReservations: [
        { reservationId: 'res-a1', jiraKey: 'ALPHA-108', run: 1, stepNumber: 5, step: 'implement', actualCostMicros: 3_400_000, status: 'settled', terminalOutcome: 'succeeded', provider: 'claude-code', model: 'Sonnet', inputTokens: 165_000, outputTokens: 52_000 },
      ],
      routingSessions: [],
      routingInterventions: [],
      implementation: {
        status: 'completed',
        pullRequest: { number: 114, url: 'https://github.example.test/acme/alpha/pull/114', title: 'Add replay guard', branch: 'pc-erwin/alpha-108/run-1', headSha },
      },
      verification: { status: 'verified', currentRound: 1, rounds: [{ round: 1, assessment: { headSha, status: 'verified', failures: [] } }] },
      independentReview: { status: 'approved', currentRound: 1, reviewerProvider: 'codex', rounds: [{ round: 1, review: { status: 'approved', findings: [] } }] },
      prApproval: null,
      humanDecisionRequests: [{ gate: 'pr-approval', revision: headSha, decisionRound: 1, requestedAt: '2026-11-21T10:30:00.000Z' }],
      humanDecisions: [{ gate: 'pr-approval', revision: headSha, decisionRound: 1, actor: 'supervisor', action: 'approve', reason: null, decidedAt: '2026-11-21T11:00:00.000Z' }],
      budgetDecisions: [],
      postMerge: {
        status: 'completed',
        mergeEvent: {
          pullRequest: { number: 114, url: 'https://github.example.test/acme/alpha/pull/114', title: 'Add replay guard', branch: 'pc-erwin/alpha-108/run-1', headSha },
          mergedAt: '2026-11-21T11:25:00.000Z',
        },
        metrics: { changedFiles: ['src/guard.ts'], linesAdded: 40, linesDeleted: 2, outcome: 'merged' },
      },
      cancellation: null,
      memoryProposals: [],
      skillInvocations: [],
    }],
  ]);

  const reportStore = {
    async listRunKeys({ project } = {}) {
      const keys = [{ jiraKey: 'ALPHA-108', run: 1 }, { jiraKey: 'BETA-42', run: 2 }];
      return project ? keys.filter((k) => k.jiraKey.startsWith(`${project}-`)) : keys;
    },
    async readRunEvidence({ jiraKey, run }) {
      return runEvidenceByKey.get(`${jiraKey}#${run}`) ?? null;
    },
    async recordSkillInvocation() {
      throw new Error('not used');
    },
  };

  const scorecardReport = {
    schemaVersion: 1,
    executionPolicy: 'rule-based',
    month: '2026-11',
    period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' },
    runs: ['ALPHA-108#1', 'BETA-42#2'],
    totals: { runCount: 2, mergedPullRequests: 2, excludedSimulatedRuns: 0 },
    rows: [
      {
        role: 'implementer',
        tier: 'top',
        model: 'Opus',
        provider: 'claude-code',
        runs: ['BETA-42#2'],
        runCount: 1,
        mergedPullRequests: 1,
        costMicros: 9_800_000,
        costMeasuredRuns: 1,
        costPerMergedPrMicros: 9_800_000,
        firstPassCi: { passed: 0, measured: 1, rate: 0 },
        rework: { totalRounds: 3, averagePerRun: 3 },
        findingsBySeverity: { critical: 0, major: 1, minor: 1, note: 0, total: 2 },
        escalations: { total: 0, averagePerRun: 0 },
        modelEscalations: 0,
      },
    ],
    routingReview: [
      {
        role: 'implementer',
        status: 'change-recommended',
        current: { agent: 'claude-code', model: 'Opus', accountAlias: 'claude-team' },
        proposed: { agent: 'claude-code', model: 'Sonnet', accountAlias: 'claude-team' },
        reasons: ['Cost per merged PR is at least 10% lower without a quality regression.'],
        evidence: { current: null, proposed: null },
      },
    ],
    stage1Agreement: [],
  };

  const customPool = {
    async query(sql, values = []) {
      const text = String(sql);
      if (text.includes('FROM project_lifecycle')) {
        return { rows: [{ project_key: 'ALPHA' }, { project_key: 'BETA' }] };
      }
      if (text.includes('FROM role_scorecards scorecard LEFT JOIN routing_update_proposals')) {
        return { rows: [{ month: '2026-11', generatedAt: new Date('2026-12-01T01:00:00.000Z'), proposalId }] };
      }
      if (text.includes('FROM role_scorecards WHERE month = $1')) {
        return values[0] === '2026-11'
          ? { rows: [{ report: scorecardReport, generated_by: 'monthly-job', generated_at: new Date('2026-12-01T01:00:00.000Z') }] }
          : { rows: [] };
      }
      if (text.includes('FROM routing_update_proposals proposal')) {
        return values[0] === '2026-11'
          ? {
              rows: [{
                proposal_id: proposalId,
                month: '2026-11',
                baseline_version_id: null,
                baseline_assignments: {},
                assignments: {},
                changes: scorecardReport.routingReview,
                summary: 'Switch default implementer to Sonnet',
                created_at: new Date('2026-12-01T01:05:00.000Z'),
                review_status: 'pending-approval',
              }],
            }
          : { rows: [] };
      }
      if (text.includes('FROM agent_assignment_versions')) {
        return {
          rows: [{
            version_id: proposalId,
            scope_type: 'global',
            project_key: null,
            status: 'pending-approval',
            assignments: {},
            project_policy: null,
            pull_request: { url: 'https://github.example.test/acme/pc-erwin/pull/204', number: 204, title: 'Switch implementer to Sonnet' },
            summary: 'Switch default implementer to Sonnet',
            created_by: 'supervisor',
            created_at: new Date('2026-12-01T01:10:00.000Z'),
            approved_by: null,
            approved_at: null,
            activated_at: null,
            activated_by: null,
            superseded_at: null,
          }],
        };
      }
      return { rows: [] };
    },
  };

  const app = await dashboardApp({ pool: customPool, reportStore });

  const allRes = await app.inject({ method: 'GET', url: '/api/dashboard/reports' });
  assert.equal(allRes.statusCode, 200);
  const all = allRes.json();
  assert.equal(all.generatedAt, '2026-12-16T12:00:00.000Z');
  assert.deepEqual(all.projects, ['ALPHA', 'BETA']);
  assert.equal(all.selectedMonth, '2026-11');
  assert.equal(all.runs.length, 2);
  assert.equal(all.runs[0].jiraKey, 'BETA-42', 'costliest run is listed first');
  assert.equal(all.runs[0].costMicros, 9_800_000);
  assert.equal(all.runs[0].humanWaitingTimeMs, 3.5 * 60 * 60 * 1000);
  assert.equal(all.runs[0].reviewRounds, 3);
  assert.equal(all.runs[0].pullRequest.number, 73);
  assert.equal(all.scorecard.month, '2026-11');
  assert.equal(all.scorecard.rows[0].matchedRuns[0].runKey, 'BETA-42#2');
  assert.equal(all.scorecard.rows[0].matchedRuns[0].prNumber, 73);
  assert.equal(all.scorecard.proposal.status, 'pending-approval');
  assert.equal(all.scorecard.proposal.pullRequest.number, 204);

  // Project filter
  const betaRes = await app.inject({ method: 'GET', url: '/api/dashboard/reports?project=BETA' });
  assert.equal(betaRes.statusCode, 200);
  const beta = betaRes.json();
  assert.equal(beta.selectedProject, 'BETA');
  assert.deepEqual(beta.projects, ['ALPHA', 'BETA']);
  assert.equal(beta.runs.length, 1);
  assert.equal(beta.runs[0].jiraKey, 'BETA-42');
});

test('queue includes the four missing gates, prioritizes rollback ahead of older decisions, and exposes exact request evidence', async () => {
  const request = (gate, overrides = {}) => ({
    jira_key: 'ALPHA-101', run: 1, execution_id: executionId,
    workflow_id: 'jira-lead/ALPHA-101/1', gate,
    revision: 'bound-revision', decision_round: 2,
    requested_at: new Date('2026-12-16T11:50:00.000Z'),
    ...overrides,
  });
  const app = await dashboardApp({ pool: poolWith({
    plans: [planRow()], approvals: [prRow()],
    openDecisionRequests: [
      request('clarity-gate', { reason: 'What are the acceptance criteria?', actions: ['grill', 'start-as-is'] }),
      request('dependency-approval', { jira_key: 'ALPHA-102', reason: 'Add dependency xyz', actions: ['approve', 'reject'] }),
      request('task-budget', { jira_key: 'ALPHA-103', revision: '5-2000000-15000000' }),
      request('rollback-approval', { jira_key: 'ALPHA-104', reason: 'Rollback to safe revision' }),
    ],
  }) });
  const response = await app.inject({ method: 'GET', url: '/api/dashboard/queue' });
  assert.equal(response.statusCode, 200);
  const items = response.json().items;
  assert.equal(items[0].gate, 'rollback-approval');
  assert.equal(items.length, 6);
  const clarity = items.find(item => item.gate === 'clarity-gate');
  assert.deepEqual(clarity.actions, ['grill', 'start-as-is']);
  assert.equal(clarity.reason, 'What are the acceptance criteria?');
  assert.equal(clarity.workflowId, 'jira-lead/ALPHA-101/1');
  assert.equal(clarity.decisionRound, 2);
  assert.equal(items.find(item => item.gate === 'dependency-approval').reason, 'Add dependency xyz');
  assert.match(items.find(item => item.gate === 'task-budget').title, /\$2\.00/);
  await app.close();
});

test('queue shows current budget recovery checkpoints without exposing a generic approve button', async () => {
  const checkpoint = {
    jira_key: 'ALPHA-109', run: 4, workflow_id: 'jira-lead/ALPHA-109/4',
    execution_id: executionId, checkpoint_id: 'budget:2:1',
    detail: 'Task budget limit reached', step: 'plan', step_number: 2,
    required_budget_increase_micros: 100, budget_hold: {scope: 'task'},
    created_at: new Date('2026-12-16T11:00:00.000Z'),
  };
  const app = await dashboardApp({ pool: poolWith({ budgetCheckpoints: [checkpoint] }) });
  const queue = await app.inject({ method: 'GET', url: '/api/dashboard/queue' });
  assert.equal(queue.statusCode, 200);
  const item = queue.json().items[0];
  assert.equal(item.kind, 'budget-hold');
  assert.equal(item.revision, 'budget:2:1');
  assert.equal(item.executionId, executionId);
  assert.deepEqual(item.actions, []);
  const detail = await app.inject({ method: 'GET', url: '/api/dashboard/tasks/ALPHA-109/4' });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().pendingDecision.revision, 'budget:2:1');
  await app.close();
});

test('plan queue exposes the actual current durable approval round, even for an identical plan revision', async () => {
  const app = await dashboardApp({pool: poolWith({plans: [planRow({
    decision_round: 3, requested_at: new Date('2026-12-16T11:25:00.000Z'),
  })]})});
  const queue = await app.inject({method: 'GET', url: '/api/dashboard/queue'});
  assert.equal(queue.statusCode, 200);
  assert.equal(queue.json().items[0].decisionRound, 3);
  assert.equal(queue.json().items[0].requestedAt, '2026-12-16T11:25:00.000Z');
  await app.close();
});

test('review discussion queue exposes reviewed SHA and never offers a direct approval', async () => {
  const app = await dashboardApp({ pool: poolWith({openDecisionRequests:[{
    jira_key: 'ALPHA-101', run: 1, execution_id: executionId, workflow_id: 'jira-lead/ALPHA-101/1',
    gate: 'review-discussion', revision:'a'.repeat(40), decision_round:2,
    requested_at:new Date('2026-12-16T11:50:00.000Z'), reason:'Reviewer requires clarification',
    actions:['approve','grill','reject'],
  }]}) });
  const response=await app.inject({method:'GET',url:'/api/dashboard/queue'});
  assert.equal(response.statusCode,200);
  const item=response.json().items.find(i=>i.gate==='review-discussion');
  assert.equal(item.kind,'review-discussion');
  assert.equal(item.revision,'a'.repeat(40));
  assert.equal(item.decisionRound,2);
  assert.deepEqual(item.actions,['grill','reject']);
  assert.equal(item.evidenceUrl,'/dashboard/tasks/ALPHA-101/1');
  await app.close();
});
