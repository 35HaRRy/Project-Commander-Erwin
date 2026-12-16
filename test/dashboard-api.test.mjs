import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';

const { registerDashboardApi } = await import('../dist/dashboard-api.js');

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

function poolWith({ plans = [], approvals = [], timeline = [], planDetail = null, triageDetail = null, implementation = null, verification = null, review = null, approvalDetail = null } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, values = []) {
      const text = String(sql);
      calls.push({ sql: text, values });
      if (text.includes('FROM task_plans tp')) return { rows: plans };
      if (text.includes('FROM pr_approval_runs') && text.includes("status = 'awaiting-decision'")) return { rows: approvals };
      if (text.includes('FROM lead_events_with_archive')) return { rows: timeline };
      if (text.includes('FROM run_pinned_versions')) return { rows: [] };
      if (text.includes('FROM task_plans') && text.includes('WHERE jira_key = $1 AND run = $2')) return { rows: planDetail ? [planDetail] : [] };
      if (text.includes('FROM triage_decisions') && text.includes('WHERE jira_key = $1 AND run = $2')) return { rows: triageDetail ? [triageDetail] : [] };
      if (text.includes('FROM implementation_runs')) return { rows: implementation ? [implementation] : [] };
      if (text.includes('FROM verification_runs')) return { rows: verification ? [verification] : [] };
      if (text.includes('FROM independent_review_runs')) return { rows: review ? [review] : [] };
      if (text.includes('FROM pr_approval_runs') && text.includes('WHERE jira_key = $1 AND run = $2')) return { rows: approvalDetail ? [approvalDetail] : [] };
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

test('dashboard reads reject non-loopback browser hosts before exposing data', async () => {
  const app = await dashboardApp({ pool: poolWith({ plans: [planRow()] }), decisionToken: 'test-dashboard-token' });
  for (const url of ['/api/dashboard/config', '/api/dashboard/queue', '/api/dashboard/tasks/ALPHA-101/1']) {
    const response = await app.inject({ method: 'GET', url, headers: { host: 'evil.example' } });
    assert.equal(response.statusCode, 403, url);
  }
});

test('configuration exposes supervisor identity and the per-process dashboard credential', async () => {
  const configured = await dashboardApp({ pool: poolWith(), supervisor: 'U123456', decisionToken: 'test-dashboard-token' });
  assert.deepEqual((await configured.inject({ method: 'GET', url: '/api/dashboard/config' })).json(), { supervisor: 'U123456', decisionToken: 'test-dashboard-token' });
  const local = await dashboardApp({ pool: poolWith() });
  assert.deepEqual((await local.inject({ method: 'GET', url: '/api/dashboard/config' })).json(), { supervisor: null, decisionToken: null });
});

test('decision posts require the dashboard credential and loopback browser source when configured', async () => {
  let calls = 0;
  const app = await dashboardApp({
    pool: poolWith(),
    supervisor: 'U123456',
    decisionToken: 'test-dashboard-token',
    submitDecision: async () => {
      calls += 1;
      return { status: 'accepted', current: null };
    },
  });
  const payload = {
    jiraKey: 'ALPHA-101', run: 1, executionId, gate: 'plan-approval', revision: planSha,
    actor: 'U123456', action: 'approve',
  };
  const missing = await app.inject({ method: 'POST', url: '/api/dashboard/decisions', payload });
  assert.equal(missing.statusCode, 403);
  const foreignOrigin = await app.inject({
    method: 'POST', url: '/api/dashboard/decisions', payload,
    headers: { 'x-dashboard-token': 'test-dashboard-token', origin: 'https://evil.example' },
  });
  assert.equal(foreignOrigin.statusCode, 403);
  const foreignHost = await app.inject({
    method: 'POST', url: '/api/dashboard/decisions', payload,
    headers: { 'x-dashboard-token': 'test-dashboard-token', host: 'evil.example' },
  });
  assert.equal(foreignHost.statusCode, 403);
  assert.equal(calls, 0);
  const valid = await app.inject({
    method: 'POST', url: '/api/dashboard/decisions', payload,
    headers: { 'x-dashboard-token': 'test-dashboard-token', origin: 'http://127.0.0.1:3000' },
  });
  assert.equal(valid.statusCode, 200);
  assert.equal(calls, 1);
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
