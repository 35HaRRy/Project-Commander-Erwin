import assert from 'node:assert/strict';
import { test } from 'node:test';

const sha = (letter) => letter.repeat(40);
const approvedSha = sha('1');
const updatedSha = sha('2');
const externalSha = sha('3');
const remergedSha = sha('4');
const targetSha = sha('a');
const movedTargetSha = sha('b');
const mergeCommitSha = sha('c');
const target = {
  number: 42,
  url: 'https://github.example.test/example/project/pull/42',
  title: 'Implement the serialized change',
  branch: 'pc-erwin/demo-22/run-1',
};
const run = { jiraKey: 'DEMO-22', run: 1, workflowId: 'lead/DEMO-22/1', executionId: '5f30e053-0127-4a4f-a7aa-b2ea7ce8f6e7' };
const competingRun = { jiraKey: 'DEMO-23', run: 1, workflowId: 'lead/DEMO-23/1', executionId: '6f30e053-0127-4a4f-a7aa-b2ea7ce8f6e7' };

function approvalRecord(revision = approvedSha) {
  return {
    status: 'approved',
    currentRound: 1,
    target,
    rounds: [],
    approvedRevision: revision,
    approvedBy: 'U123456',
    detail: 'approved',
  };
}

function fallbackInspection(overrides = {}) {
  return {
    eligibility: 'ineligible',
    path: null,
    branch: 'main',
    protection: {
      protected: true,
      mergeQueueConfigured: false,
      strictRequiredChecks: true,
      requiredChecks: [{ context: 'test', appId: 1 }],
      ...(overrides.protection ?? {}),
    },
    issues: [{ code: 'merge-queue-unsupported', category: 'unsupported', detail: 'merge queue is unavailable for this repository' }],
    ...overrides,
  };
}

function snapshotFor(state, number = target.number) {
  return {
    pullRequest: {
      number,
      state: state.merged.get(number) ? 'MERGED' : 'OPEN',
      merged: state.merged.get(number) === true,
      mergedAt: state.merged.get(number) ? '2026-12-16T00:05:00.000Z' : null,
      mergeCommitSha: state.merged.get(number) ? mergeCommitSha : null,
      headSha: state.heads.get(number) ?? approvedSha,
      baseSha: state.targetSha,
      baseBranch: state.baseBranch ?? 'main',
    },
  };
}

function passingChecks(headSha) {
  return [{
    name: 'test', headSha, appId: 1, status: 'completed', conclusion: 'success', state: null,
    detail: 'passed', url: null, observedAt: '2026-12-16T00:01:00.000Z',
  }];
}

function providerFixture(options = {}) {
  const state = {
    heads: new Map([[target.number, approvedSha], [43, approvedSha]]),
    merged: new Map([[target.number, false], [43, false]]),
    targetSha: options.movedTarget ? movedTargetSha : targetSha,
    parents: new Map([[approvedSha, [targetSha]]]),
    baseBranch: 'main',
  };
  const calls = { updateBranch: 0, merge: 0, checks: [], reads: 0, mergeShas: [] };
  let updateFailures = options.updateFailures ?? 0;
  let targetReadFailures = options.targetReadFailures ?? 0;
  let mergeFailures = options.uncertainMergeFailures ?? 0;
  let lostUpdateAfterMutation = options.lostUpdateAfterMutation ? 1 : 0;
  let reconciliationReadFailures = options.reconciliationReadFailures ?? 0;
  const provider = {
    state,
    calls,
    async inspectTarget() { return options.inspectTarget ? options.inspectTarget() : (options.inspection ?? fallbackInspection()); },
    async readPullRequest(prTarget = target) {
      calls.reads += 1;
      if (reconciliationReadFailures > 0 && (state.heads.get(prTarget.number) ?? approvedSha) !== approvedSha) {
        reconciliationReadFailures -= 1;
        throw new Error('temporary PR reconciliation outage');
      }
      return snapshotFor(state, prTarget.number);
    },
    async readTargetBranch() {
      if (targetReadFailures > 0) {
        targetReadFailures -= 1;
        throw new Error('temporary branch read outage');
      }
      return { name: 'main', sha: state.targetSha, protected: true };
    },
    async readCommitParents(commitSha) {
      return state.parents.get(commitSha) ?? [approvedSha];
    },
    async mergeTargetIntoPullRequestBranch(input) {
      calls.updateBranch += 1;
      const pullRequestNumber = input.pullRequestBranch.includes('demo-23') ? 43 : target.number;
      if (updateFailures > 0) {
        updateFailures -= 1;
        throw new Error('temporary merge-branch outage');
      }
      if (options.updateConflict) {
        return { status: 'conflict', detail: 'Automatic merge failed; fix conflicts and commit the result.' };
      }
      const head = state.heads.get(pullRequestNumber) ?? approvedSha;
      const headParents = state.parents.get(head) ?? [];
      const mergeTargetSha = input.targetSha ?? state.targetSha;
      if (headParents.includes(mergeTargetSha)) return { status: 'up-to-date' };
      const nextHead = head === approvedSha ? updatedSha : remergedSha;
      state.parents.set(nextHead, [head, mergeTargetSha]);
      state.heads.set(pullRequestNumber, nextHead);
      if (lostUpdateAfterMutation > 0) {
        lostUpdateAfterMutation -= 1;
        throw new Error('socket closed after GitHub accepted the branch update');
      }
      return { status: 'merged', sha: nextHead };
    },
    async listChecks(headSha) {
      calls.checks.push(headSha);
      if (options.pendingChecks) return [];
      if (options.failingChecks) {
        return [{
          name: 'test', headSha, appId: 1, status: 'completed', conclusion: 'failure', state: null,
          detail: 'combined CI failed', url: null, observedAt: '2026-12-16T00:01:00.000Z',
        }];
      }
      return passingChecks(headSha);
    },
    async mergePullRequest(input) {
      calls.merge += 1;
      calls.mergeShas.push(input.headSha);
      if (options.mergeConflict) return { status: 'conflict', detail: 'Pull request cannot be merged cleanly' };
      if (options.mergeProtectionBlocked) return { status: 'protection-blocked', detail: 'Required status check is expected but has not completed' };
      if (mergeFailures > 0) {
        mergeFailures -= 1;
        state.merged.set(input.number, true);
        state.targetSha = mergeCommitSha;
        const error = new Error('socket closed after GitHub accepted the merge');
        error.name = 'UncertainSerializedMergeError';
        throw error;
      }
      state.merged.set(input.number, true);
      state.targetSha = mergeCommitSha;
      return { status: 'merged', mergeCommitSha };
    },
  };
  return provider;
}

