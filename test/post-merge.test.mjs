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
  const { buildPostMergeMetrics, renderRunSummary, retroProposalLinks } = await import('../dist/post-merge.js');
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
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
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

  const retroLinks = retroProposalLinks({
    run,
    apiBaseUrl: 'https://erwin.example.test',
    agentTaskProposals: [{
      fingerprint: 'proposal-fingerprint',
      title: 'Persisted agent proposal',
      summary: 'A stored follow-up proposal',
      status: 'created',
      createdTaskKey: 'DEMO-99',
    }],
    metrics,
  });
  assert.equal(retroLinks[0].url, 'https://erwin.example.test/runs/DEMO-23/1/agent-task-proposals');

  const generatedRetroLinks = retroProposalLinks({
    run,
    apiBaseUrl: 'https://erwin.example.test',
    agentTaskProposals: [],
    metrics: { ...metrics, ciFailures: 1, reviewRounds: 2 },
  });
  assert.ok(generatedRetroLinks.some(({ id }) => id === 'retro:ci-rework'));
  assert.ok(generatedRetroLinks.every(({ url }) => url === 'https://erwin.example.test/runs/DEMO-23/1/post-merge'));
});

test('post-merge metrics use the recorded Ready time and every durable human decision wait', async () => {
  const { buildPostMergeMetrics } = await import('../dist/post-merge.js');
  const metrics = buildPostMergeMetrics({
    mergeEvent: mergeEvent(),
    readyAt: '2025-12-31T23:00:00.000Z',
    timeline: [
      { step: 'intake', outcome: 'started', occurredAt: '2026-01-01T00:00:00.000Z' },
    ],
    humanWaits: [
      { requestedAt: '2026-01-01T01:00:00.000Z', decidedAt: '2026-01-01T01:30:00.000Z' },
      { requestedAt: '2026-01-01T08:00:00.000Z', decidedAt: '2026-01-01T08:20:00.000Z' },
    ],
    prApproval: prApprovalRecord(),
    verification: verificationRecord(),
    independentReview: independentReviewRecord(),
    budgetReservations: [],
    changedFiles: [],
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    outcome: 'merged',
  });
  assert.equal(metrics.leadTimeMs, 46_800_000);
  assert.equal(metrics.humanWaitMs, 3_000_000);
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
    summary: 'replacement must not persist',
    reportSha256: 'f'.repeat(64),
    jiraSync: { ...record.jiraSync, status: 'done', attempts: 1, commentId: '101', transitionedAt: '2026-01-01T12:02:00.000Z' },
  }));
  assert.equal(updated.status, 'closed');
  assert.equal(updated.summary, 'stored report');
  assert.equal(updated.reportSha256, 'a'.repeat(64));
  assert.equal(updated.jiraSync.commentId, '101');
  assert.equal(await store.read({ jiraKey: run.jiraKey, run: 2 }), null);
});

function mergedQueueInput() {
  return {
    status: 'merged',
    currentRound: 1,
    target: { ...target },
    protection: {
      protected: true,
      mergeQueueConfigured: true,
      strictRequiredChecks: true,
      requiredChecks: [{ context: 'test', appId: null }],
    },
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'supervisor',
    mergedRevision: headSha,
    mergeCommitSha,
    detail: 'GitHub confirms the PR merged',
  };
}

function timelineFixture() {
  return [
    { step: 'intake', outcome: 'started', occurredAt: '2026-01-01T00:00:00.000Z' },
    { step: 'merge-and-deploy', outcome: 'succeeded', occurredAt: '2026-01-01T12:00:01.000Z' },
  ];
}

async function activityFixture({
  labels = [], deploymentStates = [], nows = [], maxDeploymentPolls = 2_880, pool = null,
  confirmedHeadSha = headSha, confirmedMergeCommitSha = mergeCommitSha, queuedMergeCommitSha = mergeCommitSha,
  readyAt = null, humanWaits = undefined,
  deployTarget = undefined, useDefaultReadyAt = true, useSerializedMergeEvidence = false, includeJira = true,
  jiraConfig = undefined, routingRecord = undefined,
} = {}) {
  const { createPostMergeActivities } = await import('../dist/post-merge-activities.js');
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const postMergeStore = inMemoryPostMergeStore();
  const mergeQueueStore = inMemoryMergeQueueStore();
  const serializedMergeStore = inMemorySerializedMergeStore();
  if (useSerializedMergeEvidence) {
    await serializedMergeStore.finish(run, {
      laneKey: 'example/project:main',
      repository: 'example/project',
      targetBranch: 'main',
      laneStatus: 'completed',
      queuePosition: 1,
      status: 'merged',
      currentRound: 1,
      target,
      protection: { protected: true, mergeQueueConfigured: false, strictRequiredChecks: true, requiredChecks: [] },
      attempts: [],
      approvedRevision: '9999999999999999999999999999999999999999',
      approvedBy: 'U123456',
      targetSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      mergeHeadSha: confirmedHeadSha,
      mergedRevision: confirmedHeadSha,
      mergeCommitSha: queuedMergeCommitSha,
      detail: 'GitHub confirms the serialized merge',
    });
  } else {
    await mergeQueueStore.save(run, { ...mergedQueueInput(), mergeCommitSha: queuedMergeCommitSha });
  }
  const calls = { confirm: 0, files: 0, deployments: 0, deploymentTargets: [], closes: [] };
  let currentConfirmedMergeCommitSha = confirmedMergeCommitSha;
  const provider = {
    async confirmMerge(requested) {
      calls.confirm += 1;
      assert.equal(requested.number, 42);
      return {
        merged: true,
        mergedAt: '2026-01-01T12:00:00.000Z',
        mergeCommitSha: currentConfirmedMergeCommitSha,
        headSha: confirmedHeadSha,
        url: target.url,
        title: target.title,
        branch: target.branch,
      };
    },
    async listChangedFiles(requested) {
      calls.files += 1;
      assert.equal(requested.number, 42);
      return ['src/feature.ts', 'docs/feature.md', 'README.md'];
    },
    async deploymentForSha(sha, deploymentTarget) {
      calls.deployments += 1;
      calls.deploymentTargets.push(deploymentTarget);
      assert.equal(sha, currentConfirmedMergeCommitSha);
      return deploymentStates.shift() ?? { state: 'success', detail: 'Production deployment succeeded', url: 'https://deploy.example.test/1' };
    },
  };
  const jira = {
    async closeRun(input) {
      calls.closes.push(input);
      return { status: 'closed', transitioned: true, commentId: '101' };
    },
  };
  const sleeps = [];
  const activities = createPostMergeActivities(pool, {
    evidenceBaseUrl: 'https://erwin.example.test',
    ...(jiraConfig ? { jira: jiraConfig } : {}),
    ...(deployTarget !== undefined || jiraConfig ? {
      readPilot: async () => {
        if (jiraConfig) return routingRecord;
        return {
          version: 1,
          project: {
            jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'DEMO', cloudId: null },
            deploy: { enabled: true, target: deployTarget },
          },
          readiness: { canAcceptWork: true },
        };
      },
    } : {}),
  }, {
    postMergeStore,
    mergeQueueStore,
    serializedMergeStore,
    provider,
    ...(includeJira ? { jira } : {}),
    readTimeline: async () => timelineFixture(),
    readBudgetReservations: async () => [{ actualCostMicros: 125_000 }, { actualCostMicros: 250_000 }],
    ...(useDefaultReadyAt ? { readReadyAt: async () => readyAt } : {}),
    ...(humanWaits !== undefined ? { readHumanWaits: async () => humanWaits } : {}),
    verificationStore: { async read() { return verificationRecord(); } },
    independentReviewStore: { async read() { return independentReviewRecord(); } },
    prApprovalStore: { async read() { return prApprovalRecord(); } },
    agentTaskProposalStore: { async list() { return []; } },
    sleep: async (ms) => { sleeps.push(ms); },
    now: () => new Date(nows.shift() ?? '2026-01-01T12:00:05.000Z'),
    recordEvents: false,
    deploymentPollMs: 25,
    maxDeploymentPolls,
  });
  return {
    activities, postMergeStore, calls, sleeps, labels,
    setConfirmedMergeCommitSha(value) { currentConfirmedMergeCommitSha = value; },
  };
}

