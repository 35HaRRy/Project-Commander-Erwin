import assert from 'node:assert/strict';
import { test } from 'node:test';

const run = { jiraKey: 'DEMO-21', run: 1, workflowId: 'lead/DEMO-21/1', executionId: '5f30e053-0127-4a4f-a7aa-b2ea7ce8f6e7' };
const headSha = '0123456789abcdef0123456789abcdef01234567';
const correctedHeadSha = '89abcdef0123456789abcdef0123456789abcdef';
const followupHeadSha = 'cccccccccccccccccccccccccccccccccccccccc';
const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const mergeCommitSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const mergeGroupSha = 'dddddddddddddddddddddddddddddddddddddddd';
const combinedSerializedHeadSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const target = {
  number: 42,
  url: 'https://github.example.test/example/project/pull/42',
  title: 'Implement the queued change',
  branch: 'pc-erwin/demo-21/run-1',
};

function entry(overrides = {}) {
  return {
    id: 'MQUE_entry',
    state: 'AWAITING_CHECKS',
    position: 1,
    enqueuedAt: '2026-12-16T00:00:00.000Z',
    headSha: mergeGroupSha,
    baseSha,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    pullRequest: {
      nodeId: 'PR_42',
      number: target.number,
      state: 'OPEN',
      merged: false,
      mergedAt: null,
      mergeCommitSha: null,
      headSha,
      baseSha,
      baseBranch: 'main',
      isInMergeQueue: false,
    },
    entry: null,
    ...overrides,
  };
}

function nativeInspection() {
  return {
    eligibility: 'eligible',
    path: 'native',
    branch: 'main',
    protection: {
      protected: true,
      mergeQueueConfigured: true,
      strictRequiredChecks: true,
      requiredChecks: [{ context: 'test', appId: 1 }],
    },
    issues: [],
  };
}

function approvalRecord() {
  return {
    status: 'approved',
    currentRound: 1,
    target,
    rounds: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    detail: 'approved',
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function githubFixture(scenario, capture = { graphql: [], rest: [] }) {
  return async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const repo = '/repos/example/project';
    if (path === '/graphql' || path === '/api/graphql') {
      const body = JSON.parse(init.body);
      capture.graphql.push(body);
      if (String(body.query).includes('dequeuePullRequest')) {
        return jsonResponse({ data: { dequeuePullRequest: { mergeQueueEntry: { id: 'MQUE_entry', state: 'QUEUED' } } } });
      }
      if (String(body.query).includes('enqueuePullRequest')) {
        return jsonResponse({ data: { enqueuePullRequest: { mergeQueueEntry: {
          id: 'MQUE_entry', state: 'QUEUED', position: 1, enqueuedAt: '2026-12-16T00:00:00.000Z',
          headCommit: null, baseCommit: null,
        } } } });
      }
      if (String(body.query).includes('pullRequest(number:')) {
        return jsonResponse({ data: { repository: { pullRequest: {
          id: 'PR_42', number: 42, state: 'OPEN', merged: false, mergedAt: null,
          mergeCommit: null, headRefOid: headSha, baseRefOid: baseSha, baseRefName: scenario === 'retargeted' ? 'release' : 'main',
          isInMergeQueue: false, mergeQueueEntry: null,
        } } } });
      }
      const mergeQueueConfigured = scenario === 'missing-queue'
        ? false
        : scenario === 'retargeted'
          ? body.variables?.branch === 'release'
          : true;
      return jsonResponse({ data: { repository: { mergeQueue: mergeQueueConfigured ? { id: 'MQ_1' } : null } } });
    }
    capture.rest.push({ path, method: init.method ?? 'GET' });
    if (path === repo) {
      return jsonResponse({
        default_branch: 'main',
        visibility: scenario === 'private-enterprise' ? 'private' : 'public',
        owner: { type: scenario === 'user-owned' ? 'User' : 'Organization', login: 'example' },
        permissions: { push: true },
      });
    }
    if (path === '/orgs/example') {
      return jsonResponse({ plan: { name: scenario === 'private-enterprise' ? 'enterprise' : 'free' } });
    }
    const branchMatch = path.match(new RegExp(`^${repo}/branches/([^/]+)$`));
    if (branchMatch) {
      return jsonResponse({ protected: scenario !== 'unprotected', commit: { sha: baseSha } });
    }
    const rulesMatch = path.match(new RegExp(`^${repo}/rules/branches/([^/]+)$`));
    if (rulesMatch) {
      if (scenario === 'service-error') return new Response('outage', { status: 503 });
      const branchName = decodeURIComponent(rulesMatch[1]);
      const queueConfigured = scenario === 'missing-queue'
        ? false
        : scenario === 'retargeted'
          ? branchName === 'release'
          : true;
      return jsonResponse([
        ...(queueConfigured ? [{ type: 'merge_queue' }] : []),
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: scenario === 'missing-checks' ? [] : [{ context: 'test', integration_id: 1 }],
          },
        },
      ]);
    }
    const classicMatch = path.match(new RegExp(`^${repo}/branches/([^/]+)/protection/required_status_checks$`));
    if (classicMatch) {
      if (scenario === 'classic-forbidden') return new Response('forbidden', { status: 403 });
      return new Response('not found', { status: 404 });
    }
    throw new Error(`Unexpected fixture request ${path}`);
  };
}

const githubConfig = {
  repository: 'example/project',
  baseBranch: 'main',
  token: 'fixture-token',
  apiUrl: 'https://github.example.test',
};

