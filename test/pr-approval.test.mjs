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