test('a standalone merged Run without Jira close configuration falls back instead of failing after merge', async () => {
  const fixture = await activityFixture({ useSerializedMergeEvidence: true, includeJira: false });
  const summary = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(summary.status, 'summarized');
  const close = await fixture.activities.closeMergedRun(run, 11);
  assert.equal(close.status, 'unavailable');
  assert.equal((await fixture.postMergeStore.read(run)).jiraSync.status, 'pending');
  assert.equal((await fixture.postMergeStore.read(run)).jiraSync.attempts, 0);
});

test('a configured Jira close fails non-retryably when project routing is unavailable', async () => {
  const jiraConfig = { authorization: 'Basic synthetic', runField: 'customfield_10001' };
  for (const routingRecord of [
    null,
    { version: 1, project: { jira: { baseUrl: 'https://other.atlassian.net', projectKey: 'OTHER', cloudId: null } } },
  ]) {
    const fixture = await activityFixture({ includeJira: false, jiraConfig, routingRecord });
    const summary = await fixture.activities.completePostMerge(run, 10, { labels: [] });
    assert.equal(summary.status, 'summarized');
    const close = await fixture.activities.closeMergedRun(run, 11).then(() => null, (error) => error);
    assert.equal(close?.type, 'JiraProjectConfigurationInvalid');
    assert.equal(close?.nonRetryable, true);
    const stored = await fixture.postMergeStore.read(run);
    assert.equal(stored.jiraSync.status, 'failed');
    assert.equal(stored.jiraSync.attempts, 1);
    assert.match(stored.jiraSync.lastError, /routing/);
  }
});

test('the post-merge activity accepts serialized merge evidence when no merge queue record exists', async () => {
  const fixture = await activityFixture({ useSerializedMergeEvidence: true });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.mergeEvent.mergedRevision, headSha);
  assert.equal(result.record.mergeEvent.mergeCommitSha, mergeCommitSha);
});

test('the post-merge activity records Ready queue time and all durable human waits', async () => {
  const fixture = await activityFixture({
    readyAt: '2025-12-31T23:00:00.000Z',
    humanWaits: [
      { requestedAt: '2026-01-01T01:00:00.000Z', decidedAt: '2026-01-01T01:30:00.000Z' },
      { requestedAt: '2026-01-01T08:00:00.000Z', decidedAt: '2026-01-01T08:20:00.000Z' },
    ],
  });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.metrics.leadTimeMs, 46_800_000);
  assert.equal(result.record.metrics.humanWaitMs, 3_000_000);
});


test('the post-merge activity prefers the actual Ready webhook over scheduler eligibility time', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('FROM task_scheduler_tasks')) {
        return { rows: [{ ready_at: '2026-01-01T11:00:00.000Z' }] };
      }
      if (sql.includes('FROM task_scheduler_events')) {
        return { rows: sql.includes("transitionedTo") ? [{ ready_at: '2026-01-01T00:30:00.000Z' }] : [] };
      }
      return { rows: [] };
    },
  };
  const fixture = await activityFixture({ pool, useDefaultReadyAt: false });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.metrics.leadTimeMs, 41_400_000);
});

test('the post-merge report includes the deterministic final post-merge and close spend', async () => {
  const fixture = await activityFixture();
  const result = await fixture.activities.completePostMerge(run, 10, { labels: [] }, { projectedPostCloseSpendMicros: 42_000 });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.metrics.spendMicros, 417_000);
});

test('the post-merge activity records the confirmed merge once and reuses it for delayed duplicate delivery', async () => {
  const fixture = await activityFixture({ nows: [
    new Date('2026-01-01T12:00:05.000Z'),
    new Date('2026-01-01T12:20:00.000Z'),
  ] });
  const first = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(first.status, 'summarized');
  assert.equal(first.duplicate, false);
  assert.equal(first.record.deployment.status, 'skipped');
  assert.equal(first.record.metrics.spendMicros, 375_000);
  assert.deepEqual(first.record.documentationChanges.map(({ path }) => path), ['README.md', 'docs/feature.md']);

  const delayed = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(delayed.status, 'summarized');
  assert.equal(delayed.duplicate, true);
  assert.equal(delayed.record.reportSha256, first.record.reportSha256);
  assert.equal(delayed.record.summary, first.record.summary);
  assert.equal(fixture.calls.files, 1);
  assert.equal(fixture.calls.deployments, 0);
});

test('post-merge lead time falls back to the earliest observed Ready evidence rather than scheduler eligibility', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('FROM task_scheduler_events') && sql.includes('transitionedTo')) return { rows: [] };
      if (sql.includes('FROM task_scheduler_events')) return { rows: [{ ready_at: '2026-01-01T00:30:00.000Z' }] };
      if (sql.includes('FROM task_scheduler_tasks')) return { rows: [{ ready_at: '2026-01-01T11:00:00.000Z' }] };
      return { rows: [] };
    },
  };
  const fixture = await activityFixture({ pool, useDefaultReadyAt: false });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.metrics.leadTimeMs, 41_400_000);
});


test('post-merge reconciles a merge commit SHA backfilled after the first summary', async () => {
  const fixture = await activityFixture({ confirmedMergeCommitSha: null, queuedMergeCommitSha: null });
  const first = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(first.status, 'summarized');
  assert.equal(first.record.mergeEvent.mergeCommitSha, null);
  fixture.setConfirmedMergeCommitSha(mergeCommitSha);
  const duplicate = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(duplicate.status, 'summarized');
  assert.equal(duplicate.duplicate, true);
});

test('post-merge evidence uses the confirmed merge commit when GitHub omits it later', async () => {
  const fixture = await activityFixture({ confirmedMergeCommitSha: null });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.mergeEvent.mergeCommitSha, mergeCommitSha);
});