test('merge queue snapshots distinguish queued work, merged evidence, stale heads and conflicts', async () => {
  const { evaluateMergeQueueSnapshot } = await import('../dist/merge-queue.js');

  assert.deepEqual(evaluateMergeQueueSnapshot(snapshot(), headSha), { status: 'not-queued' });

  const awaiting = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true },
    entry: entry(),
  }), headSha);
  assert.equal(awaiting.status, 'awaiting-checks');
  assert.equal(awaiting.entry.baseSha, baseSha);

  const merged = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: {
      ...snapshot().pullRequest,
      state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:05:00.000Z', mergeCommitSha,
    },
  }), headSha);
  assert.equal(merged.status, 'merged');
  assert.equal(merged.mergeCommitSha, mergeCommitSha);

  const stale = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: { ...snapshot().pullRequest, headSha: correctedHeadSha },
  }), headSha);
  assert.equal(stale.status, 'stale-head');
  assert.equal(stale.currentHeadSha, correctedHeadSha);

  const mergedWithUnapprovedHead = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: {
      ...snapshot().pullRequest,
      headSha: correctedHeadSha,
      state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:06:00.000Z', mergeCommitSha,
    },
  }), headSha);
  assert.equal(mergedWithUnapprovedHead.status, 'stale-head');
  assert.equal(mergedWithUnapprovedHead.currentHeadSha, correctedHeadSha);

  const queuedWithoutGroupCommits = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true },
    entry: entry({ state: 'QUEUED', headSha: null, baseSha: null }),
  }), headSha);
  assert.equal(queuedWithoutGroupCommits.status, 'queued');

  const syntheticGroupHead = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true },
    entry: entry({ state: 'AWAITING_CHECKS', headSha: mergeGroupSha }),
  }), headSha);
  assert.equal(syntheticGroupHead.status, 'awaiting-checks');
  assert.equal(syntheticGroupHead.entry.headSha, mergeGroupSha);

  const conflict = evaluateMergeQueueSnapshot(snapshot({
    pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true },
    entry: entry({ state: 'UNMERGEABLE' }),
  }), headSha);
  assert.equal(conflict.status, 'conflict');
  assert.match(conflict.detail, /UNMERGEABLE|combined/i);
});

test('conflict recovery goes through implementation, CI, independent review and renewed approval before requeueing', async () => {
  const { mergeConflictHandoff, runNativeMergeQueueLoop } = await import('../dist/merge-queue.js');
  const order = [];
  const mergeRevisions = [];
  const serializedHandoff = 'serialized conflict handoff requiring implementation, CI, independent review and renewed human approval';
  const result = await runNativeMergeQueueLoop({
    target,
    approvedRevision: headSha,
    mergeApprovedRevision: async ({ revision }) => {
      mergeRevisions.push(revision);
      order.push(`merge:${revision.slice(0, 4)}`);
      return revision === headSha
        ? { status: 'conflict', detail: 'The merge group cannot be combined with main', entry: entry({ state: 'UNMERGEABLE' }), handoff: serializedHandoff }
        : { status: 'merged', detail: 'merged', mergeCommitSha };
    },
    correctConflict: async (request) => {
      order.push(`implement:${request.round}`);
      assert.equal(request.handoff, serializedHandoff);
      assert.match(request.handoff, /CI/i);
      assert.match(request.handoff, /independent review/i);
      assert.match(request.handoff, /renewed human approval/i);
      return { status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' };
    },
    verifyAndReview: async () => {
      order.push('ci+review');
      return { status: 'approved', detail: 'CI and independent review approved the correction' };
    },
    renewApproval: async () => {
      order.push('approval');
      return { status: 'approved', approvedRevision: followupHeadSha, approvedBy: 'U123456', detail: 'renewed' };
    },
  });

  assert.equal(result.status, 'merged');
  assert.equal(result.mergeCommitSha, mergeCommitSha);
  assert.deepEqual(order, [`merge:${headSha.slice(0, 4)}`, 'implement:1', 'ci+review', 'approval', `merge:${followupHeadSha.slice(0, 4)}`]);
  assert.deepEqual(mergeRevisions, [headSha, followupHeadSha]);

  const handoff = mergeConflictHandoff({
    target,
    revision: headSha,
    detail: 'merge conflict in src/feature.ts',
    round: 2,
  });
  assert.match(handoff, /src\/feature\.ts/);
  assert.match(handoff, /round 2/);
  assert.match(handoff, /do not create a replacement Task or PR/i);
});

test('a protection block after conflict correction exposes the renewed revision for resume', async () => {
  const { runNativeMergeQueueLoop } = await import('../dist/merge-queue.js');
  const result = await runNativeMergeQueueLoop({
    target,
    approvedRevision: headSha,
    mergeApprovedRevision: async ({ revision }) => (revision === headSha
      ? { status: 'conflict', detail: 'conflict' }
      : { status: 'blocked', detail: 'required protection is unavailable', protectionBlocked: true }),
    correctConflict: async () => ({ status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' }),
    verifyAndReview: async () => ({ status: 'approved', detail: 'approved evidence' }),
    renewApproval: async () => ({ status: 'approved', approvedRevision: followupHeadSha, approvedBy: 'U123456', detail: 'renewed' }),
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.protectionBlocked, true);
  assert.equal(result.approvedRevision, followupHeadSha);
});

test('resuming a protection-blocked loop preserves already consumed correction rounds', async () => {
  const { runNativeMergeQueueLoop } = await import('../dist/merge-queue.js');
  const first = await runNativeMergeQueueLoop({
    target,
    approvedRevision: headSha,
    mergeApprovedRevision: async ({ revision }) => (revision === headSha
      ? { status: 'conflict', detail: 'conflict' }
      : { status: 'blocked', detail: 'protection unavailable', protectionBlocked: true }),
    correctConflict: async () => ({ status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' }),
    verifyAndReview: async () => ({ status: 'approved', detail: 'approved evidence' }),
    renewApproval: async () => ({ status: 'approved', approvedRevision: followupHeadSha, approvedBy: 'U123456', detail: 'renewed' }),
    maxConflictRounds: 2,
  });
  assert.equal(first.conflictRounds, 1);

  let corrections = 0;
  const resumed = await runNativeMergeQueueLoop({
    target,
    approvedRevision: followupHeadSha,
    initialConflictRound: first.conflictRounds,
    mergeApprovedRevision: async () => ({ status: 'conflict', detail: 'still conflicting' }),
    correctConflict: async () => {
      corrections += 1;
      return { status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' };
    },
    verifyAndReview: async () => ({ status: 'approved', detail: 'approved evidence' }),
    renewApproval: async () => ({ status: 'approved', approvedRevision: correctedHeadSha, approvedBy: 'U123456', detail: 'renewed' }),
    maxConflictRounds: 2,
  });

  assert.equal(resumed.status, 'blocked');
  assert.equal(corrections, 1);
  assert.equal(resumed.conflictRounds, 2);
});

test('conflict recovery stops when renewed approval rejects the correction and bounds repeated conflicts', async () => {
  const { runNativeMergeQueueLoop } = await import('../dist/merge-queue.js');
  let mergeCalls = 0;
  const rejected = await runNativeMergeQueueLoop({
    target,
    approvedRevision: headSha,
    mergeApprovedRevision: async () => {
      mergeCalls += 1;
      return { status: 'conflict', detail: 'conflict' };
    },
    correctConflict: async () => ({ status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' }),
    verifyAndReview: async () => ({ status: 'approved', detail: 'approved evidence' }),
    renewApproval: async () => ({ status: 'rejected', detail: 'supervisor rejected the correction' }),
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.detail, 'supervisor rejected the correction');
  assert.equal(mergeCalls, 1);

  let corrections = 0;
  const blocked = await runNativeMergeQueueLoop({
    target,
    approvedRevision: headSha,
    mergeApprovedRevision: async () => ({ status: 'conflict', detail: 'still conflicting' }),
    correctConflict: async () => {
      corrections += 1;
      return { status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' };
    },
    verifyAndReview: async () => ({ status: 'approved', detail: 'approved evidence' }),
    renewApproval: async () => ({ status: 'approved', approvedRevision: correctedHeadSha, approvedBy: 'U123456', detail: 'renewed' }),
    maxConflictRounds: 2,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(corrections, 2);
});

test('the GitHub provider verifies queue capability and protection with distinct unsupported, configuration and service outcomes', async () => {
  const { githubMergeQueueProvider } = await import('../dist/github-merge-queue.js');

  const eligible = githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('native') });
  const inspection = await eligible.inspectTarget();
  assert.equal(inspection.eligibility, 'eligible');
  assert.equal(inspection.path, 'native');
  assert.equal(inspection.protection.mergeQueueConfigured, true);
  assert.deepEqual(inspection.protection.requiredChecks, [{ context: 'test', appId: 1 }]);
  assert.deepEqual(inspection.issues, []);

  const unsupported = await githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('user-owned') }).inspectTarget();
  assert.equal(unsupported.eligibility, 'ineligible');
  assert.equal(unsupported.path, null);
  assert.ok(unsupported.issues.some((issue) => issue.code === 'merge-queue-unsupported' && issue.category === 'unsupported'));

  const missingQueue = await githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('missing-queue') }).inspectTarget();
  assert.equal(missingQueue.path, null);
  assert.ok(missingQueue.issues.some((issue) => issue.code === 'merge-queue-not-configured' && issue.category === 'configuration'));

  const missingChecks = await githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('missing-checks') }).inspectTarget();
  assert.ok(missingChecks.issues.some((issue) => issue.code === 'required-checks-missing' && issue.category === 'configuration'));

  const outage = await githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('service-error') }).inspectTarget();
  assert.equal(outage.path, null);
  assert.ok(outage.issues.some((issue) => issue.category === 'service'));
});


test('the GitHub provider inspects a retargeted PR base rather than the configured default', async () => {
  const { githubMergeQueueProvider } = await import('../dist/github-merge-queue.js');
  const capture = { graphql: [], rest: [] };
  const provider = githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('retargeted', capture) });
  const inspection = await provider.inspectTarget('release');
  assert.equal(inspection.branch, 'release');
  assert.equal(inspection.path, 'native');
  assert.ok(capture.rest.some(({ path }) => path === '/repos/example/project/rules/branches/release'));
  assert.ok(!capture.rest.some(({ path }) => path === '/repos/example/project/rules/branches/main'));
});


test('valid branch rulesets survive a forbidden classic protection probe', async () => {
  const { githubMergeQueueProvider } = await import('../dist/github-merge-queue.js');
  const inspection = await githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('classic-forbidden') }).inspectTarget();
  assert.equal(inspection.path, 'native');
  assert.equal(inspection.protection.mergeQueueConfigured, true);
  assert.deepEqual(inspection.protection.requiredChecks, [{ context: 'test', appId: 1 }]);
});

