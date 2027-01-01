import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';

import {
  buildRunReport,
  buildTaskReport,
  buildCrossProjectReport,
  reconcileRunReport,
} from '../dist/task-pr-report.js';
import { inMemoryTaskPrReportStore } from '../dist/task-pr-report-store.js';
import { registerTaskPrReportApi } from '../dist/task-pr-report-api.js';

function makeSuccessfulRunEvidence(overrides = {}) {
  const jiraKey = overrides.jiraKey ?? 'ALPHA-101';
  const run = overrides.run ?? 1;
  const workflowId = `lead/${jiraKey}/${run}`;
  const executionId = overrides.executionId ?? '11111111-1111-4111-8111-111111111111';
  const prHeadSha = 'a'.repeat(40);
  const revisedHeadSha = 'b'.repeat(40);

  return {
    jiraKey,
    run,
    workflowId,
    executionId,
    readyAt: '2026-12-20T10:00:00.000Z',
    leadEvents: [
      { jiraKey, run, workflowId, executionId, stepNumber: 1, step: 'intake', outcome: 'started', occurredAt: '2026-12-20T10:01:00.000Z', durationMs: null, simulated: false, detail: 'Intake started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-20T10:01:10.000Z', durationMs: 10_000, simulated: false, detail: 'Intake done' },
      // Duplicate archived row for step 1 succeeded — must NOT double count
      { jiraKey, run, workflowId, executionId, stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-20T10:01:10.000Z', durationMs: 10_000, simulated: false, detail: 'Intake done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 2, step: 'triage', outcome: 'started', occurredAt: '2026-12-20T10:01:10.000Z', durationMs: null, simulated: false, detail: 'Triage started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 2, step: 'triage', outcome: 'succeeded', occurredAt: '2026-12-20T10:01:20.000Z', durationMs: 10_000, simulated: false, detail: 'Triage done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 4, step: 'plan', outcome: 'started', occurredAt: '2026-12-20T10:01:20.000Z', durationMs: null, simulated: false, detail: 'Plan started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 4, step: 'plan', outcome: 'succeeded', occurredAt: '2026-12-20T10:03:20.000Z', durationMs: 120_000, simulated: false, detail: 'Plan done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 5, step: 'implement', outcome: 'started', occurredAt: '2026-12-20T10:03:20.000Z', durationMs: null, simulated: false, detail: 'Implement started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 5, step: 'implement', outcome: 'succeeded', occurredAt: '2026-12-20T10:13:20.000Z', durationMs: 600_000, simulated: false, detail: 'Implement done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 6, step: 'verify', outcome: 'started', occurredAt: '2026-12-20T10:13:20.000Z', durationMs: null, simulated: false, detail: 'Verify started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 6, step: 'verify', outcome: 'succeeded', occurredAt: '2026-12-20T10:18:20.000Z', durationMs: 300_000, simulated: false, detail: 'Verify done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 7, step: 'independent-review', outcome: 'started', occurredAt: '2026-12-20T10:18:20.000Z', durationMs: null, simulated: false, detail: 'Review started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 7, step: 'independent-review', outcome: 'succeeded', occurredAt: '2026-12-20T10:23:20.000Z', durationMs: 300_000, simulated: false, detail: 'Review done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 8, step: 'human-approval', outcome: 'started', occurredAt: '2026-12-20T10:23:20.000Z', durationMs: null, simulated: false, detail: 'Approval started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 8, step: 'human-approval', outcome: 'succeeded', occurredAt: '2026-12-20T10:33:20.000Z', durationMs: 600_000, simulated: false, detail: 'Approval done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 9, step: 'merge-and-deploy', outcome: 'started', occurredAt: '2026-12-20T10:33:20.000Z', durationMs: null, simulated: false, detail: 'Merge started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 9, step: 'merge-and-deploy', outcome: 'succeeded', occurredAt: '2026-12-20T10:34:20.000Z', durationMs: 60_000, simulated: false, detail: 'Merge done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 10, step: 'post-merge', outcome: 'started', occurredAt: '2026-12-20T10:34:20.000Z', durationMs: null, simulated: false, detail: 'Post-merge started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 10, step: 'post-merge', outcome: 'succeeded', occurredAt: '2026-12-20T10:35:20.000Z', durationMs: 60_000, simulated: false, detail: 'Post-merge done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 11, step: 'close', outcome: 'started', occurredAt: '2026-12-20T10:35:20.000Z', durationMs: null, simulated: false, detail: 'Close started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 11, step: 'close', outcome: 'succeeded', occurredAt: '2026-12-20T10:35:30.000Z', durationMs: 10_000, simulated: false, detail: 'Close done' },
    ],
    triageDecisions: [
      {
        decisionPoint: 'triage',
        outcome: {
          workType: 'feature',
          risk: { isRisky: false, label: null, requiresPlanApproval: false, requiresTestWriter: false },
          executionMode: { mode: 'native', provisional: true },
          routing: { requestedTier: 'mid', tier: 'mid', effort: 'medium', model: 'claude-sonnet-4-5', provider: 'anthropic' },
        },
      },
      {
        decisionPoint: 'execution-mode-reassessment',
        outcome: {
          executionMode: { mode: 'native', provisional: false },
        },
      },
    ],
    budgetReservations: [
      {
        reservationId: 'res-plan',
        jiraKey,
        run,
        stepNumber: 4,
        step: 'plan',
        actualCostMicros: 150_000,
        status: 'settled',
        terminalOutcome: 'succeeded',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: 10_000,
        outputTokens: 2_000,
      },
      {
        reservationId: 'res-implement',
        jiraKey,
        run,
        stepNumber: 5,
        step: 'implement',
        actualCostMicros: 600_000,
        status: 'settled',
        terminalOutcome: 'succeeded',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: 40_000,
        outputTokens: 12_000,
      },
      {
        reservationId: 'res-review',
        jiraKey,
        run,
        stepNumber: 7,
        step: 'independent-review',
        actualCostMicros: 250_000,
        status: 'settled',
        terminalOutcome: 'succeeded',
        provider: 'openai',
        model: 'gpt-5.1-codex',
        inputTokens: 25_000,
        outputTokens: 5_000,
      },
    ],
    routingSessions: [
      { sessionId: 'sess-plan', jiraKey, run, stepNumber: 4, role: 'planner', attemptNumber: 1, round: 1, tier: 'mid', effort: 'medium', model: 'claude-sonnet-4-5', provider: 'anthropic', status: 'completed' },
      { sessionId: 'sess-impl-1', jiraKey, run, stepNumber: 5, role: 'implementer', attemptNumber: 1, round: 1, tier: 'mid', effort: 'medium', model: 'claude-sonnet-4-5', provider: 'anthropic', status: 'completed' },
      { sessionId: 'sess-impl-2', jiraKey, run, stepNumber: 6, role: 'implementer', attemptNumber: 2, round: 2, tier: 'mid', effort: 'high', model: 'claude-sonnet-4-5', provider: 'anthropic', status: 'completed' },
      { sessionId: 'sess-rev-1', jiraKey, run, stepNumber: 7, role: 'reviewer', attemptNumber: 1, round: 1, tier: 'mid', effort: 'medium', model: 'gpt-5.1-codex', provider: 'openai', status: 'completed' },
    ],
    routingInterventions: [],
    implementation: {
      status: 'succeeded',
      pullRequest: {
        number: 42,
        url: 'https://github.com/example/alpha/pull/42',
        title: `${jiraKey}: Add reporting`,
        branch: `erwin/${jiraKey.toLowerCase()}-run-${run}`,
        headSha: revisedHeadSha,
        repository: 'example/alpha',
        changedFiles: ['src/report.ts', 'test/report.test.mjs'],
        linesAdded: 180,
        linesDeleted: 25,
      },
      // Must NOT double count with step 5 budget reservation!
      modelUsage: {
        inputTokens: 40_000,
        outputTokens: 12_000,
        costMicros: 600_000,
        model: 'claude-sonnet-4-5',
        provider: 'anthropic',
      },
    },
    verification: {
      status: 'verified',
      currentRound: 2,
      rounds: [
        {
          round: 1,
          assessment: {
            headSha: prHeadSha,
            status: 'failed',
            failures: [{ name: 'unit-tests', kind: 'tests', cause: 'check-failed', detail: 'Assertion mismatch' }],
          },
        },
        {
          round: 2,
          assessment: {
            headSha: revisedHeadSha,
            status: 'passed',
            failures: [],
          },
        },
      ],
      supervisorEscalation: null,
    },
    independentReview: {
      status: 'approved',
      currentRound: 2,
      reviewerProvider: 'openai',
      reviewerTier: 'mid',
      rounds: [
        {
          round: 1,
          implementationTier: 'mid',
          reviewerTier: 'mid',
          review: {
            status: 'rejected',
            findings: [
              { severity: 'major', location: { path: 'src/report.ts', line: 42 }, detail: 'Missing dedup guard' },
              { severity: 'minor', location: { path: 'src/report.ts', line: 88 }, detail: 'Rename helper' },
            ],
          },
          correction: { status: 'corrected', headSha: revisedHeadSha, tier: 'top' },
        },
        {
          round: 2,
          implementationTier: 'top',
          reviewerTier: 'mid',
          review: {
            status: 'approved',
            findings: [
              { severity: 'note', location: { path: 'src/report.ts', line: 10 }, detail: 'Clean structure' },
            ],
          },
          correction: null,
        },
      ],
      supervisorEscalation: null,
    },
    prApproval: {
      status: 'approved',
      currentRound: 2,
      rounds: [
        {
          round: 1,
          revision: prHeadSha,
          requestedAt: '2026-12-20T10:23:20.000Z',
          status: 'rejected',
          decision: { actor: 'U_SUPERVISOR', action: 'reject', reason: 'Add edge case test', decidedAt: '2026-12-20T10:28:20.000Z' },
        },
        {
          round: 2,
          revision: revisedHeadSha,
          requestedAt: '2026-12-20T10:29:20.000Z',
          status: 'approved',
          decision: { actor: 'U_SUPERVISOR', action: 'approve', reason: null, decidedAt: '2026-12-20T10:33:20.000Z' },
        },
      ],
    },
    humanDecisionRequests: [
      // Overlaps with prApproval round 1 and 2 — must NOT double count human wait or rejections!
      { gate: 'pr-approval', revision: prHeadSha, decisionRound: 1, requestedAt: '2026-12-20T10:23:20.000Z' },
      { gate: 'pr-approval', revision: revisedHeadSha, decisionRound: 2, requestedAt: '2026-12-20T10:29:20.000Z' },
    ],
    humanDecisions: [
      { gate: 'pr-approval', revision: prHeadSha, decisionRound: 1, actor: 'U_SUPERVISOR', action: 'reject', reason: 'Add edge case test', decidedAt: '2026-12-20T10:28:20.000Z' },
      { gate: 'pr-approval', revision: revisedHeadSha, decisionRound: 2, actor: 'U_SUPERVISOR', action: 'approve', reason: null, decidedAt: '2026-12-20T10:33:20.000Z' },
    ],
    budgetDecisions: [],
    postMerge: {
      status: 'closed',
      mergeEvent: {
        eventId: 'merge-evt-1',
        repository: 'example/alpha',
        pullRequest: {
          number: 42,
          url: 'https://github.com/example/alpha/pull/42',
          title: `${jiraKey}: Add reporting`,
          branch: `erwin/${jiraKey.toLowerCase()}-run-${run}`,
          headSha: revisedHeadSha,
        },
        mergedRevision: revisedHeadSha,
        mergeCommitSha: 'c'.repeat(40),
        mergedAt: '2026-12-20T10:34:20.000Z',
        observedAt: '2026-12-20T10:34:21.000Z',
      },
      metrics: {
        changedFiles: ['src/report.ts', 'test/report.test.mjs'],
        outcome: 'merged',
      },
    },
    cancellation: null,
    memoryProposals: [
      { proposalFingerprint: 'f'.repeat(64), proposalKind: 'memory', category: 'review-finding' },
      // Duplicate fingerprint — must NOT double count
      { proposalFingerprint: 'f'.repeat(64), proposalKind: 'memory', category: 'review-finding' },
      { proposalFingerprint: 'e'.repeat(64), proposalKind: 'skill', category: 'observed-error' },
    ],
    skillInvocations: [
      { idempotencyKey: 'sk-1', jiraKey, run, projectKey: 'ALPHA', stepNumber: 5, step: 'implement', role: 'implementer', skillName: 'test-driven-development', model: 'claude-sonnet-4-5', provider: 'anthropic', occurredAt: '2026-12-20T10:04:00.000Z' },
      // Duplicate idempotencyKey — must NOT double count
      { idempotencyKey: 'sk-1', jiraKey, run, projectKey: 'ALPHA', stepNumber: 5, step: 'implement', role: 'implementer', skillName: 'test-driven-development', model: 'claude-sonnet-4-5', provider: 'anthropic', occurredAt: '2026-12-20T10:04:00.000Z' },
      { idempotencyKey: 'sk-2', jiraKey, run, projectKey: 'ALPHA', stepNumber: 5, step: 'implement', role: 'implementer', skillName: 'verification-before-completion', model: 'claude-sonnet-4-5', provider: 'anthropic', occurredAt: '2026-12-20T10:12:00.000Z' },
      { idempotencyKey: 'sk-3', jiraKey, run, projectKey: 'ALPHA', stepNumber: 7, step: 'independent-review', role: 'reviewer', skillName: 'code-review', model: 'gpt-5.1-codex', provider: 'openai', occurredAt: '2026-12-20T10:19:00.000Z' },
    ],
    ...overrides,
  };
}

test('buildRunReport covers all Task statistics and PR report fields for a successful Run without double counting', () => {
  const evidence = makeSuccessfulRunEvidence();
  const report = buildRunReport(evidence);

  // Task statistics fields from brief §8.3
  assert.equal(report.taskStatistics.jiraKey, 'ALPHA-101');
  assert.equal(report.taskStatistics.run, 1);
  assert.equal(report.taskStatistics.project, 'ALPHA');
  assert.equal(report.taskStatistics.type, 'feature');
  assert.equal(report.taskStatistics.risk, false);
  assert.equal(report.taskStatistics.mode, 'native');
  assert.equal(report.taskStatistics.tier, 'mid');
  assert.equal(report.taskStatistics.model, 'claude-sonnet-4-5');
  assert.equal(report.taskStatistics.effort, 'medium');
  assert.equal(report.taskStatistics.start, '2026-12-20T10:01:00.000Z');
  assert.equal(report.taskStatistics.end, '2026-12-20T10:35:30.000Z');
  assert.equal(report.taskStatistics.durationMs, 2_070_000);
  assert.deepEqual(report.taskStatistics.tokens, {
    inputTokens: 75_000,
    outputTokens: 19_000,
    totalTokens: 94_000,
  });
  assert.equal(report.taskStatistics.costMicros, 1_000_000);
  assert.equal(report.taskStatistics.retries, 3); // 1 CI correction + 1 review correction + 1 human rejection rework
  assert.equal(report.taskStatistics.reviewRounds, 2);
  assert.equal(report.taskStatistics.ciPassedFirstTime, false);
  assert.equal(report.taskStatistics.humanInterventions, 2); // 1 reject + 1 approve (deduplicated)
  assert.equal(report.taskStatistics.outcome, 'merged');
  assert.equal(report.taskStatistics.failureCategory, null);
  assert.equal(report.taskStatistics.memoryProposals, 2); // deduplicated from 3 rows

  // PR report fields from brief §8.3
  assert.equal(report.prReport.pullRequest?.number, 42);
  assert.equal(report.prReport.pullRequest?.mergeCommitSha, 'c'.repeat(40));
  assert.equal(report.prReport.completionTimeMs, 2_070_000);
  assert.equal(report.prReport.leadTimeMs, 2_060_000); // 10:34:20 - 10:00:00
  assert.equal(report.prReport.humanWaitingTimeMs, 540_000); // 5m + 4m (deduplicated across tables)
  assert.equal(report.prReport.agentWorkingTimeMs, 1_530_000); // 2,070,000 - 540,000
  assert.equal(report.prReport.timePerStep.length, 10); // deduplicated step 1
  assert.equal(report.prReport.reviewRounds, 2);
  assert.equal(report.prReport.ciRuns, 2);
  assert.equal(report.prReport.ciFailures, 1);
  assert.deepEqual(report.prReport.rework, {
    totalRounds: 3,
    ciCorrectionRounds: 1,
    reviewCorrectionRounds: 1,
    humanRejectionRounds: 1,
  });
  assert.deepEqual(report.prReport.tokens, {
    inputTokens: 75_000,
    outputTokens: 19_000,
    totalTokens: 94_000,
  });
  assert.equal(report.prReport.costMicros, 1_000_000);
  assert.equal(report.prReport.modelEffortPerStep.length, 4);
  assert.equal(report.prReport.filesChanged, 2);
  assert.deepEqual(report.prReport.changedFiles, ['src/report.ts', 'test/report.test.mjs']);
  assert.deepEqual(report.prReport.linesChanged, { added: 180, deleted: 25, total: 205 });
  assert.deepEqual(report.prReport.reviewerFindingsBySeverity, {
    critical: 0,
    major: 1,
    minor: 1,
    note: 1,
    total: 3,
  });
  assert.equal(report.prReport.humanRejections.length, 1);
  assert.equal(report.prReport.humanRejections[0].reason, 'Add edge case test');
  assert.equal(report.prReport.escalations.length, 0);

  // Skill invocations counted without token attribution
  assert.equal(report.skillInvocations.length, 3);
  for (const skill of report.skillInvocations) {
    assert.equal('inputTokens' in skill, false);
    assert.equal('outputTokens' in skill, false);
    assert.equal('totalTokens' in skill, false);
    assert.equal('costMicros' in skill, false);
  }
  assert.equal(report.skillInvocations.find((s) => s.skillName === 'test-driven-development')?.invocationCount, 1);

  // Reconciliation
  assert.equal(report.reconciliation.reconciled, true);
  assert.deepEqual(report.reconciliation.discrepancies, []);
  const rechecked = reconcileRunReport(report, evidence);
  assert.equal(rechecked.reconciled, true);
});

test('buildRunReport reconciles a failed Run with CI exhaustion, escalation, and deterministic failure category', () => {
  const jiraKey = 'BETA-202';
  const run = 1;
  const workflowId = `lead/${jiraKey}/${run}`;
  const executionId = '22222222-2222-4222-8222-222222222222';

  const evidence = {
    jiraKey,
    run,
    workflowId,
    executionId,
    readyAt: '2026-12-21T08:00:00.000Z',
    leadEvents: [
      { jiraKey, run, workflowId, executionId, stepNumber: 1, step: 'intake', outcome: 'started', occurredAt: '2026-12-21T08:00:05.000Z', durationMs: null, simulated: false, detail: 'Started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-21T08:00:10.000Z', durationMs: 5_000, simulated: false, detail: 'Done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 5, step: 'implement', outcome: 'started', occurredAt: '2026-12-21T08:00:10.000Z', durationMs: null, simulated: false, detail: 'Implement started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 5, step: 'implement', outcome: 'succeeded', occurredAt: '2026-12-21T08:05:10.000Z', durationMs: 300_000, simulated: false, detail: 'Implement done' },
      { jiraKey, run, workflowId, executionId, stepNumber: 6, step: 'verify', outcome: 'started', occurredAt: '2026-12-21T08:05:10.000Z', durationMs: null, simulated: false, detail: 'Verify started' },
      { jiraKey, run, workflowId, executionId, stepNumber: 6, step: 'verify', outcome: 'failed', occurredAt: '2026-12-21T08:15:10.000Z', durationMs: 600_000, simulated: false, detail: 'CI failed after 3 rounds' },
    ],
    triageDecisions: [
      {
        decisionPoint: 'triage',
        outcome: {
          workType: 'bug',
          risk: { isRisky: true, label: 'risk:migration', requiresPlanApproval: true, requiresTestWriter: true },
          executionMode: { mode: 'subagent-driven', provisional: false },
          routing: { requestedTier: 'top', tier: 'top', effort: 'high', model: 'claude-opus-4-5', provider: 'anthropic' },
        },
      },
    ],
    budgetReservations: [
      {
        reservationId: 'res-beta-impl',
        jiraKey,
        run,
        stepNumber: 5,
        step: 'implement',
        actualCostMicros: 900_000,
        status: 'settled',
        terminalOutcome: 'succeeded',
        provider: 'anthropic',
        model: 'claude-opus-4-5',
        inputTokens: 50_000,
        outputTokens: 15_000,
      },
    ],
    routingSessions: [
      { sessionId: 'sess-beta-1', jiraKey, run, stepNumber: 5, role: 'implementer', attemptNumber: 1, round: 1, tier: 'top', effort: 'high', model: 'claude-opus-4-5', provider: 'anthropic', status: 'escalated-to-human' },
    ],
    routingInterventions: [
      { interventionId: 'int-1', stepNumber: 6, role: 'implementer', trigger: 'ci-failure', reason: 'loop-limit-reached', failureContext: '3 rounds failed', createdAt: '2026-12-21T08:15:05.000Z' },
    ],
    implementation: {
      status: 'succeeded',
      pullRequest: {
        number: 77,
        url: 'https://github.com/example/beta/pull/77',
        title: 'BETA-202: Fix migration',
        branch: 'erwin/beta-202-run-1',
        headSha: 'd'.repeat(40),
        repository: 'example/beta',
        changedFiles: ['db/010.sql'],
        linesAdded: 12,
        linesDeleted: 4,
      },
      modelUsage: {},
    },
    verification: {
      status: 'blocked',
      currentRound: 3,
      rounds: [
        { round: 1, assessment: { headSha: 'd'.repeat(40), status: 'failed', failures: [{ name: 'ci', kind: 'tests', cause: 'check-failed', detail: 'fail 1' }] } },
        { round: 2, assessment: { headSha: 'e'.repeat(40), status: 'failed', failures: [{ name: 'ci', kind: 'tests', cause: 'check-failed', detail: 'fail 2' }] } },
        { round: 3, assessment: { headSha: 'f'.repeat(40), status: 'failed', failures: [{ name: 'ci', kind: 'tests', cause: 'check-failed', detail: 'fail 3' }] } },
      ],
      supervisorEscalation: {
        reason: 'verification-limit',
        detail: 'Exceeded 3 CI verification rounds',
        surfacedAt: '2026-12-21T08:15:10.000Z',
      },
    },
    independentReview: null,
    prApproval: null,
    humanDecisionRequests: [],
    humanDecisions: [],
    budgetDecisions: [],
    postMerge: null,
    cancellation: null,
    memoryProposals: [],
    skillInvocations: [],
  };

  const report = buildRunReport(evidence);
  assert.equal(report.taskStatistics.outcome, 'failed');
  assert.equal(report.taskStatistics.failureCategory, 'deterministic');
  assert.equal(report.taskStatistics.risk, true);
  assert.equal(report.taskStatistics.riskLabel, 'risk:migration');
  assert.equal(report.taskStatistics.mode, 'subagent-driven');
  assert.equal(report.taskStatistics.ciPassedFirstTime, false);
  assert.equal(report.prReport.leadTimeMs, null);
  assert.equal(report.prReport.ciRuns, 3);
  assert.equal(report.prReport.ciFailures, 3);
  assert.equal(report.prReport.escalations.length, 2); // verification escalation + routing intervention
  assert.equal(report.reconciliation.reconciled, true);
  assert.deepEqual(report.reconciliation.discrepancies, []);
});

test('buildTaskReport reconciles a reopened Task across Run 1 (failed) and Run 2 (merged) without double counting', () => {
  const run1 = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'ALPHA-303',
    run: 1,
    executionId: '33333333-3333-4333-8333-333333333331',
    postMerge: null,
    leadEvents: [
      { jiraKey: 'ALPHA-303', run: 1, workflowId: 'lead/ALPHA-303/1', executionId: '33333333-3333-4333-8333-333333333331', stepNumber: 1, step: 'intake', outcome: 'started', occurredAt: '2026-12-20T09:00:00.000Z', durationMs: null, simulated: false, detail: 'Started' },
      { jiraKey: 'ALPHA-303', run: 1, workflowId: 'lead/ALPHA-303/1', executionId: '33333333-3333-4333-8333-333333333331', stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-20T09:00:10.000Z', durationMs: 10_000, simulated: false, detail: 'Done' },
      { jiraKey: 'ALPHA-303', run: 1, workflowId: 'lead/ALPHA-303/1', executionId: '33333333-3333-4333-8333-333333333331', stepNumber: 5, step: 'implement', outcome: 'started', occurredAt: '2026-12-20T09:00:10.000Z', durationMs: null, simulated: false, detail: 'Started' },
      { jiraKey: 'ALPHA-303', run: 1, workflowId: 'lead/ALPHA-303/1', executionId: '33333333-3333-4333-8333-333333333331', stepNumber: 5, step: 'implement', outcome: 'failed', occurredAt: '2026-12-20T09:05:10.000Z', durationMs: 300_000, simulated: false, detail: 'Budget ceiling reached' },
    ],
    budgetReservations: [
      { reservationId: 'res-r1', jiraKey: 'ALPHA-303', run: 1, stepNumber: 5, step: 'implement', actualCostMicros: 200_000, status: 'settled', terminalOutcome: 'failed', provider: 'anthropic', model: 'claude-sonnet-4-5', inputTokens: 12_000, outputTokens: 3_000 },
    ],
    routingSessions: [
      { sessionId: 'sess-r1', jiraKey: 'ALPHA-303', run: 1, stepNumber: 5, role: 'implementer', attemptNumber: 1, round: 1, tier: 'mid', effort: 'medium', model: 'claude-sonnet-4-5', provider: 'anthropic', status: 'completed' },
    ],
    verification: null,
    independentReview: null,
    prApproval: null,
    humanDecisionRequests: [],
    humanDecisions: [],
    memoryProposals: [],
    skillInvocations: [
      { idempotencyKey: 'sk-r1-1', jiraKey: 'ALPHA-303', run: 1, projectKey: 'ALPHA', stepNumber: 5, step: 'implement', role: 'implementer', skillName: 'test-driven-development', model: 'claude-sonnet-4-5', provider: 'anthropic', occurredAt: '2026-12-20T09:01:00.000Z' },
    ],
  }));

  const run2 = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'ALPHA-303',
    run: 2,
    executionId: '33333333-3333-4333-8333-333333333332',
  }));

  const taskReport = buildTaskReport([run2, run1]); // unsorted input must be sorted by run number
  assert.equal(taskReport.jiraKey, 'ALPHA-303');
  assert.equal(taskReport.project, 'ALPHA');
  assert.equal(taskReport.reopened, true);
  assert.equal(taskReport.runCount, 2);
  assert.deepEqual(taskReport.runs.map((r) => r.run), [1, 2]);
  assert.equal(taskReport.latestOutcome, 'merged');
  assert.equal(taskReport.totals.tokens.totalTokens, run1.taskStatistics.tokens.totalTokens + run2.taskStatistics.tokens.totalTokens);
  assert.equal(taskReport.totals.costMicros, run1.taskStatistics.costMicros + run2.taskStatistics.costMicros);
  assert.equal(taskReport.totals.ciRuns, run1.prReport.ciRuns + run2.prReport.ciRuns);
  assert.equal(taskReport.reconciliation.reconciled, true);
  assert.deepEqual(taskReport.reconciliation.discrepancies, []);
});