test('a deploy-labelled Task retries reconciliation until GitHub backfills the merge commit SHA', async () => {
  const fixture = await activityFixture({ confirmedMergeCommitSha: null, queuedMergeCommitSha: null });
  const missing = await fixture.activities.completePostMerge(run, 10, { labels: ['deploy'] })
    .then(() => null, (error) => error);
  assert.ok(missing instanceof Error);
  assert.equal(missing.type, undefined);
  assert.match(missing.message, /merge commit SHA/);
  assert.equal(fixture.calls.deployments, 0);

  fixture.setConfirmedMergeCommitSha(mergeCommitSha);
  const result = await fixture.activities.completePostMerge(run, 10, { labels: ['deploy'] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.mergeEvent.mergeCommitSha, mergeCommitSha);
  assert.equal(result.record.deployment.status, 'succeeded');
  assert.equal(fixture.calls.confirm, 2);
  assert.equal(fixture.calls.deployments, 1);
});

test('a deploy-labelled Task waits on the configured deployment target', async () => {
  const fixture = await activityFixture({ labels: ['deploy'], deployTarget: 'production' });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: ['deploy'] });
  assert.equal(result.status, 'summarized');
  assert.deepEqual(fixture.calls.deploymentTargets, ['production']);
  assert.match(result.record.deployment.detail, /Production deployment succeeded/);
});

test('a deploy-labelled Task waits for the terminal deployment result and is not merged-complete without smoke evidence', async () => {
  const fixture = await activityFixture({
    deploymentStates: [
      { state: 'pending', detail: 'Production deployment is running', url: 'https://deploy.example.test/1' },
    ],
  });
  const result = await fixture.activities.completePostMerge(run, 10, { labels: ['deploy'] });
  assert.equal(result.status, 'summarized');
  assert.equal(result.record.deployment.required, true);
  assert.equal(result.record.deployment.status, 'succeeded');
  assert.equal(result.record.metrics.outcome, 'failed');
  assert.match(result.record.summary, /Smoke test: no evidence recorded/);
  assert.equal(fixture.calls.deployments, 2);
  assert.deepEqual(fixture.sleeps, [25]);
});

async function closeActivityFixture() {
  const fixture = await activityFixture();
  const completed = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(completed.status, 'summarized');
  return fixture;
}

test('the close activity synchronizes Jira once and repeated close calls reuse the stored report', async () => {
  const fixture = await closeActivityFixture();
  const first = await fixture.activities.closeMergedRun(run, 11);
  assert.equal(first.status, 'closed');
  assert.equal(first.duplicate, false);
  assert.equal(fixture.calls.closes.length, 1);
  assert.equal(fixture.calls.closes[0].summary, first.record.summary);

  const repeated = await fixture.activities.closeMergedRun(run, 11);
  assert.equal(repeated.status, 'closed');
  assert.equal(repeated.duplicate, true);
  assert.equal(fixture.calls.closes.length, 1);
  const stored = await fixture.postMergeStore.read(run);
  assert.equal(stored.jiraSync.status, 'done');
  assert.equal(stored.jiraSync.commentId, '101');
  assert.equal(stored.summary, first.record.summary);
});

