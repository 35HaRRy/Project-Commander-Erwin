import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const run = { jiraKey: 'DEMO-16', run: 1, workflowId: 'lead/DEMO-16/1', executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49' };
const headSha = '0123456789abcdef0123456789abcdef01234567';
const nextHeadSha = '89abcdef0123456789abcdef0123456789abcdef';
const target = {
  number: 42,
  url: 'https://github.example.test/example/project/pull/42',
  title: 'Implement the pilot change',
  branch: 'pc-erwin/demo-16/run-1',
};

function planRecord() {
  return {
    planSha256: 'plan-sha-256',
    plan: {
      specification: '# Specification\n\nImplement the approved slice.',
      acceptanceCriteria: ['CI passes', 'Independent review approves'],
      intendedFiles: ['src/feature.ts'],
      subtasks: [{ id: 'implement', files: ['src/feature.ts'] }],
    },
  };
}

function verificationRecord() {
  return {
    status: 'verified',
    detail: 'CI passed',
    currentRound: 1,
    requiredChecks: [{ name: 'test', kind: 'tests' }],
    rounds: [{
      round: 1,
      assessment: {
        headSha,
        status: 'passed',
        checks: [{ name: 'test', kind: 'tests', outcome: 'passed', detail: 'passed', staleIgnored: 0, url: null, observedAt: null }],
        failures: [],
        retryReasons: [],
        staleIgnored: 0,
      },
    }],
  };
}

function reviewRecord() {
  return {
    status: 'approved',
    detail: 'Approved without blocking findings',
    currentRound: 1,
    reviewerProvider: 'codex',
    reviewerTier: 'mid',
    context: {
      specification: '# Specification',
      acceptanceCriteria: ['CI passes'],
      ciEvidence: { rounds: verificationRecord().rounds },
      changeEvidence: { baseRef: 'base-sha', headSha, intendedFiles: ['src/feature.ts'], diff: '+implementation' },
    },
    rounds: [{
      round: 1,
      review: {
        status: 'approved',
        summary: 'Approved without blocking findings',
        findings: [],
        sessionId: 'review-1',
        provider: 'codex',
        readOnly: true,
        freshSession: true,
      },
      blockingFindings: [],
    }],
  };
}

test('approval evidence includes the plan, PR, CI and independent review and binds the request to the reviewed head', async () => {
  const { createPrApprovalEvidence, createPrApprovalRequest } = await import('../dist/pr-approval.js');
  const built = createPrApprovalEvidence({
    plan: planRecord(),
    pullRequest: target,
    verification: verificationRecord(),
    independentReview: reviewRecord(),
    headSha,
  });

  assert.equal(built.plan.sha256, 'plan-sha-256');
  assert.deepEqual(built.plan.acceptanceCriteria, ['CI passes', 'Independent review approves']);
  assert.deepEqual(built.plan.subtasks, [{ id: 'implement', files: ['src/feature.ts'] }]);
  assert.equal(built.pullRequest.number, 42);
  assert.equal(built.pullRequest.headSha, headSha);
  assert.equal(built.ci.status, 'verified');
  assert.equal(built.ci.verifiedHeadSha, headSha);
  assert.equal(built.independentReview.status, 'approved');
  assert.equal(built.independentReview.reviewedHeadSha, headSha);
  assert.equal(built.independentReview.reviewerProvider, 'codex');

  const request = createPrApprovalRequest(run, built, 'http://127.0.0.1:3000');
  assert.equal(request.gate, 'pr-approval');
  assert.equal(request.revision, headSha);
  assert.deepEqual(request.actions, ['approve', 'reject']);
  assert.equal(request.evidenceUrl, `http://127.0.0.1:3000/runs/DEMO-16/1/pr-approval`);
  assert.match(request.reason, /PR #42/);
  assert.match(request.reason, /0123456/);
  assert.match(request.reason, /independent review/i);
});

test('pending approval rounds are idempotent for retries and superseded when the revision changes', async () => {
  const {
    createPrApprovalEvidence,
    recordPrApprovalDecision,
    upsertPrApprovalRound,
  } = await import('../dist/pr-approval.js');
  const built = createPrApprovalEvidence({
    plan: planRecord(), pullRequest: target, verification: verificationRecord(), independentReview: reviewRecord(), headSha,
  });
  const first = upsertPrApprovalRound(null, {
    target, evidence: built, revision: headSha, now: new Date('2026-12-15T20:00:00.000Z'),
  });
  assert.equal(first.reused, false);
  assert.equal(first.record.currentRound, 1);
  assert.equal(first.record.rounds.length, 1);
  assert.equal(first.record.rounds[0].status, 'awaiting-decision');

  const retry = upsertPrApprovalRound(first.record, {
    target, evidence: built, revision: headSha, now: new Date('2026-12-15T20:01:00.000Z'),
  });
  assert.equal(retry.reused, true);
  assert.equal(retry.record.rounds.length, 1);
  assert.equal(retry.record.rounds[0].requestedAt, '2026-12-15T20:00:00.000Z');

  const changed = upsertPrApprovalRound(retry.record, {
    target, evidence: { ...built, pullRequest: { ...built.pullRequest, headSha: nextHeadSha } },
    revision: nextHeadSha, now: new Date('2026-12-15T20:02:00.000Z'),
  });
  assert.equal(changed.reused, false);
  assert.equal(changed.record.rounds.length, 2);
  assert.equal(changed.record.rounds[0].status, 'invalidated');
  assert.equal(changed.record.rounds[1].status, 'awaiting-decision');
  assert.equal(changed.record.rounds[1].revision, nextHeadSha);

  const outcome = {
    gate: 'pr-approval', revision: nextHeadSha, actor: 'U123456', action: 'approve',
    decidedAt: '2026-12-15T20:03:00.000Z',
  };
  const decided = recordPrApprovalDecision(changed.record, outcome);
  assert.equal(decided.status, 'approved');
  assert.equal(decided.approvedRevision, nextHeadSha);
  assert.equal(decided.approvedBy, 'U123456');
  assert.equal(decided.rounds[1].decision.actor, 'U123456');
});



test('renewed merge readiness keeps requesting approval after repeated stale heads', async () => {
  const { resolvePrApprovalMergeReadiness } = await import('../dist/pr-approval.js');
  const validations = [
    { status: 'stale', detail: 'first approval is stale' },
    { status: 'stale', detail: 'second approval is stale' },
    { status: 'merge-ready', approvedRevision: nextHeadSha, approvedBy: 'U123456' },
  ];
  let renewals = 0;
  const result = await resolvePrApprovalMergeReadiness({
    validate: async () => validations.shift(),
    renewApproval: async () => {
      renewals += 1;
      return { status: 'approved', detail: `approval ${renewals}` };
    },
  });
  assert.equal(result.status, 'merge-ready');
  assert.equal(result.approvedRevision, nextHeadSha);
  assert.equal(renewals, 2);
  assert.equal(validations.length, 0);

  const staleThenRejected = await resolvePrApprovalMergeReadiness({
    validate: async () => ({ status: 'stale', detail: 'stale' }),
    renewApproval: async () => ({ status: 'rejected', detail: 'correction was rejected' }),
  });
  assert.deepEqual(staleThenRejected, { status: 'rejected', detail: 'correction was rejected' });
});

function approvalRow(roundOverrides = {}, recordOverrides = {}) {
  const round = {
    round: 1,
    revision: headSha,
    requestedAt: '2026-12-15T20:00:00.000Z',
    status: 'rejected',
    evidence: {},
    decision: {
      gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'reject', reason: 'Fix the rollback', decidedAt: '2026-12-15T20:04:00.000Z',
    },
    invalidatedAt: null,
    invalidationReason: null,
    ...roundOverrides,
  };
  return {
    workflow_id: run.workflowId,
    execution_id: run.executionId,
    status: 'correcting',
    current_round: 1,
    pull_request: target,
    rounds: [round],
    approved_revision: null,
    approved_by: null,
    detail: 'rejected',
    created_at: new Date(),
    updated_at: new Date(),
    ...recordOverrides,
  };
}

function implementationRow(overrides = {}) {
  return {
    workflow_id: run.workflowId,
    execution_id: run.executionId,
    status: 'succeeded',
    plan_sha256: 'plan-sha',
    base_ref: 'base-sha',
    branch: target.branch,
    detail: 'Native implementation opened PR #42 with red/green TDD evidence',
    checkpoints: {},
    dependency: {},
    model_usage: {},
    pull_request: { number: target.number, url: target.url, title: target.title },
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

function prApprovalTestPool({ approval = approvalRow(), implementation = implementationRow(), onApprovalSave = null } = {}) {
  let storedApproval = approval;
  const query = async (sql, values = []) => {
    const text = String(sql);
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (text.includes('FROM pr_approval_runs')) return { rows: storedApproval ? [storedApproval] : [], rowCount: storedApproval ? 1 : 0 };
    if (text.includes('FROM implementation_runs')) return { rows: implementation ? [implementation] : [], rowCount: implementation ? 1 : 0 };
    if (text.includes('INSERT INTO pr_approval_runs')) {
      storedApproval = {
        ...storedApproval,
        status: values[4],
        current_round: values[5],
        pull_request: JSON.parse(values[6]),
        rounds: JSON.parse(values[7]),
        approved_revision: values[8],
        approved_by: values[9],
        detail: values[10],
      };
      onApprovalSave?.(storedApproval);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('UPDATE pr_approval_runs')) {
      storedApproval = {
        ...storedApproval,
        status: values[2],
        current_round: values[3],
        pull_request: JSON.parse(values[4]),
        rounds: JSON.parse(values[5]),
        approved_revision: values[6],
        approved_by: values[7],
        detail: values[8],
      };
      onApprovalSave?.(storedApproval);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  return {
    get storedApproval() { return storedApproval; },
    set storedApproval(value) { storedApproval = value; },
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

async function withGitHubHead(head, callback) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/pulls/42')) return Response.json({ head: { sha: head } });
    return new Response('not found', { status: 404 });
  };
  try {
    return await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('an unrelated PR push before a rejection correction is not mistaken for the correction', async () => {
  const { createPrApprovalActivities } = await import('../dist/pr-approval-activities.js');
  const pool = prApprovalTestPool();
  const activities = createPrApprovalActivities(pool, {
    command: process.execPath,
    repositoryPath: '/definitely/missing-repository',
    workspaceRoot: '/definitely/missing-workspaces',
    github: { repository: 'example/project', baseBranch: 'master', token: 'token', apiUrl: 'https://github.example.test/api' },
  });
  const outcome = {
    gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'reject', reason: 'Fix the rollback', decidedAt: '2026-12-15T20:04:00.000Z',
  };
  const result = await withGitHubHead(nextHeadSha, () => activities.correctHumanRejectedNativeChange(
    run,
    8,
    undefined,
    { record: planRecord() },
    outcome,
    'medium',
  ));
  assert.equal(result.status, 'stale');
  assert.equal(result.headSha, nextHeadSha);
  assert.match(result.detail, /changed|fresh verification and review/i);
});


test('recording a decision whose head became stale keeps the reply but does not apply it', async () => {
  const { createPrApprovalActivities } = await import('../dist/pr-approval-activities.js');
  const pendingRound = {
    round: 1,
    revision: headSha,
    requestedAt: '2026-12-15T20:00:00.000Z',
    status: 'awaiting-decision',
    evidence: {},
    decision: null,
    invalidatedAt: null,
    invalidationReason: null,
  };
  const pool = prApprovalTestPool({
    approval: approvalRow(pendingRound, { status: 'awaiting-decision', detail: 'awaiting supervisor' }),
  });
  const activities = createPrApprovalActivities(pool, {
    github: { repository: 'example/project', baseBranch: 'master', token: 'token', apiUrl: 'https://github.example.test/api' },
  });
  const outcome = {
    gate: 'pr-approval', revision: headSha, decisionRound: 1, actor: 'U123456', action: 'approve', decidedAt: '2026-12-15T20:06:00.000Z',
  };
  const result = await withGitHubHead(nextHeadSha, () => activities.recordNativePrApprovalDecision(run, outcome));
  assert.equal(result.status, 'stale');
  assert.equal(result.record.rounds[0].status, 'invalidated');
  assert.equal(result.record.rounds[0].decision.actor, 'U123456');
  assert.equal(result.record.approvedRevision, null);
});

test('a pending approval round is invalidated when the PR head changes before the supervisor replies', async () => {
  const { createPrApprovalActivities } = await import('../dist/pr-approval-activities.js');
  const pendingRound = {
    round: 1,
    revision: headSha,
    requestedAt: '2026-12-15T20:00:00.000Z',
    status: 'awaiting-decision',
    evidence: {},
    decision: null,
    invalidatedAt: null,
    invalidationReason: null,
  };
  const pool = prApprovalTestPool({
    approval: approvalRow(pendingRound, { status: 'awaiting-decision', detail: 'awaiting supervisor' }),
  });
  const activities = createPrApprovalActivities(pool, {
    github: { repository: 'example/project', baseBranch: 'master', token: 'token', apiUrl: 'https://github.example.test/api' },
  });
  const result = await withGitHubHead(nextHeadSha, () => activities.validateNativePrApprovalRevision(run, headSha));
  assert.equal(result.status, 'stale');
  assert.equal(result.currentHeadSha, nextHeadSha);
  assert.equal(pool.storedApproval.rounds[0].status, 'invalidated');
  assert.match(pool.storedApproval.rounds[0].invalidationReason, new RegExp(nextHeadSha));
});


test('pending-head invalidation does not overwrite a decision saved concurrently', async () => {
  const { createPrApprovalActivities } = await import('../dist/pr-approval-activities.js');
  const pendingRound = {
    round: 1,
    revision: headSha,
    requestedAt: '2026-12-15T20:00:00.000Z',
    status: 'awaiting-decision',
    evidence: {},
    decision: null,
    invalidatedAt: null,
    invalidationReason: null,
  };
  const approvedRound = {
    ...pendingRound,
    status: 'approved',
    decision: {
      gate: 'pr-approval', revision: headSha, decisionRound: 1, actor: 'U123456', action: 'approve', decidedAt: '2026-12-15T20:06:00.000Z',
    },
  };
  const pool = prApprovalTestPool({
    approval: approvalRow(pendingRound, { status: 'awaiting-decision', detail: 'awaiting supervisor' }),
  });
  const activities = createPrApprovalActivities(pool, {
    github: { repository: 'example/project', baseBranch: 'master', token: 'token', apiUrl: 'https://github.example.test/api' },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/pulls/42')) {
      pool.storedApproval = approvalRow(approvedRound, {
        status: 'approved', approved_revision: headSha, approved_by: 'U123456', detail: 'approved concurrently',
      });
      return Response.json({ head: { sha: nextHeadSha } });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    await activities.validateNativePrApprovalRevision(run, headSha);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(pool.storedApproval.status, 'approved');
  assert.equal(pool.storedApproval.rounds[0].status, 'approved');
  assert.equal(pool.storedApproval.approved_revision, headSha);
});

test('a stale head or a description edit invalidates an approved round through the real activities', async () => {
  const { createPrApprovalActivities } = await import('../dist/pr-approval-activities.js');
  const approvedRound = {
    round: 1,
    revision: headSha,
    requestedAt: '2026-12-15T20:00:00.000Z',
    status: 'approved',
    evidence: {},
    decision: {
      gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'approve', decidedAt: '2026-12-15T20:04:00.000Z',
    },
    invalidatedAt: null,
    invalidationReason: null,
  };
  const pool = prApprovalTestPool({
    approval: approvalRow(approvedRound, {
      status: 'approved', approved_revision: headSha, approved_by: 'U123456', detail: 'approved',
    }),
  });
  const activities = createPrApprovalActivities(pool, {
    github: { repository: 'example/project', baseBranch: 'master', token: 'token', apiUrl: 'https://github.example.test/api' },
  });
  const result = await withGitHubHead(nextHeadSha, () => activities.validateNativePrApproval(run));
  assert.equal(result.status, 'stale');
  assert.equal(result.record.rounds[0].status, 'invalidated');
  assert.equal(result.record.approvedRevision, headSha);
  assert.equal(result.record.approvedBy, 'U123456');

  pool.storedApproval = approvalRow(approvedRound, {
    status: 'approved', approved_revision: headSha, approved_by: 'U123456', detail: 'approved',
  });
  await activities.invalidateNativePrApproval(run, 'The Task description changed');
  assert.equal(pool.storedApproval.rounds[0].status, 'invalidated');
  assert.equal(pool.storedApproval.rounds[0].invalidationReason, 'The Task description changed');
  assert.equal(pool.storedApproval.approved_revision, null);
});


test('recording the same accepted approval decision twice is idempotent for activity retries', async () => {
  const {
    createPrApprovalEvidence,
    recordPrApprovalDecision,
    upsertPrApprovalRound,
  } = await import('../dist/pr-approval.js');
  const built = createPrApprovalEvidence({
    plan: planRecord(), pullRequest: target, verification: verificationRecord(), independentReview: reviewRecord(), headSha,
  });
  const pending = upsertPrApprovalRound(null, {
    target, evidence: built, revision: headSha, now: new Date('2026-12-15T20:00:00.000Z'),
  }).record;
  const outcome = {
    gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'approve', decidedAt: '2026-12-15T20:03:00.000Z',
  };
  const approved = recordPrApprovalDecision(pending, outcome);
  const retried = recordPrApprovalDecision(approved, outcome);
  assert.deepEqual(retried, approved);
  assert.equal(retried.rounds.length, 1);
});


test('a repeat rejection for the same SHA uses the latest round feedback', async () => {
  const { rejectedPrApprovalRound } = await import('../dist/pr-approval.js');
  const round = (number, reason) => ({
    round: number,
    revision: headSha,
    requestedAt: '2026-12-15T20:00:00.000Z',
    status: 'rejected',
    evidence: {},
    decision: {
      gate: 'pr-approval', revision: headSha, decisionRound: number, actor: 'U123456', action: 'reject', reason,
      decidedAt: `2026-12-15T20:0${number}:00.000Z`,
    },
    invalidatedAt: null,
    invalidationReason: null,
  });
  const record = { rounds: [round(1, 'first feedback'), round(2, 'latest feedback')] };
  const outcome = {
    gate: 'pr-approval', revision: headSha, decisionRound: 2, actor: 'U123456', action: 'reject', reason: 'latest feedback',
    decidedAt: '2026-12-15T20:02:00.000Z',
  };
  assert.equal(rejectedPrApprovalRound(record, outcome)?.decision.reason, 'latest feedback');
  assert.equal(rejectedPrApprovalRound(record, { ...outcome, decisionRound: undefined })?.round, 2);
});

test('rejection requires a reason and produces a same-branch implementation handoff', async () => {
  const {
    createPrApprovalEvidence,
    recordPrApprovalDecision,
    rejectionHandoff,
    upsertPrApprovalRound,
  } = await import('../dist/pr-approval.js');
  const built = createPrApprovalEvidence({
    plan: planRecord(), pullRequest: target, verification: verificationRecord(), independentReview: reviewRecord(), headSha,
  });
  const pending = upsertPrApprovalRound(null, {
    target, evidence: built, revision: headSha, now: new Date('2026-12-15T20:00:00.000Z'),
  }).record;
  assert.throws(() => recordPrApprovalDecision(pending, {
    gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'reject', decidedAt: '2026-12-15T20:04:00.000Z',
  }), /rejection reason/i);

  const rejected = recordPrApprovalDecision(pending, {
    gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'reject', reason: 'The migration rollback is missing',
    decidedAt: '2026-12-15T20:04:00.000Z',
  });
  assert.equal(rejected.status, 'correcting');
  assert.equal(rejected.rounds[0].status, 'rejected');
  const handoff = rejectionHandoff({
    target,
    round: 1,
    revision: headSha,
    reason: 'The migration rollback is missing',
  });
  assert.match(handoff, /The migration rollback is missing/);
  assert.match(handoff, /same branch\/PR/);
  assert.match(handoff, /pc-erwin\/demo-16\/run-1/);
  assert.match(handoff, /do not create a replacement Task or PR/i);
});

test('simultaneous approve and reject replies produce exactly one accepted PR decision', async () => {
  const { createDecisionGate } = await import('../dist/human-decision.js');
  const request = {
    gate: 'pr-approval', revision: headSha, reason: 'Review the revised PR',
    evidenceUrl: 'https://example.test/evidence', actions: ['approve', 'reject'],
  };
  const gate = createDecisionGate(run, request, 'U123456', () => 1_000);
  const base = { jiraKey: run.jiraKey, run: run.run, executionId: run.executionId, gate: 'pr-approval', revision: headSha, actor: 'U123456' };
  const [approve, reject] = await Promise.all([
    Promise.resolve().then(() => gate.submit({ ...base, action: 'approve' })),
    Promise.resolve().then(() => gate.submit({ ...base, action: 'reject', reason: 'Needs rework' })),
  ]);
  const results = [approve, reject];
  assert.equal(results.filter((result) => result.status === 'accepted').length, 1);
  assert.equal(results.filter((result) => result.status === 'duplicate').length, 1);
  assert.equal(gate.current().actor, 'U123456');
});

test('a changed PR head before merge invalidates the approved revision instead of using stale approval', async () => {
  const {
    assessPrApprovalMergeReadiness,
    createPrApprovalEvidence,
    invalidateApprovedRevision,
    recordPrApprovalDecision,
    upsertPrApprovalRound,
  } = await import('../dist/pr-approval.js');
  const built = createPrApprovalEvidence({
    plan: planRecord(), pullRequest: target, verification: verificationRecord(), independentReview: reviewRecord(), headSha,
  });
  const pending = upsertPrApprovalRound(null, {
    target, evidence: built, revision: headSha, now: new Date('2026-12-15T20:00:00.000Z'),
  }).record;
  const approved = recordPrApprovalDecision(pending, {
    gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'approve', decidedAt: '2026-12-15T20:03:00.000Z',
  });

  assert.deepEqual(assessPrApprovalMergeReadiness(approved, headSha), {
    status: 'merge-ready', approvedRevision: headSha, approvedBy: 'U123456',
  });
  const stale = assessPrApprovalMergeReadiness(approved, nextHeadSha);
  assert.equal(stale.status, 'stale');
  assert.match(stale.detail, /changed/);

  const invalidated = invalidateApprovedRevision(approved, nextHeadSha, new Date('2026-12-15T20:05:00.000Z'));
  assert.equal(invalidated.status, 'stale');
  assert.equal(invalidated.approvedRevision, headSha);
  assert.equal(invalidated.approvedBy, 'U123456');
  assert.equal(invalidated.rounds[0].status, 'invalidated');
  assert.match(invalidated.rounds[0].invalidationReason, /before merge/);
  assert.equal(assessPrApprovalMergeReadiness(invalidated, nextHeadSha).status, 'stale');
});

test('the PR approval store persists evidence, rounds, approved revision and supervisor', async () => {
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const {
    createPrApprovalEvidence,
    recordPrApprovalDecision,
    upsertPrApprovalRound,
  } = await import('../dist/pr-approval.js');
  const built = createPrApprovalEvidence({
    plan: planRecord(), pullRequest: target, verification: verificationRecord(), independentReview: reviewRecord(), headSha,
  });
  const pending = upsertPrApprovalRound(null, {
    target, evidence: built, revision: headSha, now: new Date('2026-12-15T20:00:00.000Z'),
  }).record;
  const store = inMemoryPrApprovalStore();
  const created = await store.save(run, pending);
  assert.equal(created.status, 'awaiting-decision');
  const approved = recordPrApprovalDecision(pending, {
    gate: 'pr-approval', revision: headSha, actor: 'U123456', action: 'approve', decidedAt: '2026-12-15T20:03:00.000Z',
  });
  await store.save(run, approved);
  const stored = await store.read(run);
  assert.equal(stored.status, 'approved');
  assert.equal(stored.approvedRevision, headSha);
  assert.equal(stored.approvedBy, 'U123456');
  assert.equal(stored.rounds[0].evidence.pullRequest.number, 42);
  assert.equal(stored.rounds[0].evidence.independentReview.reviewerProvider, 'codex');
  assert.equal(stored.createdAt, created.createdAt);
  assert.equal(await store.read({ jiraKey: 'DEMO-16', run: 2 }), null);
});