test('buildCrossProjectReport groups by project, role, step, model and provider and counts skills without token attribution', () => {
  const alphaRun = buildRunReport(makeSuccessfulRunEvidence({ jiraKey: 'ALPHA-101', run: 1 }));
  const betaRun = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'BETA-55',
    run: 1,
    executionId: '44444444-4444-4444-8444-444444444444',
    budgetReservations: [
      { reservationId: 'res-b-impl', jiraKey: 'BETA-55', run: 1, stepNumber: 5, step: 'implement', actualCostMicros: 400_000, status: 'settled', terminalOutcome: 'succeeded', provider: 'anthropic', model: 'claude-opus-4-5', inputTokens: 20_000, outputTokens: 8_000 },
    ],
    routingSessions: [
      { sessionId: 'sess-b-impl', jiraKey: 'BETA-55', run: 1, stepNumber: 5, role: 'implementer', attemptNumber: 1, round: 1, tier: 'top', effort: 'high', model: 'claude-opus-4-5', provider: 'anthropic', status: 'completed' },
    ],
    skillInvocations: [
      { idempotencyKey: 'sk-beta-1', jiraKey: 'BETA-55', run: 1, projectKey: 'BETA', stepNumber: 5, step: 'implement', role: 'implementer', skillName: 'test-driven-development', model: 'claude-opus-4-5', provider: 'anthropic', occurredAt: '2026-12-20T11:00:00.000Z' },
    ],
  }));

  const report = buildCrossProjectReport([alphaRun, betaRun]);
  assert.equal(report.taskStatistics.length, 2);
  assert.equal(report.prReports.length, 2);

  // Every grouping reconciles to the exact same totals
  const sumDimension = (groups, field) => groups.reduce((acc, g) => acc + g[field], 0);
  for (const dim of ['byProject', 'byRole', 'byStep', 'byModel', 'byProvider']) {
    assert.ok(report.groupings[dim].length > 0, `expected ${dim} to be populated`);
    assert.equal(sumDimension(report.groupings[dim], 'totalTokens'), report.totals.tokens.totalTokens, `${dim} totalTokens`);
    assert.equal(sumDimension(report.groupings[dim], 'costMicros'), report.totals.costMicros, `${dim} costMicros`);
    assert.equal(sumDimension(report.groupings[dim], 'durationMs'), report.totals.durationMs, `${dim} durationMs`);
  }

  assert.deepEqual(report.groupings.byProject.map((g) => g.key).sort(), ['ALPHA', 'BETA']);
  assert.ok(report.groupings.byProvider.some((g) => g.key === 'anthropic'));
  assert.ok(report.groupings.byProvider.some((g) => g.key === 'openai'));
  assert.ok(report.groupings.byModel.some((g) => g.key === 'claude-sonnet-4-5'));
  assert.ok(report.groupings.byModel.some((g) => g.key === 'claude-opus-4-5'));
  assert.ok(report.groupings.byModel.some((g) => g.key === 'gpt-5.1-codex'));

  // Skill invocations counted across projects without token attribution
  const tdd = report.skillInvocations.find((s) => s.skillName === 'test-driven-development');
  assert.equal(tdd?.invocationCount, 2);
  assert.equal(tdd?.runCount, 2);
  assert.deepEqual(tdd?.byProject, { ALPHA: 1, BETA: 1 });
  for (const skill of report.skillInvocations) {
    assert.equal('inputTokens' in skill, false);
    assert.equal('outputTokens' in skill, false);
    assert.equal('totalTokens' in skill, false);
    assert.equal('costMicros' in skill, false);
  }

  assert.equal(report.reconciliation.reconciled, true);
  assert.deepEqual(report.reconciliation.discrepancies, []);
});