test('ambiguous Jira comment and transition responses reconcile without a second close or lost report', async () => {
  const { jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  const fixture = await activityFixture();
  const completed = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  const state = {
    issue: { key: run.jiraKey, fields: { status: { name: 'In Progress' }, customfield_10001: run.run } },
    comments: [],
    loseComment: true,
    loseTransition: true,
    requests: [],
  };
  const client = jiraPostMergeClient({
    baseUrl: 'https://pilot.atlassian.net',
    authorization: 'Basic synthetic',
    runField: 'customfield_10001',
  }, async (url, options = {}) => {
    const requestUrl = new URL(url);
    assert.equal(requestUrl.origin, 'https://pilot.atlassian.net');
    assert.equal(options.headers.Authorization, 'Basic synthetic');
    const path = requestUrl.pathname.replace(`/rest/api/3/issue/${run.jiraKey}`, '') || '/';
    const method = options.method ?? 'GET';
    const content = options.body ? JSON.parse(options.body) : undefined;
    state.requests.push([method, path]);
    if (path === '/' && method === 'GET') return Response.json(state.issue);
    if (path === '/transitions' && method === 'GET') {
      return Response.json({ transitions: [{ id: '31', to: { name: 'Done' } }] });
    }
    if (path === '/transitions' && method === 'POST') {
      state.issue.fields.status.name = 'Done';
      if (state.loseTransition) {
        state.loseTransition = false;
        throw new TypeError('Lost transition response');
      }
      return new Response(null, { status: 204 });
    }
    if (path === '/comment' && method === 'GET') {
      assert.equal(requestUrl.searchParams.get('expand'), 'properties');
      const startAt = Number(requestUrl.searchParams.get('startAt') ?? 0);
      return Response.json({ total: state.comments.length, comments: state.comments.slice(startAt, startAt + 100) });
    }
    if (path === '/comment' && method === 'POST') {
      state.comments.push({ id: '901', ...content });
      if (state.loseComment) {
        state.loseComment = false;
        throw new TypeError('Lost comment response');
      }
      return Response.json({ id: '901' }, { status: 201 });
    }
    if (path === '/comment/901' && method === 'PUT') {
      Object.assign(state.comments[0], content);
      return Response.json(state.comments[0]);
    }
    assert.fail(`Unexpected Jira request ${method} ${path}`);
  });
  const activities = fixture.activities.withJira(client);
  await assert.rejects(activities.closeMergedRun(run, 11), /Lost comment response|Jira request failed/);
  assert.equal(state.comments.length, 1);
  assert.equal(state.issue.fields.status.name, 'In Progress');
  await assert.rejects(activities.closeMergedRun(run, 11), /Lost transition response|Jira request failed/);
  assert.equal(state.issue.fields.status.name, 'Done');
  const closed = await activities.closeMergedRun(run, 11);
  assert.equal(closed.status, 'closed');
  assert.equal(state.comments.length, 1);
  assert.equal(state.requests.filter(([method, path]) => method === 'POST' && path === '/comment').length, 1);
  assert.equal(state.requests.filter(([method, path]) => method === 'POST' && path === '/transitions').length, 1);
  assert.match(JSON.stringify(state.comments[0].body), /Run summary/);
  assert.match(JSON.stringify(state.comments[0].body), new RegExp(completed.record.reportSha256));
  const stored = await fixture.postMergeStore.read(run);
  assert.equal(stored.summary, completed.record.summary);
  assert.equal(stored.jiraSync.status, 'done');
});

test('Jira close rechecks ownership before comment writes and status before transitioning', async () => {
  const { jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  async function closeAfterMutation(mutate, mutationPoint = 'comment-post') {
    const issue = { key: run.jiraKey, fields: { status: { name: 'In Progress' }, customfield_10001: run.run } };
    const requests = [];
    const client = jiraPostMergeClient({
      baseUrl: 'https://pilot.atlassian.net',
      authorization: 'Basic synthetic',
      runField: 'customfield_10001',
    }, async (url, options = {}) => {
      const requestUrl = new URL(url);
      const path = requestUrl.pathname.replace(`/rest/api/3/issue/${run.jiraKey}`, '') || '/';
      const method = options.method ?? 'GET';
      requests.push([method, path]);
      if (path === '/' && method === 'GET') return Response.json(structuredClone(issue));
      if (path === '/comment' && method === 'GET') {
        if (mutationPoint === 'comment-reconciliation') mutate(issue);
        return Response.json({ total: 0, comments: [] });
      }
      if (path === '/comment' && method === 'POST') {
        if (mutationPoint === 'comment-post') mutate(issue);
        return Response.json({ id: '901' }, { status: 201 });
      }
      if (path === '/transitions' && method === 'GET') return Response.json({ transitions: [{ id: '31', to: { name: 'Done' } }] });
      if (path === '/transitions' && method === 'POST') return new Response(null, { status: 204 });
      assert.fail(`Unexpected Jira request ${method} ${path}`);
    });
    const result = await client.closeRun({
      run,
      outcome: 'merged',
      summary: 'Run summary evidence',
      summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge',
      reportSha256: 'a'.repeat(64),
    }).catch((error) => error);
    return { result, requests };
  }

  const alreadyDone = await closeAfterMutation((issue) => { issue.fields.status.name = 'Done'; });
  assert.equal(alreadyDone.result.status, 'closed');
  assert.equal(alreadyDone.result.transitioned, false);
  assert.equal(alreadyDone.requests.some(([method, path]) => method === 'POST' && path === '/transitions'), false);
  assert.equal(alreadyDone.requests.filter(([method, path]) => method === 'GET' && path === '/').length, 3);

  const reassignedBeforeWrite = await closeAfterMutation((issue) => { issue.fields.customfield_10001 = 2; }, 'comment-reconciliation');
  assert.equal(reassignedBeforeWrite.result.type, 'JiraRunOwnershipMismatch');
  assert.equal(reassignedBeforeWrite.requests.some(([method, path]) => method === 'POST' && path === '/comment'), false);
  assert.equal(reassignedBeforeWrite.requests.some(([method, path]) => method === 'POST' && path === '/transitions'), false);

  const reassigned = await closeAfterMutation((issue) => { issue.fields.customfield_10001 = 2; });
  assert.equal(reassigned.result.type, 'JiraRunOwnershipMismatch');
  assert.equal(reassigned.requests.some(([method, path]) => method === 'POST' && path === '/transitions'), false);
});

test('the GitHub post-merge provider reads the confirmed PR, changed files and deployment state', async () => {
  const { githubPostMergeProvider } = await import('../dist/github-post-merge.js');
  const paths = [];
  const provider = githubPostMergeProvider({
    repository: 'example/project',
    token: 'synthetic-token',
    apiUrl: 'https://github.example.test/api',
  }, {
    fetchFn: async (url, options = {}) => {
      const requestUrl = new URL(url);
      assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
      const path = `${requestUrl.pathname}${requestUrl.search}`;
      paths.push(path);
      if (path === '/api/repos/example/project/pulls/42') {
        return Response.json({
          merged: true,
          merged_at: '2026-01-01T12:00:00Z',
          merge_commit_sha: mergeCommitSha,
          html_url: target.url,
          title: target.title,
          head: { sha: headSha, ref: target.branch },
        });
      }
      if (path === '/api/repos/example/project/pulls/42/files?per_page=100&page=1') {
        return Response.json([{ filename: 'src/feature.ts' }, { filename: 'docs/feature.md' }]);
      }
      if (path === '/api/repos/example/project/pulls/42/files?per_page=100&page=2') return Response.json([]);
      if (path === `/api/repos/example/project/deployments?sha=${mergeCommitSha}&per_page=100`) {
        return Response.json([
          { id: 76, environment: 'preview', url: 'https://api.example.test/deployments/76' },
          { id: 77, environment: 'production', url: 'https://api.example.test/deployments/77' },
        ]);
      }
      if (path === '/api/repos/example/project/deployments/76/statuses?per_page=10') {
        return Response.json([{ state: 'success', description: 'Preview deployed', target_url: 'https://preview.example.test/1' }]);
      }
      if (path === '/api/repos/example/project/deployments/77/statuses?per_page=10') {
        return Response.json([{ state: 'success', description: 'Deployed', target_url: 'https://deploy.example.test/1' }]);
      }
      assert.fail(`Unexpected GitHub request ${path}`);
    },
  });
  const confirmation = await provider.confirmMerge({ number: 42 });
  assert.equal(confirmation.merged, true);
  assert.equal(confirmation.mergeCommitSha, mergeCommitSha);
  assert.deepEqual(await provider.listChangedFiles({ number: 42 }), ['src/feature.ts', 'docs/feature.md']);
  assert.deepEqual(await provider.deploymentForSha(mergeCommitSha, 'production'), {
    state: 'success', detail: 'Deployed', url: 'https://deploy.example.test/1',
  });
});

test('the GitHub post-merge provider collects the API maximum of 3000 changed files', async () => {
  const { githubPostMergeProvider } = await import('../dist/github-post-merge.js');
  const provider = githubPostMergeProvider({
    repository: 'example/project',
    token: 'synthetic-token',
    apiUrl: 'https://github.example.test/api',
  }, {
    fetchFn: async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      if (page >= 1 && page <= 30) {
        return Response.json(Array.from({ length: 100 }, (_, index) => ({ filename: `src/file-${(page - 1) * 100 + index}.ts` })));
      }
      if (page === 31) return Response.json([]);
      assert.fail(`Unexpected changed-file page ${page}`);
    },
  });
  const files = await provider.listChangedFiles({ number: 42 });
  assert.equal(files.length, 3_000);
  assert.equal(files[2_999], 'src/file-2999.ts');
});

test('the post-merge API returns durable Run summary evidence or a precise 404', async () => {
  const { registerPostMergeApi } = await import('../dist/post-merge-api.js');
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  const { default: Fastify } = await import('fastify');
  const store = inMemoryPostMergeStore();
  const completed = await store.save(run, {
    status: 'closed',
    mergeEvent: mergeEvent(),
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    metrics: {
      leadTimeMs: 43_200_000,
      humanWaitMs: 2_700_000,
      ciRounds: 2,
      ciFailures: 1,
      reviewRounds: 2,
      changedFiles: ['docs/feature.md'],
      spendMicros: 375_000,
      outcome: 'merged',
    },
    documentationChanges: [{ path: 'docs/feature.md', url: `${target.url}/files` }],
    retroProposals: [],
    links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
    summary: 'stored report',
    reportSha256: 'b'.repeat(64),
    jiraSync: { status: 'done', attempts: 1, commentId: '901', transitionedAt: '2026-01-01T12:02:00.000Z', lastError: null },
    detail: 'closed',
  });
  const app = Fastify();
  await app.register(registerPostMergeApi, { store });

  const found = await app.inject({ method: 'GET', url: '/runs/DEMO-23/1/post-merge' });
  assert.equal(found.statusCode, 200);
  assert.equal(found.json().reportSha256, completed.reportSha256);
  assert.equal(found.json().metrics.outcome, 'merged');
  assert.equal(found.json().jiraSync.commentId, '901');

  const missing = await app.inject({ method: 'GET', url: '/runs/DEMO-23/2/post-merge' });
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().message, /No post-merge record/);
  await app.close();
});

