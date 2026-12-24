import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRunReport } from '../dist/task-pr-report.js';
import { measuredCosts } from '../dist/role-scorecard-activities.js';
import {
  buildRoleScorecard,
  monthPeriod,
  normalizeDecisionOutcome,
  previousMonth,
  recommendRoleChanges,
  summarizeStage1Agreement,
} from '../dist/role-scorecard.js';

const month = '2026-11';

function runEvidence(jiraKey, options = {}) {
  const {
    run = 1,
    finishedAt = '2026-11-10T12:00:00.000Z',
    mergedAt = finishedAt,
    model = 'Sonnet',
    tier = 'mid',
    costMicros = 100,
    ciPassed = true,
    findings = [],
    escalated = false,
    sessions,
    simulated = false,
    closeOutcome = 'succeeded',
  } = options;
  const base = { jiraKey, run, workflowId: `lead/${jiraKey}/${run}`, executionId: '00000000-0000-4000-8000-000000000001' };
  const event = (stepNumber, step, outcome, occurredAt) => ({
    ...base, stepNumber, step, outcome, occurredAt, durationMs: 1, simulated, detail: '',
  });
  const failure = { headSha: 'a', status: 'failed', failures: [{ name: 'test' }] };
  const pass = { headSha: 'b', status: 'passed', failures: [] };
  return {
    ...base,
    leadEvents: [
      event(5, 'implement', 'started', '2026-11-01T00:00:00.000Z'),
      event(5, 'implement', 'succeeded', '2026-11-01T01:00:00.000Z'),
      event(11, 'close', closeOutcome, finishedAt),
    ],
    triageDecisions: [],
    budgetReservations: costMicros === null ? [] : [{
      ...base, reservationId: `${jiraKey}-5`, stepNumber: 5, step: 'implement', actualCostMicros: costMicros,
      status: 'settled', terminalOutcome: 'succeeded', provider: null, model: null, inputTokens: null, outputTokens: null,
    }],
    routingSessions: sessions ?? [{
      ...base, sessionId: `${jiraKey}-s1`, stepNumber: 5, role: 'implementer', attemptNumber: 1, round: 1,
      tier, effort: 'medium', model, provider: 'anthropic', status: 'completed',
    }],
    routingInterventions: escalated
      ? [{ interventionId: `${jiraKey}-i`, stepNumber: 5, role: 'implementer', trigger: 'top-tier-failed', reason: 'failed', createdAt: finishedAt }]
      : [],
    implementation: null,
    verification: {
      status: 'verified', currentRound: ciPassed ? 1 : 2,
      rounds: ciPassed ? [{ round: 1, assessment: pass }] : [{ round: 1, assessment: failure }, { round: 2, assessment: pass }],
    },
    independentReview: { status: 'approved', currentRound: 1, rounds: [{ round: 1, review: { status: 'approved', findings: findings.map((severity) => ({ severity })) } }] },
    prApproval: null,
    humanDecisionRequests: [], humanDecisions: [], budgetDecisions: [],
    postMerge: mergedAt ? {
      status: 'closed',
      mergeEvent: { pullRequest: { number: 1, url: `https://github.com/example/a/pull/${jiraKey}-${run}` }, mergedAt },
      metrics: null,
    } : null,
    cancellation: null, memoryProposals: [], skillInvocations: [],
  };
}

function record(evidence, pins = [], executedRoles = []) {
  const measured = evidence.budgetReservations[0]?.actualCostMicros;
  return {
    report: buildRunReport(evidence),
    executedRoles,
    measuredCosts: measured === undefined ? [] : [{ role: 'implementer', costMicros: measured }],
    sessions: evidence.routingSessions,
    pins,
    simulated: evidence.leadEvents.every((event) => event.simulated),
  };
}

function scorecard(records) {
  return buildRoleScorecard(month, records);
}

function row(result, role, model) {
  return result.rows.find((item) => item.role === role && item.model === model);
}

