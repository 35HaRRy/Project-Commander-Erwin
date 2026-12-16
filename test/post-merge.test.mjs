import assert from 'node:assert/strict';
import { test } from 'node:test';

const run = { jiraKey: 'DEMO-23', run: 1, workflowId: 'lead/DEMO-23/1', executionId: '7b5336f1-8db0-4aa8-a756-b8db7437f3c7' };
const headSha = '0123456789abcdef0123456789abcdef01234567';
const mergeCommitSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const target = {
  number: 42,
  url: 'https://github.example.test/example/project/pull/42',
  title: 'Implement the merged change',
  branch: 'pc-erwin/demo-23/run-1',
};

function mergeEvent(overrides = {}) {
  return {
    eventId: `github:example/project:42:${mergeCommitSha}`,
    repository: 'example/project',
    pullRequest: { ...target, headSha },
    mergedRevision: headSha,
    mergeCommitSha,
    mergedAt: '2026-01-01T12:00:00.000Z',
    observedAt: '2026-01-01T12:00:05.000Z',
    ...overrides,
  };
}

function verificationRecord() {
  return {
    currentRound: 2,
    rounds: [
      { round: 1, assessment: { status: 'failed', failures: [{ name: 'test' }] } },
      { round: 2, assessment: { status: 'passed', failures: [] } },
    ],
  };
}

function independentReviewRecord() {
  return {
    currentRound: 2,
    rounds: [
      { round: 1, blockingFindings: [{ severity: 'major' }] },
      { round: 2, blockingFindings: [] },
    ],
  };
}

function prApprovalRecord() {
  return {
    rounds: [
      {
        round: 1,
        requestedAt: '2026-01-01T09:00:00.000Z',
        decision: { decidedAt: '2026-01-01T09:30:00.000Z' },
      },
      {
        round: 2,
        requestedAt: '2026-01-01T10:00:00.000Z',
        decision: { decidedAt: '2026-01-01T10:15:00.000Z' },
      },
    ],
  };
}

test('post-merge metrics record timing, rounds, files, spend and outcome in the Run summary', async () => {
  const { buildPostMergeMetrics, renderRunSummary } = await import('../dist/post-merge.js');
  const metrics = buildPostMergeMetrics({
    mergeEvent: mergeEvent(),
    timeline: [
      { step: 'intake', outcome: 'started', occurredAt: '2026-01-01T00:00:00.000Z' },
      { step: 'close', outcome: 'started', occurredAt: '2026-01-01T12:01:00.000Z' },
    ],
    verification: verificationRecord(),
    independentReview: independentReviewRecord(),
    prApproval: prApprovalRecord(),
    budgetReservations: [
      { actualCostMicros: 125_000 },
      { actualCostMicros: 250_000 },
      { actualCostMicros: null },
    ],
    changedFiles: ['src/feature.ts', 'docs/feature.md', 'README.md'],
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    outcome: 'merged',
  });

  assert.equal(metrics.leadTimeMs, 43_200_000);
  assert.equal(metrics.humanWaitMs, 2_700_000);
  assert.equal(metrics.ciRounds, 2);
  assert.equal(metrics.ciFailures, 1);
  assert.equal(metrics.reviewRounds, 2);
  assert.deepEqual(metrics.changedFiles, ['README.md', 'docs/feature.md', 'src/feature.ts']);
  assert.equal(metrics.spendMicros, 375_000);
  assert.equal(metrics.outcome, 'merged');

  const summary = renderRunSummary({
    run,
    mergeEvent: mergeEvent(),
    metrics,
    documentationChanges: [
      { path: 'docs/feature.md', url: `${target.url}/files` },
      { path: 'README.md', url: `${target.url}/files` },
    ],
    retroProposals: [
      { id: 'proposal-1', title: 'Preserve CI failure evidence', detail: 'Recurring CI correction rounds need earlier reproduction.', url: 'https://jira.example.test/browse/DEMO-99' },
    ],
    links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
  });
  assert.match(summary, /lead time/i);
  assert.match(summary, /12 hours/i);
  assert.match(summary, /human wait/i);
  assert.match(summary, /45 minutes/i);
  assert.match(summary, /CI rounds: 2/);
  assert.match(summary, /review rounds: 2/i);
  assert.match(summary, /spend: 375000 micro-USD/i);
  assert.match(summary, /outcome: merged/i);
  assert.match(summary, /docs\/feature\.md/);
  assert.match(summary, /Preserve CI failure evidence/);
  assert.match(summary, /https:\/\/jira\.example\.test\/browse\/DEMO-99/);
});

test('duplicate and delayed confirmed merge events reconcile to one immutable merge identity', async () => {
  const { ingestConfirmedMerge } = await import('../dist/post-merge.js');
  const accepted = ingestConfirmedMerge(null, mergeEvent());
  assert.equal(accepted.status, 'accepted');

  const duplicate = ingestConfirmedMerge(
    { mergeEvent: mergeEvent() },
    mergeEvent({ observedAt: '2026-01-01T12:20:00.000Z' }),
  );
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.mergeEvent.eventId, mergeEvent().eventId);

  assert.throws(
    () => ingestConfirmedMerge({ mergeEvent: mergeEvent() }, mergeEvent({
      eventId: 'github:example/project:42:other',
      mergeCommitSha: 'cccccccccccccccccccccccccccccccccccccccc',
    })),
    /different confirmed merge/i,
  );
});

test('the post-merge store persists evidence and update transitions without losing the report', async () => {
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  const store = inMemoryPostMergeStore();
  const metrics = {
    leadTimeMs: 1,
    humanWaitMs: 2,
    ciRounds: 1,
    ciFailures: 0,
    reviewRounds: 1,
    changedFiles: ['src/feature.ts'],
    spendMicros: 3,
    outcome: 'merged',
  };
  const input = {
    status: 'summarized',
    mergeEvent: mergeEvent(),
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    metrics,
    documentationChanges: [],
    retroProposals: [],
    links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
    summary: 'stored report',
    reportSha256: 'a'.repeat(64),
    jiraSync: { status: 'pending', attempts: 0, commentId: null, transitionedAt: null, lastError: null },
    detail: 'summary recorded',
  };
  const created = await store.save(run, input);
  assert.equal((await store.read(run)).summary, 'stored report');
  assert.equal((await store.read(run)).reportSha256, 'a'.repeat(64));
  assert.equal(created.status, 'summarized');

  const updated = await store.update(run, (record) => ({
    ...record,
    status: 'closed',
    jiraSync: { ...record.jiraSync, status: 'done', attempts: 1, commentId: '101', transitionedAt: '2026-01-01T12:02:00.000Z' },
  }));
  assert.equal(updated.status, 'closed');
  assert.equal(updated.summary, 'stored report');
  assert.equal(updated.jiraSync.commentId, '101');
  assert.equal(await store.read({ jiraKey: run.jiraKey, run: 2 }), null);
});