async function coordinatorHarness(t, provider, approvals = [[run, approvalRecord()]], existingStore = null, coordinatorOptions = {}) {
  const { createSerializedMergeCoordinator } = await import('../dist/serialized-merge-activities.js');
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const { inMemoryPrApprovalStore } = await import('../dist/pr-approval-store.js');
  const approvalStore = inMemoryPrApprovalStore();
  for (const [identity, approval] of approvals) await approvalStore.save(identity, approval);
  const store = existingStore ?? inMemorySerializedMergeStore();
  const coordinator = createSerializedMergeCoordinator({
    provider,
    approvalStore,
    store,
    repository: 'example/project',
    sleep: async (ms) => { await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 1))); },
    maxCiPolls: 4,
    maxTargetRefreshes: 4,
    validateMechanicalMerge: async () => true,
    ...coordinatorOptions,
  });
  return { coordinator, store, approvalStore };
}

async function mergeInput(overrides = {}) {
  return {
    target,
    approvedRevision: approvedSha,
    approvedBy: 'U123456',
    inspection: fallbackInspection(),
    firstSnapshot: snapshotFor(providerFixture().state),
    conflictRound: 0,
    ...overrides,
  };
}

test('serialized fallback protection requires protected branches, strict current-branch enforcement and required checks', async () => {
  const { serializedMergeProtectionProblem } = await import('../dist/serialized-merge.js');

  assert.equal(serializedMergeProtectionProblem(fallbackInspection()), null);
  assert.match(serializedMergeProtectionProblem(fallbackInspection({
    protection: { protected: false, mergeQueueConfigured: false, strictRequiredChecks: true, requiredChecks: [{ context: 'test', appId: 1 }] },
  })), /not protected/);
  assert.match(serializedMergeProtectionProblem(fallbackInspection({
    protection: { protected: true, mergeQueueConfigured: false, strictRequiredChecks: false, requiredChecks: [{ context: 'test', appId: 1 }] },
  })), /up-to-date branches/);
  assert.match(serializedMergeProtectionProblem(fallbackInspection({
    protection: { protected: true, mergeQueueConfigured: false, strictRequiredChecks: true, requiredChecks: [] },
  })), /no required checks/);
});

test('the serialized merge store admits one competitor per repository and target branch at a time', async () => {
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const store = inMemorySerializedMergeStore();
  const baseInput = {
    laneKey: 'example/project#main',
    repository: 'example/project',
    targetBranch: 'main',
    laneStatus: 'waiting',
    queuePosition: 0,
    status: 'queued',
    currentRound: 1,
    target,
    protection: fallbackInspection().protection,
    attempts: [],
    approvedRevision: approvedSha,
    approvedBy: 'U123456',
    targetSha: null,
    mergeHeadSha: null,
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'waiting',
  };
  const first = await store.enqueue(run, baseInput);
  const secondInput = { ...baseInput, target: { ...target, number: 43, branch: 'pc-erwin/demo-23/run-1' } };
  const second = await store.enqueue(competingRun, secondInput);
  assert.equal(first.laneStatus, 'active');
  assert.equal(second.laneStatus, 'waiting');

  await store.finish(run, { ...first, status: 'merged', laneStatus: 'completed' });
  const admitted = await store.refreshAdmission(competingRun);
  assert.equal(admitted.laneStatus, 'active');
  assert.equal((await store.read(run)).status, 'merged');
});