test('the merge activity prioritizes unsupported and service classifications over incidental configuration issues', async (t) => {
  const unsupportedProvider = {
    async inspectTarget() {
      const inspection = nativeInspection();
      inspection.path = null;
      inspection.protection.protected = false;
      inspection.issues = [
        { code: 'branch-unprotected', category: 'configuration', detail: 'branch is not protected' },
        { code: 'merge-queue-unsupported', category: 'unsupported', detail: 'merge queue is unavailable for this repository' },
      ];
      return inspection;
    },
    async readPullRequest() { return snapshot(); },
    async enqueuePullRequest() { return entry(); },
  };
  const unsupportedHarness = await mergeActivityHarness(t, unsupportedProvider);
  const unsupported = await unsupportedHarness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(unsupported.status, 'blocked');
  assert.match(unsupported.detail, /protections are unavailable|not protected/);
  await unsupportedHarness.activities.finishNativeMergeQueue(run, 9, 'failed', unsupported.detail);
  assert.equal(await unsupportedHarness.mergeQueueStore.read(run), null);
  assert.equal((await unsupportedHarness.serializedMergeStore.read(run)).status, 'blocked');

  const serviceProvider = {
    ...unsupportedProvider,
    async inspectTarget() {
      const inspection = nativeInspection();
      inspection.path = null;
      inspection.issues = [
        { code: 'required-checks-missing', category: 'configuration', detail: 'required checks are missing' },
        { code: 'github-service', category: 'service', detail: 'GitHub branch rules are temporarily unavailable' },
      ];
      return inspection;
    },
  };
  const serviceHarness = await mergeActivityHarness(t, serviceProvider);
  await assert.rejects(
    serviceHarness.activities.mergeNativeApprovedPr(run, 9),
    /Temporary GitHub Merge Queue outcome requires retry/,
  );
  assert.equal((await serviceHarness.mergeQueueStore.read(run)).status, 'failed');
  assert.equal(await serviceHarness.serializedMergeStore.read(run), null);
});