test('inMemoryTaskPrReportStore records skill invocations idempotently without token fields', async () => {
  const store = inMemoryTaskPrReportStore();
  const first = await store.recordSkillInvocation({
    idempotencyKey: 'inv-1',
    jiraKey: 'ALPHA-101',
    run: 1,
    workflowId: 'lead/ALPHA-101/1',
    executionId: '11111111-1111-4111-8111-111111111111',
    stepNumber: 5,
    step: 'implement',
    role: 'implementer',
    skillName: 'test-driven-development',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
  });
  const duplicate = await store.recordSkillInvocation({
    idempotencyKey: 'inv-1',
    jiraKey: 'ALPHA-101',
    run: 1,
    workflowId: 'lead/ALPHA-101/1',
    executionId: '11111111-1111-4111-8111-111111111111',
    stepNumber: 5,
    step: 'implement',
    role: 'implementer',
    skillName: 'test-driven-development',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
  });
  assert.equal(first.status, 'recorded');
  assert.equal(duplicate.status, 'duplicate');
  const list = await store.listSkillInvocations({ jiraKey: 'ALPHA-101', run: 1 });
  assert.equal(list.length, 1);
  assert.equal(list[0].skillName, 'test-driven-development');
});

test('buildRunReport handles cancelled Run, rejected Run, and step-5 implementation.modelUsage fallback', () => {
  const cancelled = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-1',
    run: 1,
    postMerge: null,
    cancellation: { actor: 'U_SUPERVISOR', reason: 'Superseded', scope: 'run', requestedAt: '2026-12-20T10:10:00.000Z' },
  }));
  assert.equal(cancelled.taskStatistics.outcome, 'cancelled');
  assert.equal(cancelled.taskStatistics.failureCategory, 'cancelled');
  assert.equal(cancelled.reconciliation.reconciled, true);

  const fallback = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-2',
    run: 1,
    budgetReservations: [],
  }));
  assert.equal(fallback.taskStatistics.tokens.inputTokens, 40_000);
  assert.equal(fallback.taskStatistics.tokens.outputTokens, 12_000);
  assert.equal(fallback.taskStatistics.costMicros, 600_000);
  assert.deepEqual(fallback.reconciliation.trace.usageFallbackSteps, [5]);
  assert.equal(fallback.reconciliation.reconciled, true);

  const unmeasuredLines = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-3',
    run: 1,
    implementation: {
      mode: 'native',
      status: 'succeeded',
      pullRequest: {
        number: 55,
        url: 'https://github.com/example/gamma/pull/55',
        title: 'No diff counts',
        branch: 'erwin/gamma-3',
        headSha: 'f'.repeat(40),
        repository: 'example/gamma',
        changedFiles: ['src/only-files.ts'],
      },
      modelUsage: null,
    },
    postMerge: {
      status: 'closed',
      mergeEvent: {
        repository: 'example/gamma',
        mergedAt: '2026-12-20T10:30:00.000Z',
        mergeCommitSha: 'e'.repeat(40),
        pullRequest: {
          number: 55,
          url: 'https://github.com/example/gamma/pull/55',
          title: 'No diff counts',
          branch: 'erwin/gamma-3',
          headSha: 'f'.repeat(40),
        },
      },
      metrics: { changedFiles: ['src/only-files.ts'], outcome: 'merged' },
    },
  }));
  assert.equal(unmeasuredLines.prReport.filesChanged, 1);
  assert.deepEqual(unmeasuredLines.prReport.linesChanged, { added: null, deleted: null, total: null });

  const unmeasuredTokens = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-4',
    run: 1,
    budgetReservations: [
      {
        reservationId: 'res-plan-null',
        stepNumber: 4,
        step: 'plan',
        status: 'settled',
        actualCostMicros: 120_000,
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: null,
        outputTokens: null,
      },
      {
        reservationId: 'res-impl-null',
        stepNumber: 5,
        step: 'implement',
        status: 'settled',
        actualCostMicros: 550_000,
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: null,
        outputTokens: null,
      },
    ],
  }));
  // Step 5 falls back to implementation.modelUsage tokens while keeping reservation cost
  assert.equal(unmeasuredTokens.taskStatistics.tokens.inputTokens, 40_000);
  assert.equal(unmeasuredTokens.taskStatistics.tokens.outputTokens, 12_000);
  assert.equal(unmeasuredTokens.taskStatistics.costMicros, 670_000);
  assert.deepEqual(unmeasuredTokens.reconciliation.trace.unmeasuredTokenSteps, [4]);
  assert.equal(unmeasuredTokens.stepUsage.find((s) => s.stepNumber === 4).tokensMeasured, false);
  assert.equal(unmeasuredTokens.stepUsage.find((s) => s.stepNumber === 5).tokensMeasured, true);
  assert.equal(unmeasuredTokens.reconciliation.reconciled, true);

  // Active PR approval rework stays in-progress until step 8 records a terminal outcome
  const reworkInProgress = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-5',
    run: 1,
    postMerge: null,
    leadEvents: [
      { stepNumber: 1, step: 'intake', outcome: 'started', occurredAt: '2026-12-20T10:00:00.000Z', durationMs: null, detail: 'Started' },
      { stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-20T10:00:05.000Z', durationMs: 5_000, detail: 'Done' },
      { stepNumber: 8, step: 'human-approval', outcome: 'started', occurredAt: '2026-12-20T10:15:00.000Z', durationMs: null, detail: 'Awaiting approval' },
    ],
    prApproval: {
      status: 'rejected',
      currentRound: 1,
      approvedRevision: null,
      approvedBy: null,
      pullRequest: null,
      rounds: [
        {
          round: 1,
          revision: 'a'.repeat(40),
          requestedAt: '2026-12-20T10:15:00.000Z',
          status: 'rejected',
          decision: { actor: 'U_SUP', action: 'reject', reason: 'Add edge case test', decidedAt: '2026-12-20T10:20:00.000Z' },
        },
      ],
    },
    humanDecisionRequests: [
      { gate: 'pr-approval', revision: 'a'.repeat(40), decisionRound: 1, requestedAt: '2026-12-20T10:15:00.000Z' },
    ],
    humanDecisions: [
      { gate: 'pr-approval', revision: 'a'.repeat(40), decisionRound: 1, actor: 'U_SUP', action: 'reject', reason: 'Add edge case test', decidedAt: '2026-12-20T10:20:00.000Z' },
    ],
  }));
  assert.equal(reworkInProgress.taskStatistics.outcome, 'in-progress');
  assert.equal(reworkInProgress.prReport.humanRejections.length, 1);
  assert.equal(reworkInProgress.prReport.rework.humanRejectionRounds, 1);

  // Superseded review rounds from an earlier review cycle are preserved in totals
  const rereviewed = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-6',
    run: 1,
    independentReview: {
      status: 'approved',
      currentRound: 1,
      reviewerProvider: 'openai',
      reviewerTier: 'mid',
      rounds: [
        {
          round: 1,
          superseded: true,
          review: {
            status: 'changes-requested',
            reviewedHeadSha: '1'.repeat(40),
            findings: [{ severity: 'major', detail: 'Initial cycle issue' }],
          },
          correction: { status: 'corrected', headSha: '2'.repeat(40), tier: 'mid' },
        },
        {
          round: 1,
          superseded: false,
          review: {
            status: 'approved',
            reviewedHeadSha: '3'.repeat(40),
            findings: [{ severity: 'note', detail: 'Looks good after re-review' }],
          },
          correction: null,
        },
      ],
    },
  }));
  assert.equal(rereviewed.prReport.reviewRounds, 2);
  assert.equal(rereviewed.prReport.rework.reviewCorrectionRounds, 1);
  assert.equal(rereviewed.prReport.reviewerFindingsBySeverity.major, 1);
  assert.equal(rereviewed.prReport.reviewerFindingsBySeverity.note, 1);
  assert.equal(rereviewed.prReport.reviewerFindingsBySeverity.total, 2);

  // Merged PR with failed post-merge deployment still reports leadTimeMs
  const failedDeploy = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-7',
    run: 1,
    readyAt: '2026-12-20T09:50:00.000Z',
    postMerge: {
      status: 'failed',
      mergeEvent: {
        repository: 'example/gamma',
        mergedAt: '2026-12-20T10:20:00.000Z',
        mergeCommitSha: '9'.repeat(40),
        pullRequest: {
          number: 77,
          url: 'https://github.com/example/gamma/pull/77',
          title: 'Deploy failed',
          branch: 'erwin/gamma-7',
          headSha: '8'.repeat(40),
        },
      },
      metrics: { changedFiles: ['src/deploy.ts'], outcome: 'failed' },
    },
  }));
  assert.equal(failedDeploy.taskStatistics.outcome, 'failed');
  assert.equal(failedDeploy.prReport.leadTimeMs, 1_800_000);

  // Budget refusal escalation uses the recorded step_number rather than hardcoding implement
  const budgetRefused = buildRunReport(makeSuccessfulRunEvidence({
    jiraKey: 'GAMMA-8',
    run: 1,
    postMerge: null,
    leadEvents: [
      { stepNumber: 7, step: 'independent-review', outcome: 'started', occurredAt: '2026-12-20T10:10:00.000Z', durationMs: null, detail: 'Started' },
      { stepNumber: 7, step: 'independent-review', outcome: 'failed', occurredAt: '2026-12-20T10:12:00.000Z', durationMs: 120_000, detail: 'Budget ceiling reached' },
    ],
    budgetDecisions: [
      { decisionId: 'dec-7', stepNumber: 7, action: 'refuse-increase', actor: 'U_SUP', reason: 'Too expensive', decidedAt: '2026-12-20T10:12:00.000Z' },
    ],
  }));
  const budgetEsc = budgetRefused.prReport.escalations.find((e) => e.source === 'budget');
  assert.equal(budgetEsc.step, 'independent-review');
  assert.equal(budgetRefused.taskStatistics.failureCategory, 'budget');
});