test('a terminal retargeted merge requeues in the lane for its new target branch', async () => {
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const store = inMemorySerializedMergeStore();
  const input = {
    laneKey: 'example/project#main',
    repository: 'example/project',
    targetBranch: 'main',
    laneStatus: 'waiting',
    queuePosition: 0,
    status: 'queued',
    currentRound: 1,
    target,
    protection: fallbackInspection().protection,
    attempts: [],
    approvedRevision: approvedSha,
    approvedBy: 'U123456',
    targetSha: null,
    mergeHeadSha: null,
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'waiting',
  };
  const initial = await store.enqueue(run, input);
  await store.finish(run, { ...initial, status: 'failed', laneStatus: 'released', detail: 'retargeted before merge' });
  const retargetedInput = {
    ...input,
    laneKey: 'example/project#release',
    targetBranch: 'release',
    target: { ...target, baseBranch: 'release' },
  };
  const retargeted = await store.enqueue(run, retargetedInput);
  assert.equal(retargeted.laneKey, 'example/project#release');
  assert.equal(retargeted.targetBranch, 'release');
  assert.equal(retargeted.laneStatus, 'active');
});

test('an active retargeted merge waits for the old lane to release before moving lanes', async () => {
  const { inMemorySerializedMergeStore } = await import('../dist/serialized-merge-store.js');
  const store = inMemorySerializedMergeStore();
  const input = {
    laneKey: 'example/project#main',
    repository: 'example/project',
    targetBranch: 'main',
    laneStatus: 'waiting',
    queuePosition: 0,
    status: 'queued',
    currentRound: 1,
    target,
    protection: fallbackInspection().protection,
    attempts: [],
    approvedRevision: approvedSha,
    approvedBy: 'U123456',
    targetSha: null,
    mergeHeadSha: null,
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'waiting',
  };
  const initial = await store.enqueue(run, input);
  assert.equal(initial.laneStatus, 'active');
  await assert.rejects(store.enqueue(run, {
    ...input,
    laneKey: 'example/project#release',
    targetBranch: 'release',
    target: { ...target, baseBranch: 'release' },
  }), /waiting for the old lane to release/);
  assert.equal((await store.read(run)).laneKey, 'example/project#main');
});

test('a retargeted retry does not carry the old target head or mechanical merge head forward', async (t) => {
  const provider = providerFixture();
  const originalReadPullRequest = provider.readPullRequest;
  provider.readPullRequest = async (prTarget = target) => {
    const snapshot = await originalReadPullRequest(prTarget);
    snapshot.pullRequest.baseBranch = 'release';
    return snapshot;
  };
  provider.readTargetBranch = async (branch) => ({ name: branch, sha: provider.state.targetSha, protected: true });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const { initialSerializedMergeRecord } = await import('../dist/serialized-merge.js');
  const seeded = await store.enqueue(run, {
    ...initialSerializedMergeRecord({
      laneKey: 'example/project#main',
      repository: 'example/project',
      targetBranch: 'main',
      target: { ...target, baseBranch: 'main' },
      approvedRevision: approvedSha,
      approvedBy: 'U123456',
      protection: fallbackInspection().protection,
      conflictRound: 0,
    }),
    targetSha: sha('d'),
    mergeHeadSha: updatedSha,
  });
  await store.finish(run, {
    ...seeded,
    status: 'failed',
    laneStatus: 'released',
    targetSha: sha('d'),
    mergeHeadSha: updatedSha,
    detail: 'retargeted before merge',
  });
  const retargetedTarget = { ...target, baseBranch: 'release' };
  const result = await coordinator.merge(run, 9, await mergeInput({
    target: retargetedTarget,
    firstSnapshot: { pullRequest: { ...snapshotFor(provider.state).pullRequest, baseBranch: 'release' } },
  }));

  assert.equal(result.status, 'merged');
  const record = await store.read(run);
  assert.equal(record.targetBranch, 'release');
  assert.notEqual(record.targetSha, sha('d'));
  assert.notEqual(record.mergeHeadSha, updatedSha);
});

test('a clean approved head merges directly after required checks pass on the expected head', async (t) => {
  const provider = providerFixture();
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.deepEqual(provider.calls.mergeShas, [approvedSha]);
  assert.deepEqual(provider.calls.checks, [approvedSha]);
  const record = await store.read(run);
  assert.equal(record.status, 'merged');
  assert.equal(record.laneStatus, 'completed');
  assert.equal(record.mergeCommitSha, mergeCommitSha);
});

test('a target update outside PC Erwin is merged into the PR branch and CI is rechecked on the updated head', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.equal(provider.calls.updateBranch, 1);
  assert.deepEqual(provider.calls.checks, [updatedSha]);
  assert.deepEqual(provider.calls.mergeShas, [updatedSha]);
  const record = await store.read(run);
  assert.equal(record.approvedRevision, approvedSha);
  assert.equal(record.mergeHeadSha, updatedSha);
  assert.equal(record.mergedRevision, updatedSha);
});