test('worker configuration validates post-merge Jira settings without requiring credentials for simulations', async () => {
  const { postMergeActivityConfig } = await import('../dist/post-merge-config.js');
  assert.deepEqual(postMergeActivityConfig({}, { evidenceBaseUrl: 'https://erwin.example.test' }), {
    evidenceBaseUrl: 'https://erwin.example.test',
  });
  assert.throws(() => postMergeActivityConfig({ JIRA_BASE_URL: 'https://pilot.atlassian.net' }, {}), /Jira post-merge close requires/);
  const configured = postMergeActivityConfig({
    JIRA_BASE_URL: 'https://pilot.atlassian.net',
    JIRA_EMAIL: 'erwin@example.test',
    JIRA_API_TOKEN: 'synthetic-token',
    JIRA_CLOUD_ID: '12345678-1234-1234-1234-123456789abc',
    JIRA_RUN_FIELD: 'customfield_10001',
  }, {
    github: { repository: 'example/project', baseBranch: 'main', token: 'synthetic-github-token' },
    evidenceBaseUrl: 'https://erwin.example.test',
  });
  assert.equal(configured.github.repository, 'example/project');
  assert.equal(configured.evidenceBaseUrl, 'https://erwin.example.test');
  assert.equal(configured.jira.baseUrl, 'https://pilot.atlassian.net');
  assert.equal(configured.jira.cloudId, '12345678-1234-1234-1234-123456789abc');
  assert.equal(configured.jira.runField, 'customfield_10001');
  assert.match(configured.jira.authorization, /^Basic /);
});

test('the workflow and activity registry expose the real post-merge and close path', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const { readFile } = await import('node:fs/promises');
  const pool = { query: async () => ({ rows: [] }) };
  const activities = createActivities(pool);
  assert.equal(typeof activities.completePostMerge, 'function');
  assert.equal(typeof activities.closeMergedRun, 'function');
  const workflowSource = await readFile(new URL('../src/workflows.ts', import.meta.url), 'utf8');
  assert.match(workflowSource, /step === 'post-merge'[\s\S]{0,900}completePostMerge\(identity, index, withLiveLabels\(input\.task, planning\), \{ projectedPostCloseSpendMicros \}\)/);
  assert.match(workflowSource, /costForStep\(input\.budget, 'post-merge', 'actual', scenario, 'succeeded'\)[\s\S]{0,200}costForStep\(input\.budget, 'close', 'actual', scenario, 'succeeded'\)/);
  assert.match(workflowSource, /step === 'close'[\s\S]{0,800}closeMergedRun\(identity, index\)/);
  assert.match(workflowSource, /completePostMerge[\s\S]{0,200}heartbeatTimeout: '2 minutes'/);
  assert.match(workflowSource, /completePostMerge[\s\S]{0,220}maximumAttempts: 5/);
  assert.match(workflowSource, /closeMergedRun[\s\S]{0,420}maximumAttempts: 11/);
  assert.match(workflowSource, /closeMergedRun[\s\S]{0,420}heartbeatTimeout: '2 seconds'/);
  assert.match(workflowSource, /runOutcome: postMerge\.record\.metrics\.outcome/);
  assert.match(workflowSource, /execution\.runOutcome === 'failed'[\s\S]{0,200}schedulerOutcome = 'failed'/);
});

test('transient deployment and Jira failures do not consume the retryable step outcome', async () => {
  const writes = [];
  const pool = {
    query: async (_sql, params = []) => {
      writes.push(params);
      return { rows: [] };
    },
  };
  const waiting = await activityFixture({
    pool,
    maxDeploymentPolls: 1,
    deploymentStates: [{ state: 'pending', detail: 'still deploying', url: null }],
  });
  await assert.rejects(waiting.activities.completePostMerge(run, 10, { labels: ['deploy'] }), /did not reach a terminal result/);
  assert.equal(writes.some((params) => params[4] === 'failed'), false);

  writes.length = 0;
  const closing = await activityFixture({ pool });
  const completed = await closing.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(completed.status, 'summarized');
  writes.length = 0;
  const failing = closing.activities.withJira({
    async closeRun() { throw new Error('temporary Jira outage'); },
  });
  await assert.rejects(failing.closeMergedRun(run, 11), /temporary Jira outage/);
  assert.equal(writes.some((params) => params[4] === 'failed'), false);
});

