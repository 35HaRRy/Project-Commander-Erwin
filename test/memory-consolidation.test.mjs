import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  classifyChangeKind,
  deriveTopicKey,
  mergeManagedEntrySection,
  planConsolidation,
  resolveEffectiveMemory,
  buildConsolidationApprovalArtifact,
  renderConsolidationPrBody,
} from '../dist/memory-consolidation.js';
import { inMemoryRetroMemoryStore } from '../dist/retro-memory-store.js';
import { inMemoryConsolidationStore } from '../dist/memory-consolidation-store.js';
import { createMemoryConsolidationActivities } from '../dist/memory-consolidation-activities.js';

function makeProposalEvent(overrides = {}) {
  return {
    eventId: randomUUID(),
    jiraKey: 'PROJ-10',
    run: 1,
    workflowId: 'pc-erwin-proj-10-run-1',
    executionId: randomUUID(),
    proposalFingerprint: 'a'.repeat(64),
    proposalKind: 'memory',
    memoryType: 'semantic',
    scope: 'project',
    projectKey: 'PROJ',
    targetPath: 'memory/ci-migration-order.md',
    category: 'observed-error',
    title: 'Run SQL migrations in numeric order',
    lesson: 'Apply numbered db/*.sql migrations in ascending numeric order before starting the API.',
    evidence: [
      { source: 'verification_runs', ref: 'PROJ-10#1:round-1', summary: 'FK failed when 029 ran before 001' },
    ],
    sourceKind: 'test-result',
    invalidatesEntryId: null,
    writtenBy: 'code',
    occurredAt: '2026-12-21T10:00:00.000Z',
    ...overrides,
  };
}

test('classifyChangeKind maps memory, rule, and skill paths deterministically', () => {
  assert.equal(classifyChangeKind('memory/ci-order.md', 'memory'), 'memory');
  assert.equal(classifyChangeKind('AGENTS.md', 'memory'), 'rule');
  assert.equal(classifyChangeKind('docs/standards/testing.md', 'memory'), 'rule');
  assert.equal(classifyChangeKind('rules/sql-style.md', 'memory'), 'rule');
  assert.equal(classifyChangeKind('skills/db-migrations/SKILL.md', 'skill'), 'skill');
  assert.equal(classifyChangeKind('.agents/skills/triage/SKILL.md', 'memory'), 'skill');
});

test('planConsolidation deduplicates equivalent proposals across Runs and merges evidence', () => {
  const first = makeProposalEvent({
    jiraKey: 'PROJ-10',
    run: 1,
    evidence: [{ source: 'verification_runs', ref: 'PROJ-10#1', summary: 'First failure' }],
  });
  const second = makeProposalEvent({
    jiraKey: 'PROJ-11',
    run: 1,
    lesson: '  Apply numbered db/*.sql migrations   in ascending numeric order before starting the API. ',
    evidence: [{ source: 'verification_runs', ref: 'PROJ-11#1', summary: 'Second failure' }],
    occurredAt: '2026-12-21T10:05:00.000Z',
  });

  const plan = planConsolidation([first, second], []);
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.deduplicatedLinks.length, 1);
  assert.equal(plan.deduplicatedLinks[0].proposalEventId, second.eventId);
  assert.equal(plan.deduplicatedLinks[0].disposition, 'deduplicated');
  assert.deepEqual(plan.changes[0].sourceProposalEventIds, [first.eventId, second.eventId]);
  assert.equal(plan.changes[0].evidence.length, 2);
});