test('a branch update whose content is not the exact mechanical target merge is never accepted', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  const { coordinator, store } = await coordinatorHarness(t, provider, [[run, approvalRecord()]], null, {
    validateMechanicalMerge: async () => false,
  });
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'stale');
  assert.match(result.detail, /mechanical target merge|approved implementation/i);
  assert.equal(provider.calls.updateBranch, 1);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('retargeting after CI but before the direct merge is never merged through the old lane', async (t) => {
  const provider = providerFixture();
  const originalListChecks = provider.listChecks;
  provider.listChecks = async (...args) => {
    const observations = await originalListChecks(...args);
    provider.state.baseBranch = 'release';
    return observations;
  };
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'stale');
  assert.match(result.detail, /base branch changed|retargeting/i);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('a target advance during a pinned branch update is refreshed without invalidating approval', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  const advancedTargetSha = sha('d');
  const originalUpdate = provider.mergeTargetIntoPullRequestBranch;
  provider.mergeTargetIntoPullRequestBranch = async (input) => {
    provider.state.targetSha = advancedTargetSha;
    return originalUpdate(input);
  };
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.equal(provider.calls.updateBranch, 2);
  assert.deepEqual(provider.calls.checks, [updatedSha, remergedSha]);
  assert.deepEqual(provider.calls.mergeShas, [remergedSha]);
  assert.equal((await store.read(run)).targetSha, advancedTargetSha);
});

test('a conflict from an obsolete pinned target is retried against the advanced target before correction', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  const advancedTargetSha = sha('d');
  const originalUpdate = provider.mergeTargetIntoPullRequestBranch;
  provider.mergeTargetIntoPullRequestBranch = async (input) => {
    if (input.targetSha === movedTargetSha) {
      provider.calls.updateBranch += 1;
      provider.state.targetSha = advancedTargetSha;
      return { status: 'conflict', detail: 'the obsolete target conflicts' };
    }
    return originalUpdate(input);
  };
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.equal(provider.calls.updateBranch, 2);
  assert.deepEqual(provider.calls.mergeShas, [updatedSha]);
  assert.equal((await store.read(run)).targetSha, advancedTargetSha);
});

test('a commit-parent read outage after the branch update is retryable and does not invalidate approval', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  const originalParents = provider.readCommitParents;
  let parentOutages = 2;
  provider.readCommitParents = async (commitSha) => {
    if (commitSha === updatedSha && parentOutages > 0) {
      parentOutages -= 1;
      throw new Error('temporary commit parent outage');
    }
    return originalParents(commitSha);
  };
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const input = await mergeInput({ firstSnapshot: snapshotFor(provider.state) });

  await assert.rejects(coordinator.merge(run, 9, input), /temporary commit parent outage/);
  assert.equal((await store.read(run)).laneStatus, 'active');
  await assert.rejects(coordinator.merge(run, 9, input), /temporary commit parent outage/);
  assert.equal((await store.read(run)).laneStatus, 'active');
  const retried = await coordinator.merge(run, 9, input);
  assert.equal(retried.status, 'merged');
  assert.equal((await store.read(run)).status, 'merged');
});

test('an active retargeted lane is reconciled and released instead of rejecting every retry', async (t) => {
  const provider = providerFixture();
  const originalRead = provider.readPullRequest;
  provider.readPullRequest = async (prTarget = target) => {
    const snapshot = await originalRead(prTarget);
    snapshot.pullRequest.baseBranch = 'release';
    return snapshot;
  };
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const { initialSerializedMergeRecord } = await import('../dist/serialized-merge.js');
  await store.enqueue(run, {
    ...initialSerializedMergeRecord({
      laneKey: 'example/project#main',
      repository: 'example/project',
      targetBranch: 'main',
      target,
      approvedRevision: approvedSha,
      approvedBy: 'U123456',
      protection: fallbackInspection().protection,
      conflictRound: 0,
    }),
    laneStatus: 'active',
    status: 'merging',
  });

  const result = await coordinator.merge(run, 9, await mergeInput({
    target: { ...target, baseBranch: 'release' },
    firstSnapshot: { pullRequest: { ...snapshotFor(provider.state).pullRequest, baseBranch: 'release' } },
  }));

  assert.equal(result.status, 'stale');
  assert.match(result.detail, /base branch changed|retargeting/i);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('competing approved PRs for the same target branch merge one at a time', async (t) => {
  const provider = providerFixture();
  let releaseFirst;
  let markFirstStarted;
  let firstStarted = false;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const firstStartedPromise = new Promise((resolve) => { markFirstStarted = resolve; });
  const originalMerge = provider.mergePullRequest;
  provider.mergePullRequest = async (input) => {
    if (input.number === target.number) {
      firstStarted = true;
      markFirstStarted();
      await firstGate;
    }
    return originalMerge(input);
  };
  const secondTarget = { ...target, number: 43, branch: 'pc-erwin/demo-23/run-1' };
  const secondApproval = { ...approvalRecord(), target: secondTarget };
  const { coordinator, store } = await coordinatorHarness(t, provider, [[run, approvalRecord()], [competingRun, secondApproval]]);
  const firstInput = await mergeInput({ firstSnapshot: snapshotFor(provider.state) });
  const secondInput = await mergeInput({ target: secondTarget, firstSnapshot: snapshotFor(provider.state, 43) });

  const firstPromise = coordinator.merge(run, 9, firstInput);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const secondPromise = coordinator.merge(competingRun, 9, secondInput);
  let secondLaneStatus = null;
  for (let elapsed = 0; elapsed < 200; elapsed += 1) {
    secondLaneStatus = (await store.read(competingRun))?.laneStatus ?? null;
    if (firstStarted && secondLaneStatus === 'waiting') break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await Promise.race([firstStartedPromise, Promise.resolve()]);
  assert.equal(secondLaneStatus, 'waiting');
  assert.equal(firstStarted, true);
  assert.equal(provider.calls.merge, 0);

  releaseFirst();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.status, 'merged');
  assert.equal(second.status, 'merged');
  assert.equal(provider.calls.merge, 2);
  assert.equal(provider.calls.updateBranch, 2);
  assert.deepEqual(provider.calls.mergeShas, [approvedSha, updatedSha]);
  assert.deepEqual(provider.calls.checks, [approvedSha, updatedSha]);
  assert.equal((await store.read(competingRun)).laneStatus, 'completed');
});

test('worker restart resumes the durable lane without duplicating branch updates or merge attempts', async (t) => {
  const provider = providerFixture({ movedTarget: true, targetReadFailures: 1 });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  await assert.rejects(coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) })), /temporary branch read outage/);
  assert.equal((await store.read(run)).laneStatus, 'active');

  const { coordinator: restarted } = await coordinatorHarness(t, provider, [[run, approvalRecord()]], store);
  const result = await restarted.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));
  assert.equal(result.status, 'merged');
  assert.equal(provider.calls.updateBranch, 1);
  assert.equal(provider.calls.merge, 1);
  assert.equal((await store.read(run)).status, 'merged');
});