test('an older Run never writes to or closes a reopened Jira Task owned by a newer Run', async () => {
  const { jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  const requests = [];
  const client = jiraPostMergeClient({
    baseUrl: 'https://jira.example.test',
    authorization: 'Basic fixture',
    runField: 'customfield_10001',
  }, async (url, options = {}) => {
    requests.push([options.method ?? 'GET', new URL(url).pathname]);
    return Response.json({
      key: run.jiraKey,
      fields: { status: { name: 'In Progress' }, customfield_10001: 2 },
    });
  });
  const error = await client.closeRun({
    run,
    outcome: 'merged',
    summary: 'summary',
    summaryUrl: 'https://erwin.example.test/summary',
    reportSha256: 'c'.repeat(64),
  }).catch((caught) => caught);
  assert.equal(error.nonRetryable, true);
  assert.equal(error.type, 'JiraRunOwnershipMismatch');
  assert.match(error.message, /Run 2/);
  assert.equal(requests.some(([method]) => method !== 'GET'), false);
});

test('cancellation during Jira comment reconciliation stops before the issue transition', async () => {
  const { jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  const controller = new AbortController();
  const cancellation = new Error('close cancelled');
  const requests = [];
  const client = jiraPostMergeClient({
    baseUrl: 'https://jira.example.test',
    authorization: 'Basic fixture',
    runField: 'customfield_10001',
  }, async (url, options = {}) => {
    const path = new URL(url).pathname;
    const method = options.method ?? 'GET';
    requests.push([method, path]);
    if (method === 'GET' && path.endsWith(`/issue/${run.jiraKey}`)) {
      return Response.json({ key: run.jiraKey, fields: { status: { name: 'In Progress' }, customfield_10001: run.run } });
    }
    if (method === 'GET' && path.endsWith('/comment')) return Response.json({ total: 0, comments: [] });
    if (method === 'POST' && path.endsWith('/comment')) {
      controller.abort();
      return Response.json({ id: '91' }, { status: 201 });
    }
    if (method === 'GET' && path.endsWith('/transitions')) return Response.json({ transitions: [{ id: '31', to: { name: 'Done' } }] });
    if (method === 'POST' && path.endsWith('/transitions')) return new Response(null, { status: 204 });
    assert.fail(`Unexpected Jira request ${method} ${path}`);
  }, {
    cancellationSignal: () => controller.signal,
    throwIfCancelled() {
      if (controller.signal.aborted) throw cancellation;
    },
  });
  const error = await client.closeRun({
    run,
    outcome: 'merged',
    summary: 'summary',
    summaryUrl: 'https://erwin.example.test/summary',
    reportSha256: 'c'.repeat(64),
  }).catch((caught) => caught);
  assert.equal(error, cancellation);
  assert.equal(requests.some(([method, path]) => method === 'POST' && path.endsWith('/transitions')), false);
});

test('post-merge evidence rejects a confirmed PR merge that does not match the approved revision', async () => {
  const otherSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const fixture = await activityFixture({ confirmedHeadSha: otherSha });
  await assert.rejects(
    fixture.activities.completePostMerge(run, 10, { labels: [] }),
    /approved revision|does not match/i,
  );
  assert.equal(await fixture.postMergeStore.read(run), null);
  assert.equal(fixture.calls.files, 0);
});

test('the Jira post-merge client does not retry permanent HTTP rejections', async () => {
  const { jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  const client = jiraPostMergeClient({
    baseUrl: 'https://jira.example.test',
    authorization: 'Basic fixture',
    runField: 'customfield_10001',
  }, async () => Response.json({ message: 'forbidden' }, { status: 403 }));
  const error = await client.closeRun({
    run,
    outcome: 'merged',
    summary: 'summary',
    summaryUrl: 'https://erwin.example.test/summary',
    reportSha256: 'c'.repeat(64),
  }).catch((caught) => caught);
  assert.equal(error.nonRetryable, true);
  assert.equal(error.type, 'JiraRequestRejected');
});

test('post-merge Jira configuration refuses plaintext credential transport', async () => {
  const { postMergeActivityConfig } = await import('../dist/post-merge-config.js');
  assert.throws(() => postMergeActivityConfig({
    JIRA_BASE_URL: 'http://jira.example.test',
    JIRA_EMAIL: 'owner@example.test',
    JIRA_API_TOKEN: 'synthetic-token',
    JIRA_RUN_FIELD: 'customfield_10001',
  }), /https/i);
  const local = postMergeActivityConfig({
    JIRA_BASE_URL: 'http://127.0.0.1:3900',
    JIRA_EMAIL: 'owner@example.test',
    JIRA_API_TOKEN: 'synthetic-token',
    JIRA_RUN_FIELD: 'customfield_10001',
  });
  assert.equal(local.jira.baseUrl, 'http://127.0.0.1:3900');
});

test('simulated fallback does not mark post-merge or close timeline events as real work', async () => {
  const { createPostMergeActivities } = await import('../dist/post-merge-activities.js');
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const writes = [];
  const pool = {
    query: async (_sql, params = []) => {
      writes.push(params);
      return { rows: [] };
    },
  };
  const activities = createPostMergeActivities(pool, {}, {
    postMergeStore: inMemoryPostMergeStore(),
    mergeQueueStore: inMemoryMergeQueueStore(),
    serializedMergeStore: inMemorySerializedMergeStore(),
    provider: {
      async confirmMerge() { throw new Error('must not be called'); },
      async listChangedFiles() { return []; },
      async deploymentForSha() { return { state: 'none', detail: 'none', url: null }; },
    },
  });
  assert.equal((await activities.completePostMerge(run, 10, { labels: [] })).status, 'unavailable');
  assert.equal((await activities.closeMergedRun(run, 11)).status, 'unavailable');
  assert.equal(writes.length, 0);
});

test('post-merge tables are covered by health checks and existing-volume migration instructions', async () => {
  const { readFile } = await import('node:fs/promises');
  const api = await readFile('src/api.ts', 'utf8');
  assert.match(api, /requiredHealthTables[\s\S]*'post_merge_runs'/);
  assert.match(api, /requiredHealthTables[\s\S]*'human_decision_requests'/);
  const documentation = await readFile('docs/post-merge-close.md', 'utf8');
  assert.match(documentation, /db\/024-post-merge\.sql/);
  assert.match(documentation, /existing (?:local )?(?:PostgreSQL|Compose) volume/i);
});

test('human decision requests are recorded once with their exact request time', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const writes = [];
  const activities = createActivities({
    query: async (sql, values = []) => {
      writes.push({ sql, values });
      return { rows: [], rowCount: 1 };
    },
  });
  const request = {
    gate: 'plan-approval',
    revision: 'plan-revision-1',
    decisionRound: 2,
    reason: 'Approve the risky plan',
    evidenceUrl: 'https://erwin.example.test/evidence',
    actions: ['approve', 'reject'],
  };
  await activities.recordHumanDecisionRequest(run, request);
  await activities.recordHumanDecisionRequest(run, request);
  assert.equal(writes.length, 2);
  assert.match(writes[0].sql, /INSERT INTO human_decision_requests/);
  assert.match(writes[0].sql, /ON CONFLICT DO NOTHING/);
  assert.deepEqual(writes[0].values.slice(0, 6), [run.jiraKey, run.run, run.executionId, 'plan-approval', 'plan-revision-1', 2]);
  assert.deepEqual(writes[0].values.slice(6), [run.workflowId, request.reason, request.evidenceUrl, request.actions]);
  await activities.recordHumanDecisionRequest(run, {...request, evidenceUrl: 'https://erwin.example.test/evidence?secret=PRIVATE'});
  assert.equal(writes[2].values[8], null, 'do not store a credential-bearing query URL in queue evidence');
});

test('post-merge Jira close resolves the admitted project site when no static JIRA_BASE_URL is configured', async () => {
  const { postMergeActivityConfig } = await import('../dist/post-merge-config.js');
  const { createPostMergeActivities } = await import('../dist/post-merge-activities.js');
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  const pilot = {
    version: 1,
    project: { jira: { baseUrl: 'https://project-site.atlassian.net', projectKey: 'DEMO', cloudId: '123e4567-e89b-42d3-a456-426614174000' } },
    readiness: { canAcceptWork: false },
  };
  const config = postMergeActivityConfig({
    JIRA_EMAIL: 'ops@example.test',
    JIRA_API_TOKEN: 'synthetic-token',
    JIRA_CLOUD_ID: '999e4567-e89b-42d3-a456-426614174000',
    JIRA_RUN_FIELD: 'customfield_10001',
    JIRA_PILOT_RECORD: '/fixtures/pilot.json',
  }, {}, { readPilot: async () => pilot });
  assert.equal(config.jira.baseUrl, undefined);
  assert.equal(typeof config.readPilot, 'function');

  const store = inMemoryPostMergeStore();
  const mergeEventValue = mergeEvent();
  const saved = await store.save(run, {
    status: 'summarized',
    mergeEvent: mergeEventValue,
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    metrics: {
      leadTimeMs: 1, humanWaitMs: 0, ciRounds: 1, ciFailures: 0, reviewRounds: 1,
      changedFiles: [], spendMicros: 0, outcome: 'merged',
    },
    documentationChanges: [],
    retroProposals: [],
    links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
    summary: 'Run summary evidence',
    reportSha256: 'a'.repeat(64),
    jiraSync: { status: 'pending', attempts: 0, detail: '' },
    detail: 'ready',
  });
  const origins = [];
  const activities = createPostMergeActivities(null, config, {
    postMergeStore: store,
    mergeQueueStore: { async read() { return null; }, async save() { throw new Error('unused'); } },
    jiraFetch: async (url) => {
      const requestUrl = new URL(url);
      origins.push(requestUrl.origin);
      if (requestUrl.pathname.endsWith('/comment')) {
        return Response.json({
          total: 1,
          comments: [{
            id: '44',
            properties: [{ key: 'pc-erwin-post-merge-report', value: { workflowId: run.workflowId } }],
          }],
        });
      }
      if (requestUrl.pathname.endsWith('/comment/44')) return Response.json({ id: '44' });
      if (requestUrl.pathname.endsWith(`/issue/${run.jiraKey}`)) {
        return Response.json({ key: run.jiraKey, fields: { status: { name: 'Done' }, customfield_10001: run.run } });
      }
      assert.fail(`Unexpected dynamic Jira URL ${url}`);
    },
  });
  const closed = await activities.closeMergedRun(run, 11);
  assert.equal(closed.status, 'closed');
  assert.deepEqual([...new Set(origins)], ['https://api.atlassian.com']);
  assert.equal((await store.read(run)).summary, saved.summary);

  pilot.project.jira.cloudId = null;
  await store.update(run, (record) => ({ ...record, status: 'summarized', detail: 'ready for direct-auth close' }));
  origins.length = 0;
  const directClose = await activities.closeMergedRun(run, 11);
  assert.equal(directClose.status, 'closed');
  assert.deepEqual([...new Set(origins)], ['https://project-site.atlassian.net']);
});

test('permanent GitHub and Jira configuration failures are non-retryable', async () => {
  const { githubPostMergeProvider, jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  const github = githubPostMergeProvider({
    repository: 'example/project',
    token: 'synthetic-token',
    apiUrl: 'https://github.example.test/api',
  }, { fetchFn: async () => Response.json({ message: 'not found' }, { status: 404 }) });
  const githubError = await github.confirmMerge({ number: 42 }).catch((caught) => caught);
  assert.equal(githubError.nonRetryable, true);
  assert.equal(githubError.type, 'GitHubPostMergeRejected');

  const jira = jiraPostMergeClient({
    baseUrl: 'https://jira.example.test',
    authorization: 'Basic fixture',
    runField: 'customfield_10001',
  }, async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/comment')) {
      return Response.json({
        total: 1,
        comments: [{ id: '44', properties: [{ key: 'pc-erwin-post-merge-report', value: { workflowId: run.workflowId } }] }],
      });
    }
    if (path.endsWith('/comment/44')) return Response.json({ id: '44' });
    if ((options.method ?? 'GET') === 'GET' && path.endsWith(`/issue/${run.jiraKey}`)) {
      return Response.json({ key: run.jiraKey, fields: { status: { name: 'In Progress' }, customfield_10001: run.run } });
    }
    if (path.endsWith('/transitions')) return Response.json({ transitions: [{ id: '31', to: { name: 'Failed' } }] });
    assert.fail(`Unexpected Jira fixture request ${url}`);
  });
  const jiraError = await jira.closeRun({
    run,
    outcome: 'merged',
    summary: 'summary',
    summaryUrl: 'https://erwin.example.test/summary',
    reportSha256: 'c'.repeat(64),
  }).catch((caught) => caught);
  assert.equal(jiraError.nonRetryable, true);
  assert.equal(jiraError.type, 'JiraTransitionUnavailable');
});

test('close reservation is atomic while an overlapping execution is still active', async () => {
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  const store = inMemoryPostMergeStore();
  await store.save(run, {
    status: 'summarized',
    mergeEvent: mergeEvent(),
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    metrics: {
      leadTimeMs: 1, humanWaitMs: 0, ciRounds: 1, ciFailures: 0, reviewRounds: 1,
      changedFiles: [], spendMicros: 0, outcome: 'merged',
    },
    documentationChanges: [],
    retroProposals: [],
    links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
    summary: 'Run summary evidence',
    reportSha256: 'a'.repeat(64),
    jiraSync: { status: 'pending', attempts: 0, detail: '' },
    detail: 'ready',
  });
  const first = await store.beginClose(run, {
    jiraSync: { status: 'in-progress', attempts: 1, detail: '' },
    detail: 'closing',
  }, 600_000);
  assert.equal(first.status, 'closing');
  assert.equal(await store.beginClose(run, {
    jiraSync: { status: 'in-progress', attempts: 2, detail: '' },
    detail: 'closing again',
  }, 600_000), null);
  const reclaimed = await store.beginClose(run, {
    jiraSync: { status: 'in-progress', attempts: 2, detail: '' },
    detail: 'closing again',
  }, -1);
  assert.equal(reclaimed.jiraSync.attempts, 2);
});

test('overlapping close retries cannot both enter the Jira write path', async () => {
  const fixture = await activityFixture();
  const completed = await fixture.activities.completePostMerge(run, 10, { labels: [] });
  assert.equal(completed.status, 'summarized');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let jiraCalls = 0;
  const closing = fixture.activities.withJira({
    async closeRun() {
      jiraCalls += 1;
      await gate;
      return { status: 'closed', transitioned: true, commentId: '88' };
    },
  });
  const first = closing.closeMergedRun(run, 11);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(closing.closeMergedRun(run, 11), /already reserved|in progress/i);
  release();
  assert.equal((await first).status, 'closed');
  assert.equal(jiraCalls, 1);
});

test('post-merge close fences external Jira writes with a PostgreSQL advisory lock', async () => {
  const { createPostMergeActivities } = await import('../dist/post-merge-activities.js');
  const { inMemoryPostMergeStore } = await import('../dist/post-merge-store.js');
  async function closeWithFence(acquired, identity = run) {
    const store = inMemoryPostMergeStore();
    await store.save(identity, {
      status: 'summarized',
      mergeEvent: mergeEvent(),
      deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
      metrics: {
        leadTimeMs: 1, humanWaitMs: 0, ciRounds: 1, ciFailures: 0, reviewRounds: 1,
        changedFiles: [], spendMicros: 0, outcome: 'merged',
      },
      documentationChanges: [],
      retroProposals: [],
      links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
      summary: 'Run summary evidence',
      reportSha256: 'a'.repeat(64),
      jiraSync: { status: 'pending', attempts: 0, detail: '' },
      detail: 'ready',
    });
    const queries = [];
    let releases = 0;
    const client = {
      async query(sql, values = []) {
        queries.push({ sql, values });
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired }] };
        return { rows: [] };
      },
      release() { releases += 1; },
    };
    let jiraCalls = 0;
    const activities = createPostMergeActivities({ connect: async () => client, query: async () => ({ rows: [] }) }, {}, {
      postMergeStore: store,
      mergeQueueStore: { async read() { return null; }, async save() { throw new Error('unused'); } },
      recordEvents: false,
    }).withJira({
      async closeRun() {
        jiraCalls += 1;
        return { status: 'closed', transitioned: true, commentId: '88' };
      },
    });
    const result = await activities.closeMergedRun(identity, 11).catch((caught) => caught);
    return { result, queries, releases, jiraCalls };
  }

  const closed = await closeWithFence(true);
  assert.equal(closed.result.status, 'closed');
  assert.equal(closed.jiraCalls, 1);
  assert.equal(closed.queries[0].sql.includes('pg_try_advisory_lock'), true);
  assert.equal(closed.queries.at(-1).sql.includes('pg_advisory_unlock'), true);
  assert.equal(closed.releases, 1);

  const busy = await closeWithFence(false, { ...run, run: 2, workflowId: 'lead/DEMO-23/2' });
  assert.match(busy.result.message, /advisory close fence/i);
  assert.equal(busy.jiraCalls, 0);
  assert.equal(busy.releases, 1);
});