test('planConsolidation surfaces proposal-vs-proposal and proposal-vs-active conflicts without auto-merging', () => {
  const p1 = makeProposalEvent({
    jiraKey: 'PROJ-12',
    lesson: 'Always run migrations using docker compose exec postgres.',
  });
  const p2 = makeProposalEvent({
    jiraKey: 'PROJ-13',
    lesson: 'Never run migrations manually; rely only on entrypoint scripts.',
  });

  const conflictPlan = planConsolidation([p1, p2], []);
  assert.equal(conflictPlan.changes.length, 0);
  assert.equal(conflictPlan.conflicts.length, 1);
  assert.equal(conflictPlan.conflicts[0].conflictKind, 'proposal-vs-proposal');
  assert.equal(conflictPlan.conflicts[0].competingProposals.length, 2);

  const activeEntry = {
    entryId: 'mem-proj-ci-migration-order',
    scope: 'project',
    projectKey: 'PROJ',
    changeKind: 'memory',
    memoryType: 'semantic',
    topicKey: deriveTopicKey('memory/ci-migration-order.md', 'Run SQL migrations in numeric order', 'memory'),
    targetPath: 'memory/ci-migration-order.md',
    status: 'active',
    currentVersion: 1,
    currentRevisionId: randomUUID(),
    title: 'Run SQL migrations in numeric order',
    lesson: 'Old rule text.',
    lessonHash: 'b'.repeat(64),
    evidence: [{ source: 'verification_runs', ref: 'PROJ-1#1', summary: 'Initial' }],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const vsActivePlan = planConsolidation([p1], [activeEntry]);
  assert.equal(vsActivePlan.changes.length, 0);
  assert.equal(vsActivePlan.conflicts.length, 1);
  assert.equal(vsActivePlan.conflicts[0].conflictKind, 'proposal-vs-active');
  assert.equal(vsActivePlan.conflicts[0].existingEntryId, activeEntry.entryId);

  const validInvalidation = makeProposalEvent({
    proposalKind: 'invalidation',
    category: 'invalidation',
    sourceKind: 'test-result',
    invalidatesEntryId: activeEntry.entryId,
    lesson: 'Verified correction: apply migrations in ascending numeric order.',
  });
  const invalidationPlan = planConsolidation([validInvalidation], [activeEntry]);
  assert.equal(invalidationPlan.conflicts.length, 0);
  assert.equal(invalidationPlan.changes.length, 1);
  assert.equal(invalidationPlan.changes[0].action, 'invalidate');
  assert.equal(invalidationPlan.changes[0].existingEntryId, activeEntry.entryId);
});

test('resolveEffectiveMemory gives project memory precedence over global memory while keeping global intact', () => {
  const topicKey = deriveTopicKey('memory/ci-migration-order.md', 'Migration order', 'memory');
  const globalEntry = {
    entryId: 'mem-global-ci-migration-order',
    scope: 'global',
    projectKey: null,
    changeKind: 'memory',
    memoryType: 'semantic',
    topicKey,
    targetPath: 'memory/ci-migration-order.md',
    status: 'active',
    currentVersion: 1,
    currentRevisionId: randomUUID(),
    title: 'Global migration order',
    lesson: 'Global default migration guidance.',
    lessonHash: 'c'.repeat(64),
    evidence: [{ source: 'user', ref: 'global-1', summary: 'Global rule' }],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
  const projectEntry = {
    ...globalEntry,
    entryId: 'mem-proj-ci-migration-order',
    scope: 'project',
    projectKey: 'PROJ',
    currentRevisionId: randomUUID(),
    title: 'Project migration order',
    lesson: 'PROJ-specific migration guidance overrides global.',
    lessonHash: 'd'.repeat(64),
  };
  const globalOnlyRule = {
    ...globalEntry,
    entryId: 'rule-global-english-docs',
    changeKind: 'rule',
    memoryType: 'procedural',
    topicKey: 'english-docs',
    targetPath: 'rules/english-docs.md',
    currentRevisionId: randomUUID(),
    title: 'English docs',
    lesson: 'Write all docs and comments in English.',
    lessonHash: 'e'.repeat(64),
  };

  const resolvedProj = resolveEffectiveMemory('PROJ', [globalEntry, projectEntry, globalOnlyRule]);
  assert.equal(resolvedProj.effectiveEntries.length, 2);
  const projMigration = resolvedProj.effectiveEntries.find((item) => item.topicKey === topicKey);
  assert.equal(projMigration?.entryId, projectEntry.entryId);
  assert.equal(projMigration?.precedence, 'project-overrides-global');
  assert.equal(projMigration?.overriddenGlobalEntryId, globalEntry.entryId);
  assert.equal(resolvedProj.overriddenGlobalEntries.length, 1);
  assert.equal(resolvedProj.overriddenGlobalEntries[0].entryId, globalEntry.entryId);

  const resolvedOther = resolveEffectiveMemory('OTHER', [globalEntry, projectEntry, globalOnlyRule]);
  const otherMigration = resolvedOther.effectiveEntries.find((item) => item.topicKey === topicKey);
  assert.equal(otherMigration?.entryId, globalEntry.entryId);
  assert.equal(otherMigration?.precedence, 'global-default');
  assert.equal(resolvedOther.overriddenGlobalEntries.length, 0);
});

test('buildConsolidationApprovalArtifact and renderConsolidationPrBody produce deterministic marker and conflict summary', () => {
  const batchId = randomUUID();
  const artifact = buildConsolidationApprovalArtifact({
    batchId,
    scope: 'project',
    projectKey: 'PROJ',
    changes: [],
    conflictIds: [],
  });
  assert.match(artifact.approvalMarker, /^memory-consolidation-sha256:[0-9a-f]{64}$/);
  assert.equal(artifact.path, `.pc-erwin/memory-consolidation/${batchId}.json`);
  const parsed = JSON.parse(artifact.content);
  assert.equal(parsed.approvalMarker, artifact.approvalMarker);

  const body = renderConsolidationPrBody({
    batchId,
    triggerKind: 'weekly',
    scope: 'project',
    projectKey: 'PROJ',
    changes: [],
    conflicts: [{
      conflictId: randomUUID(),
      conflictKind: 'proposal-vs-proposal',
      changeKind: 'memory',
      topicKey: 'ci-migration-order',
      targetPath: 'memory/ci-migration-order.md',
      existingLesson: null,
      competingProposals: [],
    }],
    deduplicatedCount: 2,
    approvalMarker: artifact.approvalMarker,
  });
  assert.match(body, /Conflicts requiring explicit human resolution/i);
  assert.match(body, /memory-consolidation-sha256:/);
});

test('single serial consolidation coordinates concurrent task-close and weekly triggers without duplicate PR batches', async () => {
  const retroStore = inMemoryRetroMemoryStore();
  const consolidationStore = inMemoryConsolidationStore();
  const identity1 = {
    jiraKey: 'SER-1',
    run: 1,
    workflowId: 'pc-erwin-ser-1-run-1',
    executionId: randomUUID(),
  };
  await retroStore.appendProposals(identity1, [
    makeProposalEvent({
      jiraKey: 'SER-1',
      run: 1,
      projectKey: 'SER',
      targetPath: 'memory/serial-check.md',
      title: 'Serialize memory writes',
      lesson: 'Only the single-writer consolidator may open memory PRs.',
      proposalFingerprint: '1'.repeat(64),
    }),
  ]);

  const events = [];
  const activities = createMemoryConsolidationActivities(null, {
    retroStore,
    store: consolidationStore,
    prSubmitter: async (submission) => {
      events.push(`submit-start:${submission.triggerKind}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
      events.push(`submit-end:${submission.triggerKind}`);
      return {
        prNumber: 410,
        prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/410',
        prHeadSha: 'fixture-head-410',
      };
    },
  });

  const [taskCloseResult, weeklyResult] = await Promise.all([
    activities.runConsolidation({
      triggerKind: 'task-close',
      triggeredByJiraKey: 'SER-1',
      triggeredByRun: 1,
    }),
    activities.runConsolidation({
      triggerKind: 'weekly',
      scheduleId: 'pc-erwin-memory-consolidation-weekly',
    }),
  ]);

  assert.equal(taskCloseResult.run.status, 'completed');
  assert.equal(weeklyResult.run.status, 'completed');
  assert.notEqual(taskCloseResult.run.serialSequence, weeklyResult.run.serialSequence);
  // Strict serialization: first submit completes before second runs (and second sees 0 new proposals)
  assert.equal(events.length, 2);
  assert.equal(taskCloseResult.prBatches.length + weeklyResult.prBatches.length, 1);
  assert.equal(taskCloseResult.run.proposalsInspected + weeklyResult.run.proposalsInspected, 1);
});

test('approved memory, rule, and skill PR activates entries, preserves revision history on correction, and keeps in-progress Run pinned', async () => {
  const retroStore = inMemoryRetroMemoryStore();
  const consolidationStore = inMemoryConsolidationStore();
  const approveVerifier = {
    async verify(input) {
      return {
        status: 'verified',
        evidence: {
          verifiedAt: '2026-12-21T12:00:00.000Z',
          repository: '35HaRRy/Project-Commander-Erwin',
          number: input.pullRequest.number,
          headSha: input.pullRequest.headSha ?? 'fixture-head-1',
          reviewId: 900001,
          reviewUrl: `${input.pullRequest.url}#pullrequestreview-900001`,
          reviewerLogin: input.approvedBy,
          submittedAt: input.approvedAt,
          state: 'APPROVED',
          commitId: input.pullRequest.headSha ?? 'fixture-head-1',
          changeMarker: input.requiredApprovalArtifact?.approvalMarker,
          approvalArtifactPath: input.requiredApprovalArtifact?.path,
        },
      };
    },
  };
  const activities = createMemoryConsolidationActivities(null, {
    retroStore,
    store: consolidationStore,
    approvalVerifier: approveVerifier,
    prSubmitter: async (submission) => ({
      prNumber: submission.scope === 'global' ? 501 : 502,
      prUrl: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${submission.scope === 'global' ? 501 : 502}`,
      prHeadSha: `fixture-head-${submission.scope === 'global' ? 501 : 502}`,
    }),
  });

  // 1. Seed initial global memory + project memory, rule, and skill proposals
  const run1 = { jiraKey: 'ALPHA-1', run: 1, workflowId: 'wf-alpha-1', executionId: randomUUID() };
  await retroStore.appendProposals(run1, [
    makeProposalEvent({
      jiraKey: 'ALPHA-1',
      run: 1,
      scope: 'global',
      projectKey: null,
      targetPath: 'memory/db-migrations.md',
      title: 'Global DB migrations',
      lesson: 'Global default: run migrations before tests.',
      proposalFingerprint: '1'.repeat(64),
    }),
    makeProposalEvent({
      jiraKey: 'ALPHA-1',
      run: 1,
      scope: 'project',
      projectKey: 'ALPHA',
      targetPath: 'memory/db-migrations.md',
      title: 'ALPHA DB migrations',
      lesson: 'ALPHA v1: apply db/001..031 before starting API.',
      proposalFingerprint: '2'.repeat(64),
    }),
    makeProposalEvent({
      jiraKey: 'ALPHA-1',
      run: 1,
      scope: 'project',
      projectKey: 'ALPHA',
      targetPath: 'rules/english-only.md',
      title: 'English docs rule',
      lesson: 'Write all docs and comments in English.',
      proposalFingerprint: '3'.repeat(64),
    }),
    makeProposalEvent({
      jiraKey: 'ALPHA-1',
      run: 1,
      scope: 'project',
      projectKey: 'ALPHA',
      proposalKind: 'skill',
      memoryType: 'procedural',
      targetPath: 'skills/migration-check/SKILL.md',
      title: 'Migration check skill',
      lesson: 'Verify schema grants for event_writer and event_reader.',
      proposalFingerprint: '4'.repeat(64),
    }),
  ]);

  const firstRun = await activities.runConsolidation({
    triggerKind: 'task-close',
    triggeredByJiraKey: 'ALPHA-1',
    triggeredByRun: 1,
  });
  assert.equal(firstRun.prBatches.length, 2); // 1 global PR, 1 ALPHA project PR

  // Before PR approval, effective memory is still empty
  const beforeApproval = await activities.readEffectiveMemory('ALPHA');
  assert.equal(beforeApproval.effectiveEntries.length, 0);

  // Approve both PRs
  for (const batch of firstRun.prBatches) {
    await activities.approvePrBatch(batch.batchId, {
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-21T12:00:00.000Z',
      pullRequest: {
        url: batch.prUrl,
        number: batch.prNumber,
        headSha: batch.prHeadSha,
      },
    });
  }

  // Verify project precedence over global
  const afterV1 = await activities.readEffectiveMemory('ALPHA');
  assert.equal(afterV1.effectiveEntries.length, 3);
  const alphaDbEntry = afterV1.effectiveEntries.find((e) => e.topicKey === 'db-migrations');
  assert.equal(alphaDbEntry?.lesson, 'ALPHA v1: apply db/001..031 before starting API.');
  assert.equal(alphaDbEntry?.precedence, 'project-overrides-global');
  assert.equal(afterV1.overriddenGlobalEntries.length, 1);

  // 2. Start in-progress Run B -> pins V1 context
  const inProgressRun = { jiraKey: 'ALPHA-2', run: 1, workflowId: 'wf-alpha-2', executionId: randomUUID() };
  const pinnedV1 = await activities.pinRunMemoryContext(inProgressRun, 'ALPHA');
  assert.equal(
    pinnedV1.effectiveEntries.find((e) => e.topicKey === 'db-migrations')?.lesson,
    'ALPHA v1: apply db/001..031 before starting API.',
  );

  // 3. Verified correction (invalidation) arrives and is consolidated + approved -> V2
  await retroStore.appendProposals(run1, [
    makeProposalEvent({
      jiraKey: 'ALPHA-1',
      run: 1,
      proposalKind: 'invalidation',
      category: 'invalidation',
      sourceKind: 'test-result',
      invalidatesEntryId: alphaDbEntry.entryId,
      scope: 'project',
      projectKey: 'ALPHA',
      targetPath: 'memory/db-migrations.md',
      title: 'ALPHA DB migrations (corrected)',
      lesson: 'ALPHA v2: run psql ON_ERROR_STOP=1 on db/001..031 in numeric order.',
      proposalFingerprint: '5'.repeat(64),
    }),
  ]);
  const correctionRun = await activities.runConsolidation({
    triggerKind: 'weekly',
    scheduleId: 'pc-erwin-memory-consolidation-weekly',
  });
  assert.equal(correctionRun.prBatches.length, 1);
  await activities.approvePrBatch(correctionRun.prBatches[0].batchId, {
    actor: 'erwin-owner',
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-21T13:00:00.000Z',
    pullRequest: {
      url: correctionRun.prBatches[0].prUrl,
      number: correctionRun.prBatches[0].prNumber,
      headSha: correctionRun.prBatches[0].prHeadSha,
    },
  });

  // 4. History preserved: V1 and V2 both exist in revisions
  const history = await consolidationStore.listEntryRevisions(alphaDbEntry.entryId);
  assert.equal(history.length, 2);
  assert.equal(history[0].version, 1);
  assert.equal(history[0].lesson, 'ALPHA v1: apply db/001..031 before starting API.');
  assert.equal(history[1].version, 2);
  assert.equal(history[1].action, 'invalidated');
  assert.equal(history[1].supersedesRevisionId, history[0].revisionId);
  assert.equal(history[1].lesson, 'ALPHA v2: run psql ON_ERROR_STOP=1 on db/001..031 in numeric order.');

  // 5. In-progress Run B STILL retains its pinned V1 context (even if pinRunMemoryContext is called again)
  const stillPinnedV1 = await activities.pinRunMemoryContext(inProgressRun, 'ALPHA');
  assert.equal(stillPinnedV1.snapshotSha256, pinnedV1.snapshotSha256);
  assert.equal(
    stillPinnedV1.effectiveEntries.find((e) => e.topicKey === 'db-migrations')?.lesson,
    'ALPHA v1: apply db/001..031 before starting API.',
  );

  // 6. Next Task Run C receives the approved V2 correction!
  const nextTaskRun = { jiraKey: 'ALPHA-3', run: 1, workflowId: 'wf-alpha-3', executionId: randomUUID() };
  const pinnedV2 = await activities.pinRunMemoryContext(nextTaskRun, 'ALPHA');
  assert.notEqual(pinnedV2.snapshotSha256, pinnedV1.snapshotSha256);
  assert.equal(
    pinnedV2.effectiveEntries.find((e) => e.topicKey === 'db-migrations')?.lesson,
    'ALPHA v2: run psql ON_ERROR_STOP=1 on db/001..031 in numeric order.',
  );
  assert.equal(
    pinnedV2.effectiveEntries.find((e) => e.topicKey === 'db-migrations')?.version,
    2,
  );
});

test('surfaced conflicts require explicit human resolution and open a resolution PR when accepted', async () => {
  const retroStore = inMemoryRetroMemoryStore();
  const consolidationStore = inMemoryConsolidationStore();
  const activities = createMemoryConsolidationActivities(null, {
    retroStore,
    store: consolidationStore,
    approvalVerifier: {
      async verify(input) {
        return {
          status: 'verified',
          evidence: {
            verifiedAt: '2026-12-21T14:00:00.000Z',
            repository: '35HaRRy/Project-Commander-Erwin',
            number: input.pullRequest.number,
            headSha: input.pullRequest.headSha ?? 'fixture-head-600',
            reviewId: 900600,
            reviewUrl: `${input.pullRequest.url}#pullrequestreview-900600`,
            reviewerLogin: input.approvedBy,
            submittedAt: input.approvedAt,
            state: 'APPROVED',
            commitId: input.pullRequest.headSha ?? 'fixture-head-600',
          },
        };
      },
    },
    prSubmitter: async () => ({
      prNumber: 600,
      prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/600',
      prHeadSha: 'fixture-head-600',
    }),
  });

  const run1 = { jiraKey: 'CONF-1', run: 1, workflowId: 'wf-conf-1', executionId: randomUUID() };
  const run2 = { jiraKey: 'CONF-2', run: 1, workflowId: 'wf-conf-2', executionId: randomUUID() };
  const appended1 = await retroStore.appendProposals(run1, [
    makeProposalEvent({
      jiraKey: 'CONF-1',
      run: 1,
      projectKey: 'CONF',
      targetPath: 'memory/retry-policy.md',
      title: 'Retry policy',
      lesson: 'Retry transient network errors 3 times.',
      proposalFingerprint: 'a'.repeat(64),
    }),
  ]);
  await retroStore.appendProposals(run2, [
    makeProposalEvent({
      jiraKey: 'CONF-2',
      run: 1,
      projectKey: 'CONF',
      targetPath: 'memory/retry-policy.md',
      title: 'Retry policy',
      lesson: 'Do not retry network errors automatically; escalate immediately.',
      proposalFingerprint: 'b'.repeat(64),
    }),
  ]);

  const result = await activities.runConsolidation({ triggerKind: 'weekly' });
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].status, 'open');
  assert.equal(result.conflicts[0].conflictKind, 'proposal-vs-proposal');

  // Resolve explicitly by choosing proposal 1
  const resolved = await activities.resolveConflict(result.conflicts[0].conflictId, {
    actor: 'erwin-owner',
    resolution: 'accept-proposal',
    winningProposalEventId: appended1.events[0].eventId,
    note: 'Transient network retries are required for CI stability.',
  });
  assert.equal(resolved.conflict.status, 'resolved');
  assert.ok(resolved.prBatch);
  assert.equal(resolved.prBatch.status, 'pending-approval');

  await activities.approvePrBatch(resolved.prBatch.batchId, {
    actor: 'erwin-owner',
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-21T14:00:00.000Z',
    pullRequest: {
      url: resolved.prBatch.prUrl,
      number: resolved.prBatch.prNumber,
      headSha: resolved.prBatch.prHeadSha,
    },
  });

  const effective = await activities.readEffectiveMemory('CONF');
  assert.equal(effective.effectiveEntries.length, 1);
  assert.equal(effective.effectiveEntries[0].lesson, 'Retry transient network errors 3 times.');
});