test('a confirmed unsupported merge queue uses the serialized fallback instead of direct native queueing', async (t) => {
  const unsupportedProvider = {
    async inspectTarget() {
      const inspection = nativeInspection();
      inspection.path = null;
      inspection.eligibility = 'ineligible';
      inspection.protection.mergeQueueConfigured = false;
      inspection.issues = [{ code: 'merge-queue-unsupported', category: 'unsupported', detail: 'merge queue is unavailable for this repository' }];
      return inspection;
    },
    async readPullRequest() { return snapshot(); },
    async enqueuePullRequest() { throw new Error('native queue must not be used for an unsupported repository'); },
  };
  const state = { merged: false };
  const calls = { updateBranch: 0, merge: [], checks: [] };
  const serializedProvider = {
    async inspectTarget() { return unsupportedProvider.inspectTarget(); },
    async readPullRequest() {
      return {
        pullRequest: {
          number: target.number,
          state: state.merged ? 'MERGED' : 'OPEN',
          merged: state.merged,
          mergedAt: state.merged ? '2026-12-16T00:05:00.000Z' : null,
          mergeCommitSha: state.merged ? mergeCommitSha : null,
          headSha,
          baseSha: baseSha,
          baseBranch: target.baseBranch ?? 'main',
        },
      };
    },
    async readTargetBranch() { return { name: 'main', sha: baseSha, protected: true }; },
    async readCommitParents() { return []; },
    async mergeTargetIntoPullRequestBranch() { calls.updateBranch += 1; return { status: 'up-to-date' }; },
    async listChecks(head) {
      calls.checks.push(head);
      return [{ name: 'test', appId: 1, headSha: head, status: 'completed', conclusion: 'success', detail: 'passed' }];
    },
    async mergePullRequest(input) {
      calls.merge.push(input.headSha);
      state.merged = true;
      return { status: 'merged', mergeCommitSha };
    },
  };
  const harness = await mergeActivityHarness(t, unsupportedProvider, approvalRecord(), serializedProvider);
  const result = await harness.activities.mergeNativeApprovedPr(run, 9);

  assert.equal(result.status, 'merged');
  assert.deepEqual(calls.merge, [headSha]);
  assert.deepEqual(calls.checks, [headSha]);
  assert.equal(await harness.mergeQueueStore.read(run), null);
  assert.equal((await harness.serializedMergeStore.read(run)).status, 'merged');
});

test('enqueuePullRequest pins the approved head and never calls a direct merge endpoint', async () => {
  const { githubMergeQueueProvider } = await import('../dist/github-merge-queue.js');
  const capture = { graphql: [], rest: [] };
  const provider = githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('native', capture) });
  const current = await provider.readPullRequest(target);
  assert.equal(current.pullRequest.nodeId, 'PR_42');
  const enqueued = await provider.enqueuePullRequest({
    pullRequestNodeId: current.pullRequest.nodeId,
    expectedHeadSha: headSha,
    clientMutationId: 'pc-erwin-DEMO-21-1',
  });
  assert.equal(enqueued.state, 'QUEUED');
  const mutation = capture.graphql.find((call) => String(call.query).includes('enqueuePullRequest'));
  assert.equal(mutation.variables.input.expectedHeadOid, headSha);
  assert.equal(mutation.variables.input.pullRequestId, 'PR_42');
  assert.equal(mutation.variables.input.clientMutationId, 'pc-erwin-DEMO-21-1');
  assert.ok(!capture.rest.some(({ path, method }) => method !== 'GET' || path.endsWith('/merge')));
});

test('enqueuePullRequest accepts an entry whose merge-group commits are not assigned yet', async () => {
  const { githubMergeQueueProvider } = await import('../dist/github-merge-queue.js');
  const fixture = githubFixture('native');
  const provider = githubMergeQueueProvider(githubConfig, {
    fetchFn: async (url, init) => {
      if (String(JSON.parse(init?.body ?? '{}').query ?? '').includes('enqueuePullRequest')) {
        return jsonResponse({ data: { enqueuePullRequest: { mergeQueueEntry: {
          id: 'MQUE_entry', state: 'QUEUED', position: 1, enqueuedAt: '2026-12-16T00:00:00.000Z',
          headCommit: null, baseCommit: null,
        } } } });
      }
      return fixture(url, init);
    },
  });
  const enqueued = await provider.enqueuePullRequest({
    pullRequestNodeId: 'PR_42',
    expectedHeadSha: headSha,
    clientMutationId: 'pc-erwin-DEMO-21-1',
  });
  assert.equal(enqueued.state, 'QUEUED');
  assert.equal(enqueued.headSha, null);
});

test('dequeuePullRequest targets the pull request node id', async () => {
  const { githubMergeQueueProvider } = await import('../dist/github-merge-queue.js');
  const capture = { graphql: [], rest: [] };
  const provider = githubMergeQueueProvider(githubConfig, { fetchFn: githubFixture('native', capture) });
  await provider.dequeuePullRequest({ pullRequestNodeId: 'PR_42', clientMutationId: 'pc-erwin-DEMO-21-1-cancel' });
  const mutation = capture.graphql.find((call) => String(call.query).includes('dequeuePullRequest'));
  assert.equal(mutation.variables.input.id, 'PR_42');
  assert.equal(mutation.variables.input.clientMutationId, 'pc-erwin-DEMO-21-1-cancel');
});