test('a close reservation uses the fence connection instead of waiting for a second pooled connection', async () => {
  const { createPostMergeActivities } = await import('../dist/post-merge-activities.js');
  const { Pool } = await import('pg');
  const merge = mergeEvent();
  const record = (status, jiraSync = { status: 'pending', attempts: 0, commentId: null, transitionedAt: null, lastError: null }) => ({
    jira_key: run.jiraKey,
    run: run.run,
    workflow_id: run.workflowId,
    execution_id: run.executionId,
    status,
    merge_event: merge,
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    metrics: {
      leadTimeMs: 1, humanWaitMs: 0, ciRounds: 1, ciFailures: 0, reviewRounds: 1,
      changedFiles: [], spendMicros: 0, outcome: 'merged',
    },
    documentation_changes: [],
    retro_proposals: [],
    links: { summaryUrl: 'https://erwin.example.test/runs/DEMO-23/1/post-merge' },
    summary: 'Run summary evidence',
    report_sha256: 'a'.repeat(64),
    jira_sync: jiraSync,
    detail: 'ready',
    created_at: new Date('2026-01-01T12:00:00.000Z'),
    updated_at: new Date('2026-01-01T12:00:00.000Z'),
  });
  let current = record('summarized');
  const poolQueries = [];
  const clientQueries = [];
  const client = {
    async query(sql, values = []) {
      clientQueries.push({ sql, values });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes('SELECT * FROM post_merge_runs')) return { rows: [current] };
      if (sql.includes('UPDATE post_merge_runs')) {
        const closing = values[2] && typeof values[2] === 'string' && values[2].startsWith('{')
          ? JSON.parse(values[2])
          : current.jira_sync;
        current = record(values[2] === 'closing' || sql.includes("status = 'closing'") ? 'closing' : values[2] ?? current.status, closing);
        return { rows: [current] };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  let sharedPoolConnects = 0;
  const fencePool = { connect: async () => client };
  const pool = new Pool({ connectionString: 'postgresql://erwin:unused@127.0.0.1:1/erwin', connectionTimeoutMillis: 100 });
  pool.connect = async () => {
    sharedPoolConnects += 1;
    return client;
  };
  pool.query = async (sql, values = []) => {
    poolQueries.push({ sql, values });
    if (sql.includes('SELECT * FROM post_merge_runs')) return { rows: [current] };
    return { rows: [], rowCount: 1 };
  };
  const activities = createPostMergeActivities(pool, { fencePool }, { recordEvents: false }).withJira({
    async closeRun() {
      return { status: 'closed', transitioned: true, commentId: '88' };
    },
  });
  const closed = await activities.closeMergedRun(run, 11);
  assert.equal(closed.status, 'closed');
  assert.equal(clientQueries.filter(({ sql }) => sql.includes('UPDATE post_merge_runs')).length, 2);
  assert.equal(poolQueries.filter(({ sql }) => sql.includes('UPDATE post_merge_runs')).length, 0);
  assert.equal(sharedPoolConnects, 0);
  const { readFile } = await import('node:fs/promises');
  const workerSource = await readFile('src/worker.ts', 'utf8');
  assert.match(workerSource, /postMergeFencePool[\s\S]{0,240}max: 2/);
  assert.match(workerSource, /postMergeFencePool\.end\(\)/);
  const activitiesSource = await readFile('src/post-merge-activities.ts', 'utf8');
  const firstHeartbeat = activitiesSource.indexOf("context?.heartbeat('Jira post-merge close started')");
  const fenceWait = activitiesSource.indexOf('await acquireCloseFence(run)');
  assert.ok(firstHeartbeat >= 0);
  assert.ok(fenceWait > firstHeartbeat, 'close heartbeats must start before waiting for the isolated fence pool');
  assert.match(activitiesSource, /Promise\.race\(\[connectPromise, cancellation\]\)/);
  assert.match(activitiesSource, /cancellationSignal\.aborted[\s\S]{0,500}pg_try_advisory_lock/);
});

test('project admission carries the configured deployment target to post-merge evidence', async () => {
  const { createProjectAdmissionReader } = await import('../dist/project-intake.js');
  const reader = createProjectAdmissionReader({
    query: async () => ({
      rows: [{
        lifecycle_status: 'ready',
        intake_enabled: true,
        readiness: { canAcceptWork: true, jiraCloudId: null },
        settings: {
          jira: { baseUrl: 'https://project-site.atlassian.net', projectKey: 'DEMO' },
          deploy: { enabled: true, target: 'production' },
        },
      }],
    }),
  }, async () => null);
  const record = await reader(run);
  assert.equal(record.project.deploy.target, 'production');
});

test('post-merge project routing survives blocked or draining projects after intake', async () => {
  const { createProjectRoutingReader } = await import('../dist/project-intake.js');
  const reader = createProjectRoutingReader({
    query: async () => ({
      rows: [{
        lifecycle_status: 'offboarding',
        intake_enabled: false,
        readiness: { canAcceptWork: false, jiraCloudId: null },
        settings: {
          jira: { baseUrl: 'https://project-site.atlassian.net', projectKey: 'DEMO' },
          deploy: { enabled: true, target: 'production' },
        },
      }],
    }),
  }, async () => null);
  const record = await reader(run);
  assert.equal(record.project.jira.baseUrl, 'https://project-site.atlassian.net');
  assert.equal(record.project.deploy.target, 'production');
});

test('every native PR approval loop records decision waits for post-merge evidence', async () => {
  const ts = await import('typescript');
  const { readFile } = await import('node:fs/promises');
  const source = ts.createSourceFile('workflows.ts', await readFile('src/workflows.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'runNativePrApprovalLoop') calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.equal(calls.length, 3);
  // Verify the decision-request recording flag directly, not the total
  // argument count. Step admission is an independent optional ninth flag,
  // and only the top-level approval step has already reserved/admitted work.
  assert.deepEqual(calls.map(call => call.arguments[7]?.getText(source)),
    ['postMergeCloseEnabled', 'postMergeCloseEnabled', 'postMergeCloseEnabled']);
  assert.deepEqual(calls.map(call => call.arguments[8]?.getText(source) ?? null),
    ['true', null, null]);
});

test('pending human decision handlers accept replies before durable request publication', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile('src/workflows.ts', 'utf8');
  for (const declaration of ['async function resolveHumanDecision', 'async function resolveNativePrApprovalDecision']) {
    const start = workflow.indexOf(declaration);
    const registered = workflow.indexOf('registry.register(request, gate);', start);
    const published = workflow.indexOf('await recordHumanDecisionRequest(run, request);', registered);
    assert.ok(start >= 0, `${declaration} must exist`);
    assert.ok(registered > start, `${declaration} must register its update handler`);
    assert.ok(published > registered, `${declaration} must register before publishing the durable pending request`);
  }
  const submitter = await readFile('src/decision-service.ts', 'utf8');
  assert.match(submitter, /while \(result\.status === 'stale' && !result\.current/);
});