test('review hardening: manifest includes full guidance, mismatched invalidation conflicts, oversized PR body truncates, stale base rejects, and rejected resolution reopens conflict', async () => {
  // 1. Approval artifact includes title + lesson and oversized PR body stays <= 48_000 chars
  const longConflicts = Array.from({ length: 120 }, (_, i) => ({
    conflictId: `conflict-${i}`,
    conflictKind: 'proposal-vs-proposal',
    changeKind: 'memory',
    topicKey: `topic-${i}`,
    targetPath: `memory/topic-${i}.md`,
    existingLesson: null,
    competingProposals: [
      {
        eventId: `ev-${i}-a`,
        jiraKey: `BIG-${i}`,
        run: 1,
        proposalKind: 'memory',
        title: `Topic ${i}`,
        lesson: 'x'.repeat(600),
        sourceKind: 'test-result',
        evidence: [],
        occurredAt: '2026-12-21T10:00:00.000Z',
      },
    ],
  }));
  const artifact = buildConsolidationApprovalArtifact({
    batchId: 'batch-sec-0003',
    scope: 'project',
    projectKey: 'BIG',
    changes: [{
      action: 'create',
      entryId: 'mem_abc',
      existingEntryId: null,
      existingRevisionId: null,
      scope: 'project',
      projectKey: 'BIG',
      changeKind: 'memory',
      memoryType: 'semantic',
      topicKey: 'guidance',
      targetPath: 'memory/guidance.md',
      title: 'Exact Guidance Title',
      lesson: 'Exact guidance lesson text verified in artifact.',
      lessonHash: 'a'.repeat(64),
      evidence: [],
      sourceProposalEventIds: ['ev-1'],
      invalidatesEntryId: null,
    }],
    conflictIds: [],
  });
  assert.match(artifact.content, /Exact Guidance Title/);
  assert.match(artifact.content, /Exact guidance lesson text verified in artifact\./);

  const boundedBody = renderConsolidationPrBody({
    batchId: 'batch-big',
    triggerKind: 'weekly',
    scope: 'project',
    projectKey: 'BIG',
    changes: [],
    conflicts: longConflicts,
    deduplicatedCount: 0,
    approvalMarker: artifact.approvalMarker,
  });
  assert.equal(boundedBody.length <= 48_000, true);
  assert.match(boundedBody, /truncated to fit PR body limit/i);

  // 2. Mismatched invalidatesEntryId surfaces conflicting-invalidation instead of overwriting
  const activeEntry = {
    entryId: 'mem_real_active',
    scope: 'project',
    projectKey: 'BIG',
    changeKind: 'memory',
    memoryType: 'semantic',
    topicKey: 'guidance',
    targetPath: 'memory/guidance.md',
    status: 'active',
    currentVersion: 1,
    currentRevisionId: randomUUID(),
    title: 'Active Guidance',
    lesson: 'Original active lesson.',
    lessonHash: '0'.repeat(64),
    evidence: [],
    createdAt: '2026-12-21T09:00:00.000Z',
    updatedAt: '2026-12-21T09:00:00.000Z',
  };
  const mismatchPlan = planConsolidation([
    makeProposalEvent({
      proposalKind: 'invalidation',
      category: 'invalidation',
      sourceKind: 'test-result',
      invalidatesEntryId: 'mem_nonexistent_target',
      scope: 'project',
      projectKey: 'BIG',
      targetPath: 'memory/guidance.md',
      title: 'Wrong target',
      lesson: 'Replacement lesson.',
      proposalFingerprint: 'f'.repeat(64),
    }),
  ], [activeEntry]);
  assert.equal(mismatchPlan.changes.length, 0);
  assert.equal(mismatchPlan.conflicts.length, 1);
  assert.equal(mismatchPlan.conflicts[0].conflictKind, 'conflicting-invalidation');

  // 3. Rejecting a resolution PR reopens the conflict, and stale base revision rejects approval
  const retroStore = inMemoryRetroMemoryStore();
  const consolidationStore = inMemoryConsolidationStore();
  const activities = createMemoryConsolidationActivities(null, {
    retroStore,
    store: consolidationStore,
    approvalVerifier: {
      async verify(input) {
        return {
          status: 'verified',
          evidence: {
            verifiedAt: '2026-12-21T15:00:00.000Z',
            repository: '35HaRRy/Project-Commander-Erwin',
            number: input.pullRequest.number,
            headSha: 'fixture-head-700',
            reviewId: 900700,
            reviewUrl: `${input.pullRequest.url}#pullrequestreview-900700`,
            reviewerLogin: input.approvedBy,
            submittedAt: input.approvedAt,
            state: 'APPROVED',
            commitId: 'fixture-head-700',
          },
        };
      },
    },
    prSubmitter: async () => ({
      prNumber: 700,
      prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/700',
      prHeadSha: 'fixture-head-700',
    }),
  });

  const run1 = { jiraKey: 'REOP-1', run: 1, workflowId: 'wf-reop-1', executionId: randomUUID() };
  const appended = await retroStore.appendProposals(run1, [
    makeProposalEvent({
      jiraKey: 'REOP-1',
      run: 1,
      projectKey: 'REOP',
      targetPath: 'memory/reopen-check.md',
      title: 'Reopen check',
      lesson: 'Lesson A',
      proposalFingerprint: 'c'.repeat(64),
    }),
    makeProposalEvent({
      jiraKey: 'REOP-1',
      run: 1,
      projectKey: 'REOP',
      targetPath: 'memory/reopen-check.md',
      title: 'Reopen check',
      lesson: 'Lesson B',
      proposalFingerprint: 'd'.repeat(64),
    }),
  ]);
  const res = await activities.runConsolidation({ triggerKind: 'weekly', projectKey: 'REOP' });
  const conflictId = res.conflicts[0].conflictId;
  const resolved = await activities.resolveConflict(conflictId, {
    actor: 'erwin-owner',
    resolution: 'accept-proposal',
    winningProposalEventId: appended.events[0].eventId,
  });
  await activities.rejectPrBatch(resolved.prBatch.batchId, {
    actor: 'erwin-owner',
    reason: 'Pick Lesson B instead',
  });
  const reopened = await consolidationStore.readConflict(conflictId);
  assert.equal(reopened?.status, 'open');
  assert.equal(reopened?.resolutionPrBatchId, null);

  // Stale base revision check: two pending batches targeting same new entry -> second fails with 409
  const batchA = await consolidationStore.createPrBatch({
    batchId: randomUUID(),
    consolidationRunId: res.run.consolidationRunId,
    scope: 'project',
    projectKey: 'REOP',
    repository: '35HaRRy/Project-Commander-Erwin',
    branchName: 'erwin/test-a',
    title: 'Batch A',
    body: 'Body A',
    prNumber: 700,
    prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/700',
    prHeadSha: 'fixture-head-700',
    approvalMarker: artifact.approvalMarker,
    approvalArtifactPath: artifact.path,
    approvalArtifactContent: artifact.content,
    changes: [artifact.content ? {
      action: 'create',
      entryId: 'mem_race_target',
      existingEntryId: null,
      existingRevisionId: null,
      scope: 'project',
      projectKey: 'REOP',
      changeKind: 'memory',
      memoryType: 'semantic',
      topicKey: 'race',
      targetPath: 'memory/race.md',
      title: 'Race A',
      lesson: 'Lesson A',
      lessonHash: '1'.repeat(64),
      evidence: [],
      sourceProposalEventIds: [appended.events[0].eventId],
      invalidatesEntryId: null,
    } : null].filter(Boolean),
    renderedFiles: [],
    conflictIds: [],
  });
  const batchB = await consolidationStore.createPrBatch({
    ...batchA,
    batchId: randomUUID(),
    branchName: 'erwin/test-b',
  });
  await activities.approvePrBatch(batchA.batchId, {
    actor: 'erwin-owner',
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-21T15:00:00.000Z',
    pullRequest: { url: batchA.prUrl, number: batchA.prNumber },
  });
  await assert.rejects(
    activities.approvePrBatch(batchB.batchId, {
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-21T15:00:00.000Z',
      pullRequest: { url: batchB.prUrl, number: batchB.prNumber },
    }),
    /already created/i,
  );
});