test('the merge queue store persists evidence and merge identity', async () => {
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const store = inMemoryMergeQueueStore();
  const input = {
    status: 'merged',
    currentRound: 1,
    target,
    approvedRevision: headSha,
    approvedBy: 'U123456',
    protection: nativeInspection().protection,
    attempts: [{
      round: 1,
      approvedRevision: headSha,
      entry: entry(),
      outcome: 'merged',
      detail: 'merged through the native queue',
      observedAt: '2026-12-16T00:06:00.000Z',
    }],
    mergedRevision: headSha,
    mergeCommitSha,
    detail: 'merged through the native queue',
  };
  const created = await store.save(run, input);
  const stored = await store.read(run);
  assert.equal(stored.status, 'merged');
  assert.equal(stored.approvedRevision, headSha);
  assert.equal(stored.mergeCommitSha, mergeCommitSha);
  assert.equal(stored.protection.requiredChecks[0].context, 'test');
  assert.equal(stored.attempts[0].entry.state, 'AWAITING_CHECKS');
  assert.equal(stored.createdAt, created.createdAt);
  assert.equal(await store.read({ jiraKey: run.jiraKey, run: 2 }), null);
});

function mergeQueueTestHarness({ snapshots, enqueueError = null } = {}) {
  const calls = { enqueue: 0, reads: 0 };
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      calls.reads += 1;
      return snapshots[Math.min(calls.reads - 1, snapshots.length - 1)]();
    },
    async enqueuePullRequest() {
      calls.enqueue += 1;
      if (enqueueError) throw enqueueError;
      return entry({ state: 'QUEUED' });
    },
  };
  return { calls, provider };
}

async function mergeActivityHarness(t, provider, approval = approvalRecord(), serializedOverride = null) {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const approvalStore = inMemoryPrApprovalStore();
  await approvalStore.save(run, approval);
  const mergeQueueStore = inMemoryMergeQueueStore();
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const serializedMergeStore = inMemorySerializedMergeStore();
  const defaultSerializedProvider = {
    async inspectTarget() { throw new Error('serialized inspection should be reused'); },
    async readPullRequest() { throw new Error('serialized provider was not configured for this test'); },
    async readTargetBranch() { throw new Error('serialized provider was not configured for this test'); },
    async readCommitParents() { return []; },
    async mergeTargetIntoPullRequestBranch() { throw new Error('serialized provider was not configured for this test'); },
    async listChecks() { return []; },
    async mergePullRequest() { throw new Error('serialized provider was not configured for this test'); },
  };
  const serializedProvider = serializedOverride ?? defaultSerializedProvider;
  const activities = createMergeQueueActivities(null, {
    github: githubConfig,
  }, {
    provider,
    serializedProvider,
    approvalStore,
    mergeQueueStore,
    serializedMergeStore,
    sleep: async () => {},
    maxPolls: 8,
  });
  t.after(() => activities.close?.());
  return { activities, mergeQueueStore, serializedMergeStore };
}

test('the merge activity verifies and records the retargeted PR base branch', async (t) => {
  const branches = [];
  const retargetedSnapshot = () => snapshot({
    pullRequest: { ...snapshot().pullRequest, baseBranch: 'release' },
  });
  const provider = {
    async inspectTarget(branch) {
      branches.push(branch);
      const inspection = nativeInspection();
      inspection.branch = branch ?? 'main';
      if (branch !== 'release') {
        inspection.path = null;
        inspection.issues = [{ code: 'merge-queue-not-configured', category: 'configuration', detail: 'the configured branch has no queue' }];
      }
      return inspection;
    },
    async readPullRequest() {
      return retargetedSnapshot();
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
  };
  let reads = 0;
  provider.readPullRequest = async () => {
    reads += 1;
    if (reads === 1) return retargetedSnapshot();
    if (reads === 2) return snapshot({
      pullRequest: { ...retargetedSnapshot().pullRequest, isInMergeQueue: true },
      entry: entry({ state: 'QUEUED' }),
    });
    return snapshot({
      pullRequest: {
        ...retargetedSnapshot().pullRequest,
        state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:05:00.000Z', mergeCommitSha,
      },
    });
  };
  const harness = await mergeActivityHarness(t, provider);
  const result = await harness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(result.status, 'merged');
  assert.equal(branches[0], 'release');
  assert.equal((await harness.mergeQueueStore.read(run)).target.baseBranch, 'release');
});

test('the merge activity enqueues the approved head and confirms the resulting merge', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  assert.equal(typeof createMergeQueueActivities, 'function');
  const fixture = mergeQueueTestHarness({
    snapshots: [
      () => snapshot(),
      () => snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'QUEUED' }) }),
      () => snapshot({
        pullRequest: {
          ...snapshot().pullRequest,
          state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:05:00.000Z', mergeCommitSha,
        },
      }),
    ],
  });
  const { activities, mergeQueueStore } = await mergeActivityHarness(t, fixture.provider);
  const result = await activities.mergeNativeApprovedPr(run, 9);
  assert.equal(result.status, 'merged');
  assert.equal(fixture.calls.enqueue, 1);
  const record = await mergeQueueStore.read(run);
  assert.equal(record.status, 'merged');
  assert.equal(record.approvedRevision, headSha);
  assert.equal(record.mergeCommitSha, mergeCommitSha);
  assert.equal(record.protection.requiredChecks[0].context, 'test');
  assert.match(record.detail, /native queue/i);

  fixture.provider.inspectTarget = async () => { throw new Error('GitHub unavailable after the merge'); };
  const repeated = await activities.mergeNativeApprovedPr(run, 9);
  assert.equal(repeated.status, 'merged');
  assert.equal(fixture.calls.enqueue, 1);
});