test('worker restart reconciles an uncertain branch update and refreshes a moved target before merging', async (t) => {
  const provider = providerFixture({ lostUpdateAfterMutation: true, reconciliationReadFailures: 1 });
  provider.state.parents.delete(approvedSha);
  const { coordinator, store } = await coordinatorHarness(t, provider);
  await assert.rejects(
    coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) })),
    /temporary PR reconciliation outage/,
  );
  assert.equal((await store.read(run)).laneStatus, 'active');
  assert.equal(provider.calls.updateBranch, 1);

  provider.state.targetSha = movedTargetSha;
  const { coordinator: restarted } = await coordinatorHarness(t, provider, [[run, approvalRecord()]], store);
  const result = await restarted.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.equal(provider.calls.updateBranch, 2);
  assert.deepEqual(provider.calls.mergeShas, [remergedSha]);
  const record = await store.read(run);
  assert.equal(record.targetSha, movedTargetSha);
  assert.equal(record.mergeHeadSha, remergedSha);
});

test('an uncertain direct-merge response is reconciled with GitHub before the queue advances', async (t) => {
  const provider = providerFixture({ uncertainMergeFailures: 1 });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.equal(provider.calls.merge, 1);
  assert.match(result.detail, /reconcil/i);
  assert.equal((await store.read(run)).status, 'merged');
});

test('an unexpected PR head is never merged and branch mutation is not attempted', async (t) => {
  const provider = providerFixture();
  provider.state.heads.set(target.number, externalSha);
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'stale');
  assert.equal(provider.calls.updateBranch, 0);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('a merge-shaped but content-unverified external head is never accepted as mechanical', async (t) => {
  const provider = providerFixture();
  provider.state.heads.set(target.number, externalSha);
  provider.state.parents.set(externalSha, [approvedSha, targetSha]);
  const { coordinator, store } = await coordinatorHarness(t, provider, [[run, approvalRecord()]], null, {
    validateMechanicalMerge: async () => false,
  });
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'stale');
  assert.match(result.detail, /without a recorded mechanical target merge/);
  assert.equal(provider.calls.updateBranch, 0);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('protections are reverified immediately before the direct merge', async (t) => {
  const invalidAtMerge = fallbackInspection({
    protection: { protected: true, mergeQueueConfigured: false, strictRequiredChecks: false, requiredChecks: [{ context: 'test', appId: 1 }] },
  });
  let inspections = 0;
  const provider = providerFixture({
    inspectTarget: () => {
      inspections += 1;
      return inspections === 1 ? fallbackInspection() : invalidAtMerge;
    },
  });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'blocked');
  assert.match(result.detail, /up-to-date branches/);
  assert.ok(inspections >= 2);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).status, 'blocked');
});

test('a blocked serialized merge can resume after the supervisor restores protections', async (t) => {
  const invalidAtMerge = fallbackInspection({
    protection: { protected: true, mergeQueueConfigured: false, strictRequiredChecks: false, requiredChecks: [{ context: 'test', appId: 1 }] },
  });
  let protectionValid = false;
  const provider = providerFixture({
    inspectTarget: () => (protectionValid ? fallbackInspection() : invalidAtMerge),
  });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const input = await mergeInput({ firstSnapshot: snapshotFor(provider.state) });
  const blocked = await coordinator.merge(run, 9, input);
  assert.equal(blocked.status, 'blocked');
  assert.equal((await store.read(run)).status, 'blocked');

  protectionValid = true;
  const resumed = await coordinator.merge(run, 9, input);
  assert.equal(resumed.status, 'merged');
  assert.equal((await store.read(run)).status, 'merged');
});