test('review round 2 hardening: mergeManagedEntrySection preserves shared files, rejected batches re-admit proposals, and reopened conflicts refresh base revision', async () => {
  // 1. mergeManagedEntrySection preserves unrelated content and multiple entries in one file
  const existingAgents = '# Existing Team Rules\n\nNever drop tables in prod.\n';
  const withEntry1 = mergeManagedEntrySection(existingAgents, 'global:rule:entry-1', '## Entry 1\nUse deterministic clocks.');
  const withEntry2 = mergeManagedEntrySection(withEntry1, 'global:rule:entry-2', '## Entry 2\nPin Node 22.');
  const updatedEntry1 = mergeManagedEntrySection(withEntry2, 'global:rule:entry-1', '## Entry 1\nUse deterministic UTC clocks.');
  assert.match(updatedEntry1, /# Existing Team Rules/);
  assert.match(updatedEntry1, /Never drop tables in prod\./);
  assert.match(updatedEntry1, /Use deterministic UTC clocks\./);
  assert.match(updatedEntry1, /Pin Node 22\./);
  assert.doesNotMatch(updatedEntry1, /Use deterministic clocks\./);

  // 2. Rejected PR batches do not spam duplicate PRs on subsequent consolidation runs
  const retroStore = inMemoryRetroMemoryStore();
  const consolidationStore = inMemoryConsolidationStore();
  const activities = createMemoryConsolidationActivities(null, {
    store: consolidationStore,
    retroStore,
    approvalVerifier: {
      async verify(input) {
        return {
          status: 'verified',
          evidence: {
            verifiedAt: '2026-12-21T16:00:00.000Z',
            repository: '35HaRRy/Project-Commander-Erwin',
            number: input.pullRequest.number,
            headSha: input.pullRequest.headSha ?? 'a'.repeat(40),
            reviewId: 900700,
            reviewUrl: `${input.pullRequest.url}#pullrequestreview-900700`,
            reviewerLogin: input.approvedBy,
            submittedAt: input.approvedAt,
            state: 'APPROVED',
            commitId: input.pullRequest.headSha ?? 'a'.repeat(40),
          },
        };
      },
    },
  });

  const r1 = { jiraKey: 'READM-1', run: 1, workflowId: 'wf-readm-1', executionId: randomUUID() };
  const r2 = { jiraKey: 'READM-2', run: 1, workflowId: 'wf-readm-2', executionId: randomUUID() };
  await retroStore.appendProposals(r1, [
    makeProposalEvent({
      jiraKey: 'READM-1',
      run: 1,
      projectKey: 'READM',
      targetPath: 'memory/rejected-once.md',
      title: 'Rejected once',
      lesson: 'Do not re-open duplicate PRs after human rejection.',
      proposalFingerprint: '9'.repeat(64),
    }),
  ]);
  const rejectedRun = await activities.runConsolidation({ triggerKind: 'task-close', projectKey: 'READM' });
  assert.equal(rejectedRun.prBatches.length, 1);
  await activities.rejectPrBatch(rejectedRun.prBatches[0].batchId, 'erwin-owner', 'Human rejected');
  const nextWeekly = await activities.runConsolidation({ triggerKind: 'weekly', projectKey: 'READM' });
  assert.equal(nextWeekly.prBatches.length, 0);

  // 3. Reopened conflict refreshes existingRevisionId when active entry changed in the meantime
  await retroStore.appendProposals(r1, [
    makeProposalEvent({
      jiraKey: 'READM-1',
      run: 1,
      projectKey: 'READM',
      targetPath: 'memory/readmit.md',
      title: 'Re-admit check',
      lesson: 'Initial approved guidance.',
      proposalFingerprint: '1'.repeat(64),
    }),
  ]);
  const run2 = await activities.runConsolidation({ triggerKind: 'weekly', projectKey: 'READM' });
  assert.equal(run2.prBatches.length, 1);
  const approvedRun2 = await activities.approvePrBatch(run2.prBatches[0].batchId, {
    actor: 'erwin-owner',
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-21T16:00:00.000Z',
    pullRequest: { url: run2.prBatches[0].prUrl, number: run2.prBatches[0].prNumber },
  });
  const entryId = approvedRun2.activatedEntries[0].entryId;

  // Create a conflicting proposal against v1
  const conflictProposal = await retroStore.appendProposals(r2, [
    makeProposalEvent({
      jiraKey: 'READM-2',
      run: 1,
      projectKey: 'READM',
      targetPath: 'memory/readmit.md',
      title: 'Re-admit check',
      lesson: 'Competing guidance that conflicts with v1.',
      proposalFingerprint: '2'.repeat(64),
    }),
  ]);
  const run3 = await activities.runConsolidation({ triggerKind: 'weekly', projectKey: 'READM' });
  assert.equal(run3.conflicts.length, 1);
  const conflictId = run3.conflicts[0].conflictId;

  // Meanwhile, advance the active entry to v2 via another resolution / direct update
  const firstRes = await activities.resolveConflict(conflictId, {
    actor: 'erwin-owner',
    resolution: 'merge-custom',
    customLesson: 'First custom resolution.',
    note: 'First try',
  });
  // Reject first resolution -> reopens conflict
  await activities.rejectPrBatch(firstRes.prBatch.batchId, 'erwin-owner', 'Will supersede');
  // Advance entry to v2 directly via a new batch so conflict's stored existingRevisionId is now stale
  const currentBefore = await consolidationStore.readEntry(entryId);
  const v2Batch = await consolidationStore.createPrBatch({
    batchId: randomUUID(),
    consolidationRunId: run3.run.consolidationRunId,
    scope: 'project',
    projectKey: 'READM',
    repository: '35HaRRy/Project-Commander-Erwin',
    branchName: 'erwin/v2-advance',
    title: 'Advance to v2',
    body: 'Advance to v2',
    prNumber: 777,
    prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/777',
    prHeadSha: 'b'.repeat(40),
    approvalMarker: `memory-consolidation-sha256:${'b'.repeat(64)}`,
    approvalArtifactPath: '.pc-erwin/memory-consolidation/v2.json',
    approvalArtifactContent: '{}',
    changes: [{
      action: 'update',
      entryId,
      existingEntryId: entryId,
      existingRevisionId: currentBefore.currentRevisionId,
      scope: 'project',
      projectKey: 'READM',
      changeKind: 'memory',
      memoryType: 'semantic',
      topicKey: currentBefore.topicKey,
      targetPath: currentBefore.targetPath,
      title: currentBefore.title,
      lesson: 'Intermediate v2 lesson.',
      lessonHash: 'c'.repeat(64),
      evidence: [],
      sourceProposalEventIds: [conflictProposal.events[0].eventId],
      invalidatesEntryId: null,
    }],
    renderedFiles: [],
    conflictIds: [],
  });
  await activities.approvePrBatch(v2Batch.batchId, {
    actor: 'erwin-owner',
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-21T16:05:00.000Z',
    pullRequest: { url: v2Batch.prUrl, number: v2Batch.prNumber },
  });

  // Now resolve the reopened conflict — should refresh base revision to v2 and approve cleanly!
  const secondRes = await activities.resolveConflict(conflictId, {
    actor: 'erwin-owner',
    resolution: 'merge-custom',
    customLesson: 'Final v3 guidance after v2.',
    note: 'Re-resolved against v2',
  });
  const approvedV3 = await activities.approvePrBatch(secondRes.prBatch.batchId, {
    actor: 'erwin-owner',
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-21T16:10:00.000Z',
    pullRequest: { url: secondRes.prBatch.prUrl, number: secondRes.prBatch.prNumber },
  });
  assert.equal(approvedV3.activatedEntries[0].currentVersion, 3);
  assert.equal(approvedV3.activatedEntries[0].lesson, 'Final v3 guidance after v2.');
});