test('retargeting after inspection requires reconciliation before queueing continues', async (t) => {
  let reads = 0;
  const provider = {
    async inspectTarget() { return { ...nativeInspection(), branch: 'release' }; },
    async readPullRequest() {
      reads += 1;
      const baseBranch = reads === 1 ? 'release' : 'main';
      if (reads < 3) {
        return snapshot({
          pullRequest: { ...snapshot().pullRequest, baseBranch, isInMergeQueue: reads > 1 },
          entry: reads > 1 ? entry({ state: 'QUEUED' }) : null,
        });
      }
      return snapshot({
        pullRequest: {
          ...snapshot().pullRequest,
          baseBranch,
          state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:05:00.000Z', mergeCommitSha,
        },
      });
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() {},
  };
  const harness = await mergeActivityHarness(t, provider);
  await assert.rejects(
    harness.activities.mergeNativeApprovedPr(run, 9),
    /base branch changed|requires revalidation/i,
  );
  assert.equal((await harness.mergeQueueStore.read(run)).status, 'failed');
});

test('a PR removed after failed queue checks becomes a conflict instead of requeueing unchanged code', async (t) => {
  const fixture = mergeQueueTestHarness({
    snapshots: [
      () => snapshot(),
      () => snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'AWAITING_CHECKS' }) }),
      () => snapshot(),
    ],
  });
  const harness = await mergeActivityHarness(t, fixture.provider);
  const result = await harness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(result.status, 'conflict');
  assert.match(result.detail, /removed|failed queue checks|no longer meets merge requirements/i);
  assert.equal(fixture.calls.enqueue, 1);
  const record = await harness.mergeQueueStore.read(run);
  assert.equal(record.status, 'conflict');
  assert.equal(record.attempts.at(-1).outcome, 'conflict');
  const readsBeforeRetry = fixture.calls.reads;
  const retry = await harness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(retry.status, 'conflict');
  assert.equal(fixture.calls.enqueue, 1);
  assert.equal(fixture.calls.reads, readsBeforeRetry);
});

test('an uncertain enqueue response is reconciled before retrying and does not queue twice', async (t) => {
  let merged = false;
  const fixture = mergeQueueTestHarness({
    enqueueError: Object.assign(new Error('socket closed after enqueue'), { code: 'ECONNRESET' }),
    snapshots: [
      () => snapshot(),
      () => snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'AWAITING_CHECKS' }) }),
      () => {
        merged = true;
        return snapshot({
          pullRequest: {
            ...snapshot().pullRequest,
            state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:05:00.000Z', mergeCommitSha,
          },
        });
      },
    ],
  });
  const { activities, mergeQueueStore } = await mergeActivityHarness(t, fixture.provider);
  const result = await activities.mergeNativeApprovedPr(run, 9);
  assert.equal(result.status, 'merged');
  assert.equal(fixture.calls.enqueue, 1);
  assert.equal(merged, true);
  const record = await mergeQueueStore.read(run);
  assert.equal(record.attempts.length, 1);
  assert.match(record.detail, /reconcil|native queue/i);
});

test('conflict correction merges the retargeted PR base branch', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const { inMemoryImplementationStore } = await import('../dist/implementation-store.js');
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const approvalStore = inMemoryPrApprovalStore();
  const mergeQueueStore = inMemoryMergeQueueStore();
  const serializedMergeStore = inMemorySerializedMergeStore();
  const implementationStore = inMemoryImplementationStore();
  await implementationStore.save(run, {
    status: 'succeeded',
    planSha256: 'plan-sha',
    baseRef: baseSha,
    branch: target.branch,
    detail: 'implemented',
    checkpoints: {},
    dependency: {},
    modelUsage: {},
    pullRequest: { number: target.number, url: target.url, title: target.title },
  });
  await mergeQueueStore.save(run, {
    status: 'conflict',
    currentRound: 1,
    target: { ...target, baseBranch: 'release' },
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'conflict',
  });
  const inputs = [];
  const activities = createMergeQueueActivities(null, {
    command: 'implementer',
    repositoryPath: '/tmp/repository',
    workspaceRoot: '/tmp/workspaces',
    github: githubConfig,
  }, {
    provider: mergeQueueTestHarness({ snapshots: [() => snapshot()] }).provider,
    approvalStore,
    mergeQueueStore,
    serializedMergeStore,
    implementationStore,
    resolveImplementer: async () => ({
      role: 'implementer',
      agent: 'claude-code',
      model: 'claude-sonnet-test',
      accountAlias: 'pinned-account',
      modelProvider: 'anthropic',
      tier: 'mid',
      modelConfigId: 'model-config-1',
      command: 'pinned-implementer',
      args: ['--pinned'],
      env: { PINNED_ACCOUNT_TOKEN: 'fixture-secret' },
    }),
    implementationRunner: async (input) => {
      inputs.push(input);
      return {
        status: 'succeeded',
        detail: 'corrected',
        commitSha: correctedHeadSha,
        baseRef: baseSha,
        branch: target.branch,
        checkpoints: {},
        dependency: {},
        modelUsage: {},
        pullRequest: { number: target.number, url: target.url, title: target.title },
      };
    },
    sleep: async () => {},
  });
  t.after(() => activities.close?.());
  const result = await activities.correctMergeQueueConflict(
    run,
    undefined,
    { record: { planSha256: 'plan-sha', plan: { subtasks: [{ id: 'DEMO-21-1' }] } } },
    { round: 1, revision: headSha, detail: 'conflict', handoff: 'correct the conflict' },
    'medium',
  );
  assert.equal(result.status, 'corrected');
  assert.equal(inputs[0].mergeTargetBranch.branch, 'release');
  assert.equal(inputs[0].acp.command, 'pinned-implementer');
  assert.deepEqual(inputs[0].acp.args, ['--pinned']);
  assert.equal(inputs[0].acp.env.PINNED_ACCOUNT_TOKEN, 'fixture-secret');
  assert.equal(inputs[0].acp.model, 'claude-sonnet-test');
  assert.equal(inputs[0].acp.modelConfigId, 'model-config-1');
  assert.equal(inputs[0].acp.modelProvider, 'anthropic');

  await serializedMergeStore.enqueue(run, {
    laneKey: 'example/project#release',
    repository: 'example/project',
    targetBranch: 'release',
    laneStatus: 'released',
    queuePosition: 1,
    status: 'conflict',
    currentRound: 1,
    target: { ...target, baseBranch: 'release' },
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    targetSha: null,
    mergeHeadSha: combinedSerializedHeadSha,
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'combined CI failed',
  });
  const serializedCorrection = await activities.correctMergeQueueConflict(
    run,
    undefined,
    { record: { planSha256: 'plan-sha', plan: { subtasks: [{ id: 'DEMO-21-1' }] } } },
    { round: 1, revision: headSha, detail: 'combined CI failed', handoff: 'correct the combined result' },
    'medium',
  );
  assert.equal(serializedCorrection.status, 'corrected');
  assert.equal(inputs[1].correctionHeadSha, combinedSerializedHeadSha);
});