test('missing GitHub-enforced protections block before any merge mutation', async (t) => {
  const inspection = fallbackInspection({
    protection: { protected: true, mergeQueueConfigured: false, strictRequiredChecks: false, requiredChecks: [] },
  });
  const provider = providerFixture({ inspection });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ inspection, firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'blocked');
  assert.match(result.detail, /up-to-date branches|no required checks/);
  assert.equal(provider.calls.updateBranch, 0);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).status, 'blocked');
});

test('update conflicts release the lane for implementation, verification, independent review and renewed approval', async (t) => {
  const provider = providerFixture({ updateConflict: true });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'conflict');
  assert.match(result.handoff ?? result.detail, /implementation/i);
  assert.match(result.handoff ?? result.detail, /independent review/i);
  assert.match(result.handoff ?? result.detail, /renewed human approval/i);
  const record = await store.read(run);
  assert.equal(record.status, 'conflict');
  assert.equal(record.laneStatus, 'released');
});

test('failed CI on the updated combined result is a correction case, not a direct merge', async (t) => {
  const provider = providerFixture({ movedTarget: true, failingChecks: true });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'conflict');
  assert.match(result.detail, /CI|combined/i);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('a timed-out required check on the current merge head is a correction case instead of wedging the lane', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  provider.listChecks = async (headSha) => [{
    name: 'test', headSha, appId: 1, status: 'completed', conclusion: 'timed_out', state: null,
    detail: 'check timed out', url: null, observedAt: '2026-12-16T00:01:00.000Z',
  }];
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'conflict');
  assert.match(result.detail, /timed out|timed_out/i);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('a same-name cancellation from another app does not supersede the required passing check', async (t) => {
  const provider = providerFixture({ movedTarget: true });
  provider.listChecks = async (headSha) => [
    {
      name: 'test', headSha, appId: 1, status: 'completed', conclusion: 'success', state: null,
      detail: 'required app passed', url: null, observedAt: '2026-12-16T00:01:00.000Z',
    },
    {
      name: 'test', headSha, appId: 2, status: 'completed', conclusion: 'cancelled', state: null,
      detail: 'unrelated app cancelled', url: null, observedAt: '2026-12-16T00:02:00.000Z',
    },
  ];
  const { coordinator } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'merged');
  assert.deepEqual(provider.calls.mergeShas, [updatedSha]);
});

test('a same-name cancellation from another app does not trigger correction while another required check is pending', async (t) => {
  const inspection = fallbackInspection({
    protection: {
      ...fallbackInspection().protection,
      requiredChecks: [{ context: 'test', appId: 1 }, { context: 'lint', appId: 3 }],
    },
  });
  const provider = providerFixture({ movedTarget: true, inspection });
  provider.listChecks = async (headSha) => [
    {
      name: 'test', headSha, appId: 1, status: 'completed', conclusion: 'success', state: null,
      detail: 'required app passed', url: null, observedAt: '2026-12-16T00:01:00.000Z',
    },
    {
      name: 'test', headSha, appId: 2, status: 'completed', conclusion: 'cancelled', state: null,
      detail: 'unrelated app cancelled', url: null, observedAt: '2026-12-16T00:02:00.000Z',
    },
  ];
  const { coordinator, store } = await coordinatorHarness(t, provider);

  await assert.rejects(
    coordinator.merge(run, 9, await mergeInput({ inspection, firstSnapshot: snapshotFor(provider.state) })),
    /did not pass|activity limit|retry continues/i,
  );
  assert.equal((await store.read(run)).laneStatus, 'active');
  assert.equal(provider.calls.merge, 0);
});

test('a permanent mechanical-validation failure releases the lane as a configuration error', async (t) => {
  const { MechanicalMergeValidationConfigurationError } = await import('../dist/serialized-merge.js');
  const provider = providerFixture({ movedTarget: true });
  const secondTarget = { ...target, number: 43, branch: 'pc-erwin/demo-23/run-1' };
  let validationFailures = 1;
  const { coordinator, store } = await coordinatorHarness(
    t,
    provider,
    [[run, approvalRecord()], [competingRun, approvalRecord()]],
    null,
    {
      validateMechanicalMerge: async () => {
        if (validationFailures > 0) {
          validationFailures -= 1;
          throw new MechanicalMergeValidationConfigurationError('git merge-tree does not support --write-tree');
        }
        return true;
      },
    },
  );

  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'configuration-error');
  assert.match(result.detail, /mechanical merge validation|merge-tree/i);
  const failedRecord = await store.read(run);
  assert.equal(failedRecord.laneStatus, 'released');
  assert.equal(failedRecord.targetSha, movedTargetSha);

  const second = await coordinator.merge(competingRun, 9, await mergeInput({
    target: secondTarget,
    firstSnapshot: snapshotFor(provider.state, 43),
  }));
  assert.equal(second.status, 'merged');
  assert.equal((await store.read(competingRun)).laneStatus, 'completed');
});

test('mechanical merge parent validation requires exactly the implementation and pinned target parents', async () => {
  const { mechanicalMergeHeadAccepted } = await import('../dist/serialized-merge.js');
  const input = {
    currentHeadSha: updatedSha,
    previousHeadSha: approvedSha,
    targetSha,
  };

  assert.equal(mechanicalMergeHeadAccepted({ ...input, parents: [approvedSha, targetSha] }), true);
  assert.equal(mechanicalMergeHeadAccepted({ ...input, parents: [approvedSha, targetSha, externalSha] }), false);
  assert.equal(mechanicalMergeHeadAccepted({ ...input, parents: [approvedSha] }), false);
});