const decision = (role, agent, model, tier) => ({
  decisionKey: `${role}-${model}`, role, agent, model, tier, accountAlias: `${agent}@example.test`,
  modelProvider: agent === 'codex' ? 'openai' : 'anthropic', defaultRank: 1, execution: {},
});
const decisions = [
  decision('planner', 'claude-code', 'Opus', 'top'),
  decision('implementer', 'claude-code', 'Sonnet', 'mid'),
  decision('implementer', 'claude-code', 'Haiku', 'cheap'),
  decision('reviewer', 'codex', 'gpt-5.1-codex', 'top'),
];
const current = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((role) => {
  const { agent, model, accountAlias } = decisions.find((item) => item.role === role);
  return [role, { agent, model, accountAlias }];
}));

function runs(prefix, count, options) {
  return Array.from({ length: count }, (_, index) => record(runEvidence(`${prefix}-${index + 1}`, options)));
}

function implementerReview(records) {
  return recommendRoleChanges(scorecard(records).rows, current, decisions).find((item) => item.role === 'implementer');
}

test('month helpers use UTC calendar months and cross year boundaries', () => {
  assert.equal(previousMonth(new Date('2027-01-01T00:00:00.000Z')), '2026-12');
  assert.equal(previousMonth(new Date('2026-03-31T23:59:59.000Z')), '2026-02');
  assert.deepEqual(monthPeriod('2026-12'), { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
  assert.throws(() => monthPeriod('2026-13'), /YYYY-MM/);
});

test('scorecard compares cost per merged PR, first-pass CI, rework, severity and escalations by role, Tier and model', () => {
  const result = scorecard([
    record(runEvidence('A-1', { costMicros: 100 })),
    record(runEvidence('A-2', { costMicros: 300, ciPassed: false, findings: ['critical', 'minor'], escalated: true })),
    record(runEvidence('A-3', { costMicros: 200, mergedAt: null, closeOutcome: 'failed' })),
    record(runEvidence('B-1', { costMicros: 50, model: 'claude-haiku-4-5', tier: 'cheap' })),
  ]);
  const sonnet = row(result, 'implementer', 'Sonnet');
  assert.equal(sonnet.tier, 'mid');
  assert.equal(sonnet.runCount, 3);
  assert.equal(sonnet.mergedPullRequests, 2);
  assert.equal(sonnet.costMicros, 600);
  assert.equal(sonnet.costPerMergedPrMicros, 300);
  assert.deepEqual(sonnet.firstPassCi, { passed: 2, measured: 3, rate: 2 / 3 });
  assert.deepEqual(sonnet.rework, { totalRounds: 1, averagePerRun: 1 / 3 });
  assert.deepEqual(sonnet.findingsBySeverity, { critical: 1, major: 0, minor: 1, note: 0, total: 2 });
  assert.deepEqual(sonnet.escalations, { total: 1, averagePerRun: 1 / 3 });
  assert.equal(row(result, 'implementer', 'Haiku').costPerMergedPrMicros, 50);
  assert.equal(result.totals.runCount, 4);
  assert.equal(result.totals.mergedPullRequests, 3);
});

test('a Run counts only in the month it ended, and simulated or unfinished Runs are excluded', () => {
  const result = scorecard([
    record(runEvidence('A-1')),
    record(runEvidence('A-5', { mergedAt: '2026-11-30T23:59:59.000Z', finishedAt: '2026-12-01T00:10:00.000Z' })),
    record(runEvidence('A-2', { finishedAt: '2026-12-01T00:00:00.000Z' })),
    record(runEvidence('A-3', { simulated: true })),
    record(runEvidence('A-4', { mergedAt: null, closeOutcome: 'started' })),
  ]);
  assert.deepEqual(result.runs, ['A-1#1']);
  assert.equal(result.totals.excludedSimulatedRuns, 1);
});

test('unmeasured cost and CI are null instead of appearing free or perfect', () => {
  const evidence = runEvidence('A-1', { costMicros: null });
  evidence.verification = null;
  const sonnet = row(scorecard([record(evidence)]), 'implementer', 'Sonnet');
  assert.equal(sonnet.costMeasuredRuns, 0);
  assert.equal(sonnet.costPerMergedPrMicros, null);
  assert.equal(sonnet.firstPassCi.rate, null);
});

test('a merged Run still waiting to close counts later, in the month it ends', () => {
  const waiting = runEvidence('A-1', { mergedAt: '2026-11-30T10:00:00.000Z', finishedAt: '2026-11-30T11:00:00.000Z', closeOutcome: 'started' });
  assert.deepEqual(scorecard([record(waiting)]).runs, []);
  const closed = runEvidence('A-1', { mergedAt: '2026-11-30T10:00:00.000Z', finishedAt: '2026-12-02T11:00:00.000Z' });
  assert.deepEqual(scorecard([record(closed)]).runs, []);
  assert.deepEqual(buildRoleScorecard('2026-12', [record(closed)]).runs, ['A-1#1']);
});

test('settled budget estimates are not measured cost', () => {
  const estimated = { ...record(runEvidence('A-1', { costMicros: 100 })), measuredCosts: [] };
  const sonnet = row(scorecard([estimated]), 'implementer', 'Sonnet');
  assert.equal(sonnet.costMeasuredRuns, 0);
  assert.equal(sonnet.costPerMergedPrMicros, null);
});

test('a partly reported cost stays unmeasured instead of understating the role', () => {
  const costs = (evidence) => measuredCosts(evidence, buildRunReport(evidence));
  const priced = { usageUpdates: [{ costUsd: 0.5, currency: 'USD' }] };
  const unpriced = { usageUpdates: [{ usedTokens: 100 }] };
  const usage = (...sessions) => ({
    ...runEvidence('A-1', { sessions: [] }), budgetReservations: [],
    implementation: { status: 'succeeded', modelUsage: { status: 'recorded', costUsd: 0.5, currency: 'USD', sessions } },
  });
  assert.deepEqual(costs(usage({ sessionId: 'a', ...priced }, { sessionId: 'a', ...unpriced })), [{ role: 'implementer', costMicros: 500_000 }]);
  assert.deepEqual(costs(usage({ sessionId: 'a', ...priced }, { sessionId: 'b', ...unpriced })), []);

  const base = runEvidence('A-1', { costMicros: 100 });
  const reported = { ...base, budgetReservations: base.budgetReservations.map((item) => ({ ...item, inputTokens: 10, outputTokens: 1 })) };
  assert.deepEqual(costs(reported), [{ role: 'implementer', costMicros: 100 }]);
  const laterStep = { ...reported.routingSessions[0], sessionId: 'later', stepNumber: 6 };
  assert.deepEqual(costs({ ...reported, routingSessions: [...reported.routingSessions, laterStep] }), []);
});

test('a pinned role that no model executed is not credited to the pinned model', () => {
  const evidence = runEvidence('A-1', { sessions: [] });
  assert.deepEqual(scorecard([record(evidence, [{ role: 'implementer', model: 'Opus' }])]).rows, []);
});

test('an escalated Run stays attributed to the Tier and model that started the role', () => {
  const session = (sessionId, attemptNumber, tier, model) => ({
    sessionId, jiraKey: 'A-1', run: 1, stepNumber: 5, role: 'implementer', attemptNumber, round: attemptNumber,
    tier, effort: 'medium', model, provider: 'anthropic', status: 'completed',
  });
  const result = scorecard([record(runEvidence('A-1', {
    sessions: [session('s2', 2, 'top', 'Opus'), session('s1', 1, 'mid', 'Sonnet')],
  }))]);
  assert.equal(row(result, 'implementer', 'Opus'), undefined);
  assert.equal(row(result, 'implementer', 'Sonnet').modelEscalations, 1);
  assert.equal(row(result, 'implementer', 'Sonnet').costMicros, 100);
});

test('the pinned model is used when a role has no routing session', () => {
  const evidence = runEvidence('A-1', { sessions: [] });
  const result = scorecard([record(evidence, [{ role: 'implementer', model: 'Opus' }, { role: 'reviewer', model: 'gpt-5.1-codex' }], ['implementer'])]);
  assert.equal(row(result, 'implementer', 'Opus').tier, 'top');
  assert.equal(result.rows.some((item) => item.role === 'reviewer'), false);
});

test('a cheaper model without quality regression is recommended with its evidence', () => {
  const review = implementerReview([
    ...runs('S', 5, { costMicros: 1000 }),
    ...runs('H', 5, { costMicros: 400, model: 'Haiku', tier: 'cheap' }),
  ]);
  assert.equal(review.status, 'change-recommended');
  assert.deepEqual(review.proposed, { agent: 'claude-code', model: 'Haiku', accountAlias: 'claude-code@example.test' });
  assert.equal(review.evidence.current.costPerMergedPrMicros, 1000);
  assert.equal(review.evidence.proposed.costPerMergedPrMicros, 400);
});

test('too little evidence, any quality regression, or a small saving keeps the current assignment', () => {
  const sonnet = runs('S', 5, { costMicros: 1000 });
  const haiku = (count, options) => runs('H', count, { costMicros: 400, model: 'Haiku', tier: 'cheap', ...options });
  assert.equal(implementerReview([...sonnet, ...haiku(4)]).status, 'insufficient-evidence');
  assert.equal(implementerReview([...sonnet, ...haiku(5, { costMicros: null })]).status, 'insufficient-evidence');
  for (const regression of [{ ciPassed: false }, { findings: ['major'] }, { escalated: true }, { costMicros: 950 }]) {
    assert.equal(implementerReview([...sonnet, ...haiku(5, regression)]).status, 'keep-current', JSON.stringify(regression));
  }
});

test('a cheaper model that needs more model escalations is not recommended', () => {
  const session = (attemptNumber, tier, model) => ({
    sessionId: `s${attemptNumber}`, stepNumber: 5, role: 'implementer', attemptNumber, round: 1,
    tier, effort: 'medium', model, provider: 'anthropic', status: 'completed',
  });
  const review = implementerReview([
    ...runs('S', 5, { costMicros: 1000 }),
    ...runs('H', 5, { costMicros: 400, sessions: [session(1, 'cheap', 'Haiku'), session(2, 'mid', 'Sonnet')] }),
  ]);
  assert.equal(review.status, 'keep-current');
});

test('a material first-pass CI improvement at comparable cost is recommended', () => {
  const review = implementerReview([
    ...runs('S', 5, { costMicros: 1000, ciPassed: false }),
    ...runs('H', 5, { costMicros: 1050, model: 'Haiku', tier: 'cheap' }),
  ]);
  assert.equal(review.status, 'change-recommended');
});

test('models outside the executable decision table are never recommended', () => {
  const records = [
    ...runs('S', 5, { costMicros: 1000 }),
    ...runs('O', 5, { costMicros: 10, model: 'Unlisted', tier: 'cheap' }),
  ];
  assert.notEqual(implementerReview(records).status, 'change-recommended');
});

test('agreement covers every Stage 1 decision point and distinguishes missing comparison data', () => {
  const comparison = (decisionPoint, agreed) => ({ decisionPoint, evaluator: 'jev', evaluatorVersion: '1', agreed });
  const points = summarizeStage1Agreement([
    ...Array.from({ length: 9 }, () => comparison('tier-routing', true)),
    comparison('tier-routing', false),
    comparison('clarity-gate', false),
  ]);
  assert.deepEqual(points.map((item) => item.decisionPoint), [
    'risk-classification', 'clarity-gate', 'execution-mode', 'tier-routing', 'execution-mode-reassessment',
  ]);
  assert.deepEqual(points.find((item) => item.decisionPoint === 'risk-classification'), {
    decisionPoint: 'risk-classification', status: 'no-comparison-data', evaluators: [],
  });
  assert.deepEqual(points.find((item) => item.decisionPoint === 'tier-routing').evaluators, [{
    evaluator: 'jev', evaluatorVersion: '1', compared: 10, agreed: 9, agreementRate: 0.9, meetsThreshold: true,
  }]);
  assert.equal(points.find((item) => item.decisionPoint === 'clarity-gate').evaluators[0].agreementRate, 0);
});

test('comparison outcomes must match the exact shape of their decision point', () => {
  assert.deepEqual(normalizeDecisionOutcome('tier-routing', { tier: 'mid', effort: 'low', model: 'Sonnet' }), { tier: 'mid', effort: 'low', model: 'Sonnet' });
  assert.equal(normalizeDecisionOutcome('tier-routing', { tier: 'mid' }), null);
  assert.equal(normalizeDecisionOutcome('risk-classification', { isRisky: 'no' }), null);
  assert.equal(normalizeDecisionOutcome('execution-mode', { mode: 'native', extra: true }), null);
});