test('Run cancellation dequeues the approved PR and reconciles uncertain dequeue responses', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const approvalStore = inMemoryPrApprovalStore();
  const mergeQueueStore = inMemoryMergeQueueStore();
  await mergeQueueStore.save(run, {
    status: 'queued',
    currentRound: 1,
    target,
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'queued',
  });
  const calls = { dequeue: 0, reads: 0 };
  let queued = true;
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      calls.reads += 1;
      return queued
        ? snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'AWAITING_CHECKS' }) })
        : snapshot();
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() {
      calls.dequeue += 1;
      if (calls.dequeue === 1) {
        queued = false;
        throw Object.assign(new Error('socket closed after dequeue'), { code: 'ECONNRESET' });
      }
      queued = false;
    },
  };
  const activities = createMergeQueueActivities(null, { github: githubConfig }, {
    provider,
    approvalStore,
    mergeQueueStore,
    sleep: async () => {},
  });
  t.after(() => activities.close?.());
  const result = await activities.cancelNativeMergeQueue(run);
  assert.equal(result.status, 'dequeued');
  assert.equal(calls.dequeue, 1);
  const record = await mergeQueueStore.read(run);
  assert.equal(record.status, 'blocked');
  assert.match(record.detail, /cancel|dequeue/i);
});

test('Run cancellation dequeues a queued entry even when the PR head moved', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const mergeQueueStore = inMemoryMergeQueueStore();
  await mergeQueueStore.save(run, {
    status: 'queued',
    currentRound: 1,
    target,
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'queued',
  });
  let queued = true;
  let dequeues = 0;
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      return queued
        ? snapshot({
          pullRequest: { ...snapshot().pullRequest, headSha: correctedHeadSha, isInMergeQueue: true },
          entry: entry({ headSha: correctedHeadSha }),
        })
        : snapshot({ pullRequest: { ...snapshot().pullRequest, headSha: correctedHeadSha } });
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() { dequeues += 1; queued = false; },
  };
  const activities = createMergeQueueActivities(null, { github: githubConfig }, {
    provider,
    approvalStore: inMemoryPrApprovalStore(),
    mergeQueueStore,
    sleep: async () => {},
  });
  t.after(() => activities.close?.());
  const result = await activities.cancelNativeMergeQueue(run);
  assert.equal(result.status, 'dequeued');
  assert.equal(dequeues, 1);
});

test('Run cancellation reconciles failed queue records instead of skipping live entries', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const mergeQueueStore = inMemoryMergeQueueStore();
  await mergeQueueStore.save(run, {
    status: 'failed',
    currentRound: 1,
    target,
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'poll timeout while the GitHub entry remained active',
  });
  let queued = true;
  let dequeues = 0;
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      return queued
        ? snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'QUEUED' }) })
        : snapshot();
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() { dequeues += 1; queued = false; },
  };
  const activities = createMergeQueueActivities(null, { github: githubConfig }, {
    provider,
    approvalStore: inMemoryPrApprovalStore(),
    mergeQueueStore,
    sleep: async () => {},
  });
  t.after(() => activities.close?.());
  const result = await activities.cancelNativeMergeQueue(run);
  assert.equal(result.status, 'dequeued');
  assert.equal(dequeues, 1);
});

test('Run cancellation does not accept missing entry details while GitHub reports membership', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  for (const phase of ['before-dequeue', 'after-dequeue']) {
    const mergeQueueStore = inMemoryMergeQueueStore();
    await mergeQueueStore.save(run, {
      status: 'queued',
      currentRound: 1,
      target,
      protection: nativeInspection().protection,
      attempts: [],
      approvedRevision: headSha,
      approvedBy: 'U123456',
      mergedRevision: null,
      mergeCommitSha: null,
      detail: 'queued',
    });
    let reads = 0;
    const provider = {
      async inspectTarget() { return nativeInspection(); },
      async readPullRequest() {
        reads += 1;
        if (phase === 'before-dequeue' || reads > 1) {
          return snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: null });
        }
        return snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'QUEUED' }) });
      },
      async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
      async dequeuePullRequest() {},
    };
    const activities = createMergeQueueActivities(null, { github: githubConfig }, {
      provider,
      approvalStore: inMemoryPrApprovalStore(),
      mergeQueueStore,
      sleep: async () => {},
    });
    t.after(() => activities.close?.());
    await assert.rejects(
      activities.cancelNativeMergeQueue(run),
      new RegExp(`membership|uncertain|reconcile`, 'i'),
      `${phase} must not be treated as dequeued`,
    );
    assert.notEqual((await mergeQueueStore.read(run)).status, 'blocked', `${phase} must not record successful cleanup`);
  }
});

test('Run cancellation retries preserve the dequeued revision evidence', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const mergeQueueStore = inMemoryMergeQueueStore();
  const dequeuedDetail = `Run cancellation removed revision ${correctedHeadSha} from the native GitHub merge queue; any retry requires fresh approval`;
  await mergeQueueStore.save(run, {
    status: 'blocked',
    currentRound: 1,
    target,
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    mergedRevision: null,
    mergeCommitSha: null,
    detail: dequeuedDetail,
  });
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      return snapshot({ pullRequest: { ...snapshot().pullRequest, headSha: correctedHeadSha } });
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() { throw new Error('dequeue must not repeat after confirmation'); },
  };
  const activities = createMergeQueueActivities(null, { github: githubConfig }, {
    provider,
    approvalStore: inMemoryPrApprovalStore(),
    mergeQueueStore,
    sleep: async () => {},
  });
  t.after(() => activities.close?.());
  const result = await activities.cancelNativeMergeQueue(run);
  assert.equal(result.status, 'dequeued');
  assert.equal(result.detail, dequeuedDetail);
  assert.equal((await mergeQueueStore.read(run)).detail, dequeuedDetail);
});