test('the git mechanical-merge validator accepts exact clean merge trees and rejects evil merges', async () => {
  const { execFileSync, spawn } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { gitMechanicalMergeValidator } = await import('../dist/git-merge-validation.js');
  const repo = mkdtempSync(join(tmpdir(), 'serialized-merge-validation-'));
  const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const commit = (args) => git(['-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', ...args]);
  const write = (name, content) => writeFileSync(join(repo, name), content);

  git(['init', '-q']);
  write('shared.txt', 'base\n');
  git(['add', 'shared.txt']);
  commit(['commit', '-qm', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);
  write('implementation.txt', 'implementation\n');
  git(['add', 'implementation.txt']);
  commit(['commit', '-qm', 'implementation']);
  const previousHeadSha = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', '-b', 'target', baseSha]);
  write('target.txt', 'target\n');
  git(['add', 'target.txt']);
  commit(['commit', '-qm', 'target']);
  const targetBranchSha = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', '-b', 'clean-merge', previousHeadSha]);
  commit(['merge', '--no-ff', '--no-edit', targetBranchSha]);
  const cleanMergeSha = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', '-b', 'evil-merge', previousHeadSha]);
  commit(['merge', '--no-commit', '--no-ff', targetBranchSha]);
  write('evil.txt', 'unapproved\n');
  git(['add', 'evil.txt']);
  commit(['commit', '--no-edit', '-q']);
  const evilMergeSha = git(['rev-parse', 'HEAD']);

  const validate = gitMechanicalMergeValidator({ repositoryPath: repo });
  const input = {
    previousHeadSha,
    targetSha: targetBranchSha,
    targetBranch: 'target',
    pullRequestBranch: 'clean-merge',
  };
  assert.equal(await validate({ ...input, currentHeadSha: cleanMergeSha }), true);
  assert.equal(await validate({ ...input, currentHeadSha: evilMergeSha }), false);

  const unreachable = gitMechanicalMergeValidator({ repositoryPath: repo, remote: 'missing-remote' });
  await assert.rejects(
    unreachable({ ...input, currentHeadSha: sha('9') }),
    /unable to fetch refs for mechanical merge validation/i,
  );

  const runGit = (cwd, args) => new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['-c', `safe.directory=${cwd}`, '-C', cwd, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
  let failRevParseLaunch = true;
  const flakyRunner = async (cwd, args) => {
    if (failRevParseLaunch && args[0] === 'rev-parse') {
      failRevParseLaunch = false;
      const error = new Error('spawn git EAGAIN');
      error.code = 'EAGAIN';
      throw error;
    }
    return runGit(cwd, args);
  };
  const flaky = gitMechanicalMergeValidator({ repositoryPath: repo }, { gitRunner: flakyRunner });
  await assert.rejects(
    flaky({ ...input, currentHeadSha: cleanMergeSha }),
    (error) => error?.code === 'EAGAIN' && error?.name !== 'MechanicalMergeValidationConfigurationError',
  );
  assert.equal(await flaky({ ...input, currentHeadSha: cleanMergeSha }), true);
});

test('the GitHub serialized merge provider pins the expected head and maps mutation outcomes', async () => {
  const { githubSerializedMergeProvider } = await import('../dist/github-serialized-merge.js');
  const calls = [];
  const responses = [
    new Response(JSON.stringify({ sha: updatedSha }), { status: 201, headers: { 'content-type': 'application/json' } }),
    new Response(JSON.stringify({ merged: true, sha: mergeCommitSha }), { status: 200, headers: { 'content-type': 'application/json' } }),
  ];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    return responses.shift();
  };
  const provider = githubSerializedMergeProvider({
    repository: 'example/project', baseBranch: 'main', token: 'fixture-token', apiUrl: 'https://github.example.test',
  }, { fetchFn });

  const update = await provider.mergeTargetIntoPullRequestBranch({
    targetBranch: 'main', targetSha, pullRequestBranch: target.branch, commitMessage: 'Merge main',
  });
  assert.deepEqual(update, { status: 'merged', sha: updatedSha });
  assert.equal(calls[0].url, 'https://github.example.test/repos/example/project/merges');
  assert.equal(calls[0].body.base, target.branch);
  assert.equal(calls[0].body.head, targetSha);

  const merged = await provider.mergePullRequest({
    number: target.number, headSha: updatedSha, commitTitle: 'merge title', commitMessage: 'merge message',
  });
  assert.deepEqual(merged, { status: 'merged', mergeCommitSha });
  assert.equal(calls[1].url, 'https://github.example.test/repos/example/project/pulls/42/merge');
  assert.equal(calls[1].init.method, 'PUT');
  assert.equal(calls[1].body.sha, updatedSha);
  assert.equal(calls[1].body.merge_method, 'merge');
});

test('the GitHub serialized merge provider treats transient mutation responses as uncertain', async () => {
  const { githubSerializedMergeProvider } = await import('../dist/github-serialized-merge.js');
  const provider = githubSerializedMergeProvider({
    repository: 'example/project', baseBranch: 'main', token: 'fixture-token', apiUrl: 'https://github.example.test',
  }, { fetchFn: async () => new Response('service unavailable', { status: 503 }) });

  await assert.rejects(
    provider.mergePullRequest({ number: target.number, headSha: approvedSha, commitTitle: 'title', commitMessage: 'message' }),
    (error) => error?.name === 'UncertainSerializedMergeError' && /reconciled|reconcile/i.test(error.message),
  );
});

test('a base-branch race response from the direct merge mutation is retryable uncertainty', async () => {
  const { githubSerializedMergeProvider } = await import('../dist/github-serialized-merge.js');
  const provider = githubSerializedMergeProvider({
    repository: 'example/project', baseBranch: 'main', token: 'fixture-token', apiUrl: 'https://github.example.test',
  }, {
    fetchFn: async () => new Response(JSON.stringify({ message: 'Base branch was modified. Review and try the merge again.' }), {
      status: 422, headers: { 'content-type': 'application/json' },
    }),
  });

  await assert.rejects(
    provider.mergePullRequest({ number: target.number, headSha: approvedSha, commitTitle: 'title', commitMessage: 'message' }),
    (error) => error?.name === 'UncertainSerializedMergeError' && /reconcile|retrying/i.test(error.message),
  );
});

test('protections are reverified at the front of the durable lane before mutation', async (t) => {
  const invalidAtFront = fallbackInspection({
    protection: { protected: false, mergeQueueConfigured: false, strictRequiredChecks: true, requiredChecks: [{ context: 'test', appId: 1 }] },
  });
  const provider = providerFixture({ inspection: invalidAtFront });
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'blocked');
  assert.match(result.detail, /not protected/);
  assert.equal(provider.calls.updateBranch, 0);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('a temporary protection probe outage at the lane front is retryable and does not merge', async (t) => {
  const outage = fallbackInspection();
  outage.issues.push({ code: 'github-service', category: 'service', detail: 'GitHub branch rules are temporarily unavailable' });
  const provider = providerFixture({ inspection: outage });
  const { coordinator, store } = await coordinatorHarness(t, provider);

  await assert.rejects(
    coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) })),
    /Temporary GitHub protection probe outcome requires retry/,
  );
  assert.equal(provider.calls.updateBranch, 0);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'active');
});