test('registerTaskPrReportApi exposes Run, Task, and cross-project endpoints and rejects token fields on skill invocations', async () => {
  const store = inMemoryTaskPrReportStore([makeSuccessfulRunEvidence({ jiraKey: 'ALPHA-500', run: 1 })]);
  const app = Fastify();
  await app.register(registerTaskPrReportApi, { store });

  const runRes = await app.inject({ method: 'GET', url: '/reports/runs/ALPHA-500/1' });
  assert.equal(runRes.statusCode, 200);
  const runBody = runRes.json();
  assert.equal(runBody.taskStatistics.outcome, 'merged');
  assert.equal(runBody.reconciliation.reconciled, true);

  const taskRes = await app.inject({ method: 'GET', url: '/reports/tasks/ALPHA-500' });
  assert.equal(taskRes.statusCode, 200);
  assert.equal(taskRes.json().reopened, false);

  const outcomesRes = await app.inject({ method: 'GET', url: '/reports/outcomes?project=ALPHA&outcome=merged' });
  assert.equal(outcomesRes.statusCode, 200);
  assert.equal(outcomesRes.json().totals.runCount, 1);

  // Rejects token attribution on skill invocation recording
  const badSkillRes = await app.inject({
    method: 'POST',
    url: '/runs/ALPHA-500/1/skill-invocations',
    payload: {
      idempotencyKey: 'bad-1',
      stepNumber: 5,
      step: 'implement',
      role: 'implementer',
      skillName: 'test-driven-development',
      inputTokens: 1000,
    },
  });
  assert.equal(badSkillRes.statusCode, 400);
  for (const [idempotencyKey, skillName] of [
    ['role-skill:v1:fake', 'other'], ['untrusted-key', 'implementer-red@1.0.0'],
  ]) {
    const forged = await app.inject({ method: 'POST', url: '/runs/ALPHA-500/1/skill-invocations',
      payload: { idempotencyKey, stepNumber: 5, step: 'implement', role: 'implementer', skillName } });
    assert.equal(forged.statusCode, 400);
  }


  const okSkillRes = await app.inject({
    method: 'POST',
    url: '/runs/ALPHA-500/1/skill-invocations',
    payload: {
      idempotencyKey: 'api-sk-1',
      stepNumber: 5,
      step: 'implement',
      role: 'implementer',
      skillName: 'systematic-debugging',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
    },
  });
  assert.equal(okSkillRes.statusCode, 201);

  const dupSkillRes = await app.inject({
    method: 'POST',
    url: '/runs/ALPHA-500/1/skill-invocations',
    payload: {
      idempotencyKey: 'api-sk-1',
      stepNumber: 5,
      step: 'implement',
      role: 'implementer',
      skillName: 'systematic-debugging',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
    },
  });
  assert.equal(dupSkillRes.statusCode, 200);
  assert.equal(dupSkillRes.json().status, 'duplicate');

  await app.close();
});