test('Run cancellation does not dequeue after GitHub already merged the PR', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const mergeQueueStore = inMemoryMergeQueueStore();
  await mergeQueueStore.save(run, {
    status: 'merging',
    currentRound: 1,
    target,
    protection: nativeInspection().protection,
    attempts: [],
    approvedRevision: headSha,
    approvedBy: 'U123456',
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'merging',
  });
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      return snapshot({
        pullRequest: {
          ...snapshot().pullRequest,
          state: 'MERGED', merged: true, mergedAt: '2026-12-16T00:05:00.000Z', mergeCommitSha,
        },
      });
    },
    async enqueuePullRequest() { return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() { throw new Error('dequeue must not be called'); },
  };
  const activities = createMergeQueueActivities(null, { github: githubConfig }, {
    provider,
    approvalStore: inMemoryPrApprovalStore(),
    mergeQueueStore,
    sleep: async () => {},
  });
  t.after(() => activities.close?.());
  const result = await activities.cancelNativeMergeQueue(run);
  assert.equal(result.status, 'already-merged');
  assert.equal((await mergeQueueStore.read(run)).status, 'merged');
});

test('the merge activity reports conflicts and never enqueues a stale approved head', async (t) => {
  const conflictFixture = mergeQueueTestHarness({
    snapshots: [
      () => snapshot(),
      () => snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'UNMERGEABLE' }) }),
    ],
  });
  const conflictHarness = await mergeActivityHarness(t, conflictFixture.provider);
  const conflict = await conflictHarness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(conflict.status, 'conflict');
  assert.match(conflict.detail, /UNMERGEABLE|combined/i);
  assert.equal((await conflictHarness.mergeQueueStore.read(run)).status, 'conflict');
  const readsBeforeRetry = conflictFixture.calls.reads;
  conflictFixture.provider.inspectTarget = async () => { throw new Error('GitHub unavailable while the conflict is recorded'); };
  const retry = await conflictHarness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(retry.status, 'conflict');
  assert.equal(conflictFixture.calls.enqueue, 1);
  assert.equal(conflictFixture.calls.reads, readsBeforeRetry);

  const finished = await conflictHarness.activities.finishNativeMergeQueue(run, 9, 'failed', 'correction approval rejected the conflicted revision');
  assert.deepEqual(finished, { status: 'recorded' });
  const terminal = await conflictHarness.mergeQueueStore.read(run);
  assert.equal(terminal.status, 'failed');
  assert.match(terminal.detail, /rejected the conflicted revision/);

  const staleFixture = mergeQueueTestHarness({
    snapshots: [() => snapshot({ pullRequest: { ...snapshot().pullRequest, headSha: correctedHeadSha } })],
  });
  const staleHarness = await mergeActivityHarness(t, staleFixture.provider);
  const stale = await staleHarness.activities.mergeNativeApprovedPr(run, 9);
  assert.equal(stale.status, 'stale');
  assert.equal(staleFixture.calls.enqueue, 0);
  assert.match(stale.detail, /changed|stale/i);
});

test('a Task description edit while the PR is queued removes it from the merge queue', async (t) => {
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { inMemoryMergeQueueStore } = await import('../dist/merge-queue-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const approvalStore = inMemoryPrApprovalStore();
  approvalStore.read = async () => ({ status: 'approved', approvedRevision: headSha, approvedBy: 'U123456', target });
  let queued = false;
  let enqueues = 0;
  let edited = false;
  const provider = {
    async inspectTarget() { return nativeInspection(); },
    async readPullRequest() {
      return queued
        ? snapshot({ pullRequest: { ...snapshot().pullRequest, isInMergeQueue: true }, entry: entry({ state: 'QUEUED' }) })
        : snapshot();
    },
    async enqueuePullRequest() { enqueues += 1; queued = true; return entry({ state: 'QUEUED' }); },
    async dequeuePullRequest() { queued = false; },
  };
  const activities = createMergeQueueActivities(null, {
    github: githubConfig,
    descriptionChanged: async (_run, description) => edited && description === 'Add check',
  }, { provider, approvalStore, mergeQueueStore: inMemoryMergeQueueStore(), sleep: async () => { edited = true; } });
  t.after(() => activities.close?.());

  const merge = () => activities.mergeNativeApprovedPr(run, 10, headSha, 0, 'Add check');
  const result = await merge();
  assert.equal(result.status, 'stale');
  assert.match(result.detail, /description changed/);
  assert.equal(queued, false);
  assert.equal((await merge()).status, 'stale');
  assert.equal(enqueues, 1, 'a retry must not queue the outdated revision again');
});

test('a paused merge-time review restart propagates out before renewed approval or another merge', async () => {
  const { runNativeMergeQueueLoop } = await import('../dist/merge-queue.js');
  const { waitForReviewHoldResume, ReviewHoldRestart } = await import('../dist/review-consent.js');
  const order = [];
  let restart = false;
  const controller = {
    waitWithinStep: async () => { order.push('paused'); restart = true; },
    isRestartRequested: () => restart,
  };
  await assert.rejects(runNativeMergeQueueLoop({
    target,
    approvedRevision: headSha,
    mergeApprovedRevision: async () => { order.push('merge-conflict'); return { status: 'conflict', detail: 'conflict' }; },
    correctConflict: async () => { order.push('corrected'); return { status: 'corrected', headSha: correctedHeadSha, detail: 'corrected' }; },
    verifyAndReview: async () => {
      await waitForReviewHoldResume(controller, true);
      order.push('review');
      return { status: 'approved', detail: 'reviewed' };
    },
    renewApproval: async () => { order.push('approval'); return { status: 'approved', approvedRevision: correctedHeadSha, approvedBy: 'U123', detail: 'approved' }; },
  }), ReviewHoldRestart);
  assert.deepEqual(order, ['merge-conflict', 'corrected', 'paused']);
  restart = false;
  await waitForReviewHoldResume({ ...controller, waitWithinStep: async () => {} }, true);
});