test('the GitHub serialized merge provider normalizes REST pull request state', async () => {
  const { githubSerializedMergeProvider } = await import('../dist/github-serialized-merge.js');
  const provider = githubSerializedMergeProvider({
    repository: 'example/project', baseBranch: 'main', token: 'fixture-token', apiUrl: 'https://github.example.test',
  }, {
    fetchFn: async () => new Response(JSON.stringify({
      state: 'closed', merged: false, merged_at: null, merge_commit_sha: null,
      head: { sha: approvedSha }, base: { sha: targetSha, ref: 'main' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  const snapshot = await provider.readPullRequest(target);
  assert.equal(snapshot.pullRequest.state, 'CLOSED');
});

test('retargeting away from the serialized lane target is never merged', async (t) => {
  const provider = providerFixture();
  const originalRead = provider.readPullRequest;
  provider.readPullRequest = async (prTarget = target) => {
    const snapshot = await originalRead(prTarget);
    snapshot.pullRequest.baseBranch = 'release';
    return snapshot;
  };
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const result = await coordinator.merge(run, 9, await mergeInput({ firstSnapshot: snapshotFor(provider.state) }));

  assert.equal(result.status, 'stale');
  assert.match(result.detail, /base branch changed|retargeting/i);
  assert.equal(provider.calls.updateBranch, 0);
  assert.equal(provider.calls.merge, 0);
  assert.equal((await store.read(run)).laneStatus, 'released');
});

test('cancellation releases a waiting serialized lane only after confirming GitHub has not merged it', async (t) => {
  const provider = providerFixture();
  const { coordinator, store } = await coordinatorHarness(t, provider);
  const input = await mergeInput({ firstSnapshot: snapshotFor(provider.state) });
  const base = {
    laneKey: 'example/project#main', repository: 'example/project', targetBranch: 'main', laneStatus: 'waiting', queuePosition: 1,
    status: 'queued', currentRound: 1, target: input.target, protection: input.inspection.protection, attempts: [],
    approvedRevision: approvedSha, approvedBy: 'U123456', targetSha: null, mergeHeadSha: null, mergedRevision: null, mergeCommitSha: null, detail: 'waiting',
  };
  await store.enqueue(run, base);

  const result = await coordinator.cancel(run);
  assert.equal(result.status, 'dequeued');
  const record = await store.read(run);
  assert.equal(record.laneStatus, 'released');
  assert.equal(record.status, 'blocked');
  assert.equal(provider.calls.merge, 0);
});

test('a Task description edit during the required checks stops the serialized merge', async (t) => {
  const fixture = providerFixture();
  const { coordinator } = await coordinatorHarness(t, fixture);
  const result = await coordinator.merge(run, 10, await mergeInput({ descriptionChanged: async () => true }));
  assert.equal(result.status, 'stale');
  assert.equal(fixture.calls.merge, 0);
});
