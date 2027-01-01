import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('queue fixtures use fixed synthetic data and time for reproducible captures', async () => {
  const { fixtureQueue, fixtureNow } = await import('../dist/dashboard-ui-contract.js');
  const queue = fixtureQueue('queue');
  assert.equal(fixtureNow, '2026-12-16T12:00:00.000Z');
  assert.equal(queue.generatedAt, fixtureNow);
  assert.deepEqual(queue.projects, ['ALPHA', 'BETA']);
  assert.equal(queue.items.length, 2);
  assert.deepEqual(queue.items.map((item) => item.gate), ['pr-approval', 'plan-approval']);
  assert.equal(queue.items[0].waitingMs, 3 * 60 * 60 * 1000);
  assert.equal(queue.items[1].waitingMs, 90 * 60 * 1000);
  assert.equal(fixtureQueue('empty').items.length, 0);
});

test('task detail fixture carries plan PR CI and independent review evidence', async () => {
  const { fixtureTaskDetail } = await import('../dist/dashboard-ui-contract.js');
  const detail = fixtureTaskDetail('BETA-42', 2);
  assert.equal(detail.status, 'Awaiting Human');
  assert.equal(detail.pendingDecision.gate, 'pr-approval');
  assert.equal(detail.plan.planSha256.length, 64);
  assert.equal(detail.prApproval.target.number, 73);
  assert.equal(detail.prApproval.rounds[0].evidence.ci.status, 'verified');
  assert.equal(detail.prApproval.rounds[0].evidence.independentReview.status, 'approved');
  assert.equal(detail.timeline.at(-1).step, 'human-approval');
});

test('decision validation requires a visible rejection reason before submit', async () => {
  const { validateDecisionInput } = await import('../dist/dashboard-ui-contract.js');
  assert.equal(validateDecisionInput({ action: 'approve', reason: '' }), null);
  assert.equal(validateDecisionInput({ action: 'reject', reason: '  ' }), 'A rejection reason is required.');
  assert.equal(validateDecisionInput({ action: 'reject', reason: 'Needs correction' }), null);
});

test('decision outcome messages make duplicate and stale Slack answers explicit', async () => {
  const { decisionOutcomeMessage } = await import('../dist/dashboard-ui-contract.js');
  const current = { actor: 'U123456', action: 'reject', reason: 'Already rejected in Slack', decidedAt: '2026-12-16T11:00:00.000Z' };
  assert.match(decisionOutcomeMessage({ status: 'duplicate', current }), /already recorded/i);
  assert.match(decisionOutcomeMessage({ status: 'duplicate', current }), /U123456/);
  assert.match(decisionOutcomeMessage({ status: 'stale', current }), /stale/i);
  assert.match(decisionOutcomeMessage({ status: 'accepted', current }), /recorded/i);
});

test('fixture modes cover loading empty error and stale states', async () => {
  const { fixtureModeCopy } = await import('../dist/dashboard-ui-contract.js');
  assert.equal(fixtureModeCopy.loading.title, 'Loading dashboard data');
  assert.equal(fixtureModeCopy.empty.title, 'No decisions waiting');
  assert.equal(fixtureModeCopy.error.title, 'Dashboard data unavailable');
  assert.match(fixtureModeCopy.stale.title, /already recorded|stale/i);
});

test('theme tokens define color, type, spacing and radii and stay in sync with tokens.css', async () => {
  const { dashboardThemeTokens, TASK_STATUSES } = await import('../dist/dashboard-baseline.js');
  assert.deepEqual(Object.keys(dashboardThemeTokens), ['color', 'type', 'spacing', 'radii']);
  const tokensCss = readFileSync('dashboard/src/theme/tokens.css', 'utf8');
  const stylesCss = readFileSync('dashboard/src/styles.css', 'utf8');
  assert.match(stylesCss, /@import\s+['"]\.\/theme\/tokens\.css['"];/);

  for (const [groupName, group] of Object.entries(dashboardThemeTokens)) {
    const entries = Object.entries(group);
    assert.ok(entries.length >= 3, `${groupName} exposes at least 3 tokens`);
    for (const [name, token] of entries) {
      assert.match(token.cssVar, /^--[a-z0-9-]+$/, `${groupName}.${name} uses a CSS custom property`);
      assert.ok(token.value.length > 0, `${groupName}.${name} has a non-empty value`);
      const escapedVar = token.cssVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = tokensCss.match(new RegExp(`${escapedVar}\\s*:\\s*([^;]+);`));
      assert.ok(match, `${token.cssVar} is defined in dashboard/src/theme/tokens.css`);
      assert.equal(match[1].trim(), token.value, `${token.cssVar} matches dashboardThemeTokens.${groupName}.${name}`);
    }
  }

  assert.deepEqual(TASK_STATUSES, [
    'Ready',
    'In Progress',
    'Awaiting Human',
    'Waiting',
    'Blocked',
    'Failed',
    'Done',
    'Cancelled',
  ]);
});

test('baseline manifest accepts either a completed AI Studio adaptation or an explicitly skipped adaptation', async () => {
  const { validateBaselineManifest } = await import('../dist/dashboard-baseline.js');
  const base = {
    version: 1,
    fixtureNow: '2026-12-16T12:00:00.000Z',
    tokens: {
      stylesheet: 'dashboard/src/theme/tokens.css',
      module: 'src/dashboard-baseline.ts',
      groups: ['color', 'type', 'spacing', 'radii'],
    },
    components: {
      module: 'dashboard/src/components.tsx',
      navigation: ['Shell', 'Navigation'],
      tables: ['DataTable'],
      statusLabels: ['StatusLabel', 'Badge', 'GateBadge'],
      approvalDialogs: ['ApprovalDialog', 'OutcomeNotice'],
    },
    screens: [
      { file: 'queue-desktop.png', route: '?fixture=queue', width: 1440, height: 1000, sha256: 'a'.repeat(64) },
      { file: 'task-detail-desktop.png', route: 'tasks/BETA-42/2?fixture=pr', width: 1440, height: 1000, sha256: 'b'.repeat(64) },
    ],
    baselineReview: {
      reviewedBy: 'developer',
      reason: 'Published Classic Dashboard baseline after issue #19 adaptation',
      updatedAt: '2026-12-25T12:00:00.000Z',
    },
  };

  const completed = validateBaselineManifest({
    ...base,
    source: {
      selectedCandidate: 'ai-studio',
      adaptationStatus: 'completed',
      comparisonIssue: 18,
      adaptationIssue: 19,
      referencePath: 'docs/dashboard/ai-studio-reference',
      designName: 'AI Studio Classic Dashboard (dark, sky)',
    },
  });
  assert.deepEqual(completed, { valid: true, errors: [] });

  const skipped = validateBaselineManifest({
    ...base,
    source: {
      selectedCandidate: 'working-ui',
      adaptationStatus: 'skipped',
      comparisonIssue: 18,
      adaptationIssue: 19,
      skipReason: 'Developer selected the working UI in issue #18 and skipped AI Studio adaptation.',
      designName: 'Working UI baseline',
    },
  });
  assert.deepEqual(skipped, { valid: true, errors: [] });

  const invalidSkipped = validateBaselineManifest({
    ...base,
    source: {
      selectedCandidate: 'working-ui',
      adaptationStatus: 'skipped',
      comparisonIssue: 18,
      adaptationIssue: 19,
      skipReason: '   ',
      designName: 'Working UI baseline',
    },
  });
  assert.equal(invalidSkipped.valid, false);
  assert.ok(invalidSkipped.errors.some((error) => /skipReason/i.test(error)));

  const invalidAiStudio = validateBaselineManifest({
    ...base,
    source: {
      selectedCandidate: 'ai-studio',
      adaptationStatus: 'skipped',
      comparisonIssue: 18,
      adaptationIssue: 19,
      designName: 'AI Studio',
    },
  });
  assert.equal(invalidAiStudio.valid, false);

  const missingReview = validateBaselineManifest({
    ...base,
    source: {
      selectedCandidate: 'ai-studio',
      adaptationStatus: 'completed',
      comparisonIssue: 18,
      adaptationIssue: 19,
      referencePath: 'docs/dashboard/ai-studio-reference',
      designName: 'AI Studio Classic Dashboard (dark, sky)',
    },
    baselineReview: { reviewedBy: '', reason: '', updatedAt: 'not-a-date' },
  });
  assert.equal(missingReview.valid, false);
  assert.ok(missingReview.errors.some((error) => /baselineReview/i.test(error)));
});

test('agents and subscriptions fixtures use fixed synthetic data and time for reproducible captures', async () => {
  const {
    fixtureAgentsSettings,
    agentsSettingsModeCopy,
    agentsEffectiveTimingCopy,
  } = await import('../dist/dashboard-agents-contract.js');
  const { fixtureNow } = await import('../dist/dashboard-ui-contract.js');

  const populated = fixtureAgentsSettings('settings');
  assert.equal(populated.generatedAt, fixtureNow);
  assert.equal(populated.accounts.length, 3);
  assert.equal(populated.accounts.filter((account) => account.connectionState === 'available').length, 2);
  assert.equal(populated.accounts.filter((account) => account.connectionState === 'disconnected').length, 1);
  assert.equal(populated.decisionTable.setupRequired, false);
  assert.equal(populated.effective.assignments.planner.source, 'default');
  assert.equal(populated.effective.assignments.implementer.source, 'project');
  assert.equal(populated.effective.assignments.reviewer.source, 'default');
  assert.equal(populated.effective.validation.status, 'valid');
  assert.equal(populated.changes.length, 2);
  assert.match(populated.changes[0].pullRequest.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/);

  const empty = fixtureAgentsSettings('empty');
  assert.equal(empty.accounts.length, 0);
  assert.equal(empty.decisionTable.setupRequired, true);
  assert.equal(empty.decisionTable.setup.missingDefaults.length, 3);
  assert.equal(empty.changes.length, 0);

  const stale = fixtureAgentsSettings('stale');
  assert.ok(stale.staleNotice);
  assert.match(stale.staleNotice.title, /stale|changed/i);

  assert.match(agentsSettingsModeCopy.loading.title, /loading/i);
  assert.match(agentsSettingsModeCopy.empty.title, /no subscription/i);
  assert.match(agentsSettingsModeCopy.error.title, /unavailable/i);
  assert.match(agentsEffectiveTimingCopy.disconnect, /immediately/i);
  assert.match(agentsEffectiveTimingCopy.routingChange, /new(?:ly started)? Runs/i);
});

test('countAffectedPinnedRuns counts distinct pinned Runs across role references', async () => {
  const { countAffectedPinnedRuns } = await import('../dist/dashboard-agents-contract.js');

  assert.equal(countAffectedPinnedRuns([]), 0);
  assert.equal(
    countAffectedPinnedRuns([
      { jiraKey: 'BETA-42', run: 2, role: 'planner', pinnedAt: '2026-12-16T08:00:00.000Z' },
      { jiraKey: 'BETA-42', run: 2, role: 'implementer', pinnedAt: '2026-12-16T08:00:00.000Z' },
      { jiraKey: 'GAMMA-7', run: 1, role: 'implementer', pinnedAt: '2026-12-16T09:00:00.000Z' },
    ]),
    2,
  );
});

test('agents settings validators check connect subscription and routing PR inputs', async () => {
  const {
    validateConnectSubscriptionInput,
    validateRoutingPullRequestInput,
    parseGithubPrNumber,
  } = await import('../dist/dashboard-agents-contract.js');

  assert.equal(parseGithubPrNumber('https://github.com/35HaRRy/Project-Commander-Erwin/pull/123'), 123);
  assert.equal(parseGithubPrNumber('https://example.test/pull/123'), null);

  assert.match(
    validateConnectSubscriptionInput({
      actor: '',
      provider: 'claude-code',
      accountAlias: 'claude@example.test',
      configHome: '/tmp/claude',
      billingChoice: 'subscription',
      automationConfirmed: true,
      automationReference: 'Terms confirmed',
      paidApiOptIn: false,
    }) ?? '',
    /actor/i,
  );
  assert.match(
    validateConnectSubscriptionInput({
      actor: 'operator@example.test',
      provider: 'claude-code',
      accountAlias: 'claude@example.test',
      configHome: 'relative/path',
      billingChoice: 'subscription',
      automationConfirmed: true,
      automationReference: 'Terms confirmed',
      paidApiOptIn: false,
    }) ?? '',
    /absolute/i,
  );
  assert.match(
    validateConnectSubscriptionInput({
      actor: 'operator@example.test',
      provider: 'claude-code',
      accountAlias: 'claude@example.test',
      configHome: '/tmp/claude',
      billingChoice: 'subscription',
      automationConfirmed: false,
      automationReference: '',
      paidApiOptIn: false,
    }) ?? '',
    /automation terms/i,
  );
  assert.match(
    validateConnectSubscriptionInput({
      actor: 'operator@example.test',
      provider: 'claude-code',
      accountAlias: 'claude@example.test',
      configHome: '/tmp/claude',
      billingChoice: 'paid-api',
      automationConfirmed: false,
      automationReference: '',
      paidApiOptIn: false,
    }) ?? '',
    /paid API/i,
  );
  assert.equal(
    validateConnectSubscriptionInput({
      actor: 'operator@example.test',
      provider: 'claude-code',
      accountAlias: 'claude@example.test',
      configHome: '/tmp/claude',
      billingChoice: 'subscription',
      automationConfirmed: true,
      automationReference: 'Terms confirmed',
      paidApiOptIn: false,
    }),
    null,
  );

  assert.match(
    validateRoutingPullRequestInput({
      actor: 'operator@example.test',
      scopeType: 'project',
      projectKey: 'bad-key',
      pullRequestUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/42',
    }) ?? '',
    /project key/i,
  );
  assert.match(
    validateRoutingPullRequestInput({
      actor: 'operator@example.test',
      scopeType: 'project',
      projectKey: 'PILOT',
      pullRequestUrl: 'not-a-url',
    }) ?? '',
    /GitHub pull request/i,
  );
  assert.equal(
    validateRoutingPullRequestInput({
      actor: 'operator@example.test',
      scopeType: 'project',
      projectKey: 'PILOT',
      pullRequestUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/42',
    }),
    null,
  );
});

test('project health fixtures use fixed synthetic data and support project filtering and states', async () => {
  const {
    OVERDUE_DECISION_THRESHOLD_MS,
    HEALTH_STALE_THRESHOLD_MS,
    fixtureProjectHealth,
    isHealthSnapshotStale,
    formatRatePercent,
    healthFixtureModeCopy,
  } = await import('../dist/dashboard-health-contract.js');
  const { fixtureNow } = await import('../dist/dashboard-ui-contract.js');
  const { TASK_STATUSES } = await import('../dist/dashboard-baseline.js');

  assert.equal(OVERDUE_DECISION_THRESHOLD_MS, 24 * 60 * 60 * 1000);
  assert.equal(HEALTH_STALE_THRESHOLD_MS, 5 * 60 * 1000);

  const all = fixtureProjectHealth('health');
  assert.equal(all.generatedAt, fixtureNow);
  assert.equal(all.selectedProject, null);
  assert.deepEqual(all.projects, ['ALPHA', 'BETA']);
  assert.equal(isHealthSnapshotStale(all.generatedAt, Date.parse(fixtureNow)), false);

  for (const status of TASK_STATUSES) {
    assert.equal(typeof all.taskCounts.byStatus[status], 'number');
  }
  assert.equal(all.taskCounts.totalTasks, 7);
  assert.equal(all.taskCounts.activeWip, 4);
  assert.equal(all.waitingDecisions.length, 2);
  assert.equal(all.waitingDecisions.filter((item) => item.overdue).length, 1);
  assert.equal(all.waitingDecisions.find((item) => item.overdue)?.jiraKey, 'BETA-42');
  assert.equal(all.stalledRuns.length, 1);
  assert.equal(all.stalledRuns[0].jiraKey, 'ALPHA-108');
  assert.equal(all.stalledRuns[0].reason, 'delayed-heartbeat');

  assert.equal(all.deliveryRates.firstPassCi.numerator, 1);
  assert.equal(all.deliveryRates.firstPassCi.denominator, 4);
  assert.equal(formatRatePercent(all.deliveryRates.firstPassCi.rate), '25%');
  assert.equal(all.deliveryRates.merge.numerator, 2);
  assert.equal(all.deliveryRates.merge.denominator, 3);
  assert.equal(formatRatePercent(all.deliveryRates.merge.rate), '67%');
  assert.equal(all.deliveryRates.escalation.numerator, 3);
  assert.equal(all.deliveryRates.escalation.denominator, 7);
  assert.equal(formatRatePercent(all.deliveryRates.escalation.rate), '43%');

  const beta = fixtureProjectHealth('health', 'BETA');
  assert.equal(beta.selectedProject, 'BETA');
  assert.deepEqual(beta.projects, ['ALPHA', 'BETA']);
  assert.equal(beta.taskCounts.totalTasks, 3);
  assert.equal(beta.waitingDecisions.length, 1);
  assert.equal(beta.waitingDecisions[0].jiraKey, 'BETA-42');
  assert.equal(beta.waitingDecisions[0].overdue, true);
  assert.equal(beta.stalledRuns.length, 0);
  assert.equal(beta.deliveryRates.firstPassCi.numerator, 1);
  assert.equal(beta.deliveryRates.firstPassCi.denominator, 2);
  assert.equal(formatRatePercent(beta.deliveryRates.firstPassCi.rate), '50%');
  assert.equal(beta.deliveryRates.merge.numerator, 1);
  assert.equal(beta.deliveryRates.merge.denominator, 1);
  assert.equal(formatRatePercent(beta.deliveryRates.merge.rate), '100%');

  const empty = fixtureProjectHealth('empty');
  assert.equal(empty.taskCounts.totalTasks, 0);
  assert.equal(empty.waitingDecisions.length, 0);
  assert.equal(empty.stalledRuns.length, 0);
  assert.equal(empty.deliveryOutcomes.length, 0);
  assert.equal(formatRatePercent(empty.deliveryRates.firstPassCi.rate), '—');

  const stale = fixtureProjectHealth('stale');
  assert.equal(isHealthSnapshotStale(stale.generatedAt, Date.parse(fixtureNow)), true);
  assert.match(healthFixtureModeCopy.loading.title, /loading/i);
  assert.match(healthFixtureModeCopy.empty.title, /no project/i);
  assert.match(healthFixtureModeCopy.error.title, /unavailable/i);
  assert.match(healthFixtureModeCopy.stale.title, /stale/i);
});

test('budgets and provider quotas fixtures support measured vs estimated quota, blocked reservations, timed waits vs approvals, and project filtering', async () => {
  const {
    BUDGETS_STALE_THRESHOLD_MS,
    fixtureBudgetsQuotas,
    formatUsdFromMicros,
    formatTokens,
    formatPercent,
    quotaSourceLabel,
    waitClassificationLabel,
    isBudgetsSnapshotStale,
    budgetsFixtureModeCopy,
  } = await import('../dist/dashboard-budgets-contract.js');
  const { fixtureNow } = await import('../dist/dashboard-ui-contract.js');

  assert.equal(BUDGETS_STALE_THRESHOLD_MS, 5 * 60 * 1000);
  assert.equal(formatUsdFromMicros(0), '$0.00');
  assert.equal(formatUsdFromMicros(12_500_000), '$12.50');
  assert.equal(formatUsdFromMicros(1_250_000_000), '$1,250.00');
  assert.equal(formatUsdFromMicros(4_200), '$0.0042');
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(850), '850');
  assert.equal(formatTokens(450_000), '450k');
  assert.equal(formatTokens(1_250_000), '1.25M');
  assert.equal(formatPercent(80, 100), '80%');
  assert.equal(formatPercent(0, 0), '—');
  assert.equal(quotaSourceLabel('provider-reading'), 'Measured');
  assert.equal(quotaSourceLabel('token-estimate'), 'Estimated');
  assert.equal(waitClassificationLabel('timed-wait'), 'Timed wait');
  assert.equal(waitClassificationLabel('human-approval'), 'Approval required');

  const all = fixtureBudgetsQuotas('budgets');
  assert.equal(all.generatedAt, fixtureNow);
  assert.equal(all.selectedProject, null);
  assert.deepEqual(all.projects, ['ALPHA', 'BETA']);
  assert.equal(isBudgetsSnapshotStale(all.generatedAt, Date.parse(fixtureNow)), false);
  assert.ok(all.spendSummary.dailySpendMicros > 0);
  assert.ok(all.spendSummary.monthlySpendMicros >= all.spendSummary.dailySpendMicros);
  assert.ok(all.spendSummary.remainingGlobalMicros !== null && all.spendSummary.remainingGlobalMicros >= 0);

  // Compares measured vs estimated provider quotas
  assert.ok(all.providerQuotas.some((provider) => provider.quotaSource === 'provider-reading'));
  assert.ok(all.providerQuotas.some((provider) => provider.quotaSource === 'token-estimate'));
  assert.ok(all.providerQuotas.some((provider) => provider.paceStatus === 'awaiting-decision'));

  // Distinguishes timed wait from human approval among blocked reservations
  const timedWait = all.blockedReservations.find((item) => item.waitKind === 'timed-wait');
  const approval = all.blockedReservations.find((item) => item.waitKind === 'human-approval');
  assert.ok(timedWait, 'fixture includes a timed wait');
  assert.ok(timedWait.retryAfter, 'timed wait exposes retryAfter timestamp');
  assert.ok(approval, 'fixture includes an approval-required blocked reservation');
  assert.ok(approval.pendingDecisionHref, 'approval block links to the relevant pending decision');

  assert.ok(all.pendingDecisions.some((item) => item.kind === 'budget-approval' && item.href.startsWith('/dashboard/tasks/')));
  assert.ok(all.pendingDecisions.some((item) => item.kind === 'pace-decision'));

  // Filters cleanly by selected project
  const beta = fixtureBudgetsQuotas('budgets', 'BETA');
  assert.equal(beta.selectedProject, 'BETA');
  assert.deepEqual(beta.projects, ['ALPHA', 'BETA']);
  assert.ok(beta.budgetAccounts.some((account) => account.scope === 'project' && account.projectKey === 'BETA'));
  assert.equal(beta.budgetAccounts.some((account) => account.scope === 'project' && account.projectKey === 'ALPHA'), false);
  assert.ok(beta.blockedReservations.every((item) => item.projectKey === 'BETA'));

  const empty = fixtureBudgetsQuotas('empty');
  assert.equal(empty.budgetAccounts.length, 0);
  assert.equal(empty.providerQuotas.length, 0);
  assert.equal(empty.blockedReservations.length, 0);
  assert.equal(empty.pendingDecisions.length, 0);

  const stale = fixtureBudgetsQuotas('stale');
  assert.equal(isBudgetsSnapshotStale(stale.generatedAt, Date.parse(fixtureNow)), true);
  assert.match(budgetsFixtureModeCopy.loading.title, /loading/i);
  assert.match(budgetsFixtureModeCopy.empty.title, /no budget/i);
  assert.match(budgetsFixtureModeCopy.error.title, /unavailable/i);
  assert.match(budgetsFixtureModeCopy.stale.title, /stale/i);
});

test('run reports and role scorecards fixtures support project filtering, scorecard-to-run tracing, human wait, review rounds, routing proposals, and states', async () => {
  const {
    REPORTS_STALE_THRESHOLD_MS,
    fixtureRunReportsScorecards,
    formatReportUsd,
    formatReportTokens,
    formatReportDuration,
    formatReportPercent,
    isReportsSnapshotStale,
    reportsFixtureModeCopy,
  } = await import('../dist/dashboard-reports-contract.js');
  const { fixtureNow } = await import('../dist/dashboard-ui-contract.js');

  assert.equal(REPORTS_STALE_THRESHOLD_MS, 5 * 60 * 1000);
  assert.equal(formatReportUsd(0), '$0.00');
  assert.equal(formatReportUsd(9_800_000), '$9.80');
  assert.equal(formatReportUsd(4_200), '$0.0042');
  assert.equal(formatReportUsd(null), '—');
  assert.equal(formatReportTokens(0), '0');
  assert.equal(formatReportTokens(950), '950');
  assert.equal(formatReportTokens(185_000), '185k');
  assert.equal(formatReportTokens(1_450_000), '1.45M');
  assert.equal(formatReportDuration(null), '—');
  assert.equal(formatReportDuration(45_000), '45s');
  assert.equal(formatReportDuration(5_400_000), '1h 30m');
  assert.equal(formatReportPercent(0.8), '80%');
  assert.equal(formatReportPercent(null), '—');

  const all = fixtureRunReportsScorecards('reports');
  assert.equal(all.generatedAt, fixtureNow);
  assert.equal(all.selectedProject, null);
  assert.equal(all.selectedMonth, '2026-11');
  assert.deepEqual(all.projects, ['ALPHA', 'BETA']);
  assert.equal(isReportsSnapshotStale(all.generatedAt, Date.parse(fixtureNow)), false);

  assert.ok(all.runs.length >= 3, 'fixture has multiple runs across projects');
  // Runs are ordered by cost descending so the costliest PR is first
  assert.ok(all.runs[0].costMicros >= all.runs[1].costMicros);
  const costlyRun = all.runs[0];
  assert.ok(costlyRun.pullRequest !== null, 'costliest run includes PR evidence');
  assert.ok(costlyRun.humanWaitingTimeMs > 0, 'costliest run exposes human waiting time');
  assert.ok(costlyRun.reviewRounds >= 2, 'costliest run exposes review rounds');
  assert.ok(costlyRun.stepUsage.length > 0, 'costliest run includes per-step usage');
  assert.equal(costlyRun.taskDetailHref, `/dashboard/tasks/${encodeURIComponent(costlyRun.jiraKey)}/${costlyRun.run}`);

  assert.ok(all.scorecard !== null, 'fixture includes a monthly role scorecard');
  assert.equal(all.scorecard.month, '2026-11');
  assert.ok(all.scorecard.rows.length >= 3, 'scorecard includes multiple role rows');
  const implementerRow = all.scorecard.rows.find((row) => row.role === 'implementer' && row.matchedRuns.some((r) => r.runKey === costlyRun.runKey));
  assert.ok(implementerRow, 'scorecard row links directly to the costly PR run');
  assert.ok(all.scorecard.proposal !== null, 'scorecard includes a proposed routing change');
  assert.ok(all.scorecard.proposal.changes.length >= 1);
  assert.ok(all.scorecard.proposal.pullRequest?.url.includes('/pull/'));
  assert.ok(all.scorecard.proposal.settingsHref.startsWith('/dashboard/settings/agents'));

  // Filters cleanly by selected project
  const beta = fixtureRunReportsScorecards('reports', 'BETA');
  assert.equal(beta.selectedProject, 'BETA');
  assert.deepEqual(beta.projects, ['ALPHA', 'BETA']);
  assert.ok(beta.runs.length > 0);
  assert.ok(beta.runs.every((run) => run.projectKey === 'BETA'));
  assert.equal(beta.summary.totalRuns, beta.runs.length);

  // Empty state
  const empty = fixtureRunReportsScorecards('empty');
  assert.equal(empty.runs.length, 0);
  assert.equal(empty.scorecard, null);
  assert.equal(empty.summary.totalRuns, 0);

  // Stale state
  const stale = fixtureRunReportsScorecards('stale');
  assert.equal(isReportsSnapshotStale(stale.generatedAt, Date.parse(fixtureNow)), true);
  assert.match(reportsFixtureModeCopy.loading.title, /loading/i);
  assert.match(reportsFixtureModeCopy.empty.title, /no run reports/i);
  assert.match(reportsFixtureModeCopy.error.title, /unavailable/i);
  assert.match(reportsFixtureModeCopy.stale.title, /stale/i);

  // Preserves tokensMeasured=false on unmeasured step usage
  const { projectRunReportSummary } = await import('../dist/dashboard-reports-contract.js');
  const projected = projectRunReportSummary({
    jiraKey: 'BETA-99',
    run: 1,
    project: 'BETA',
    workflowId: 'wf-beta-99',
    executionId: 'ex-beta-99',
    taskStatistics: {
      outcome: 'merged',
      workType: 'feature',
      risk: false,
      riskLabel: null,
      mode: 'standard',
      tier: 'mid',
      model: 'Sonnet',
      effort: 'medium',
      start: '2026-11-20T10:00:00.000Z',
      end: '2026-11-20T10:15:00.000Z',
      durationMs: 900_000,
      stepDurations: [],
      reviewRounds: 0,
      ciRuns: 1,
      ciFailures: 0,
      ciPassedFirstTime: true,
      rework: { totalRounds: 0, ciCorrectionRounds: 0, reviewCorrectionRounds: 0, humanRejectionRounds: 0 },
      tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      costMicros: 0,
      retries: 0,
      humanInterventions: 0,
      memoryProposals: 0,
      failureCategory: null,
    },
    prReport: {
      pullRequest: null,
      leadTimeMs: 900_000,
      agentWorkingTimeMs: 600_000,
      humanWaitingTimeMs: 0,
      filesChanged: 0,
      linesChanged: { added: null, deleted: null },
      commits: null,
      ciRuns: 1,
      ciFailures: 0,
      ciPassedFirstTime: true,
      reviewerFindingsBySeverity: { critical: 0, major: 0, minor: 0, note: 0, total: 0 },
      reviewRounds: 0,
      escalations: [],
      rework: { totalRounds: 0, ciCorrectionRounds: 0, reviewCorrectionRounds: 0, humanRejectionRounds: 0 },
      outcome: 'merged',
    },
    stepUsage: [
      {
        stepNumber: 5,
        step: 'implement',
        role: 'implementer',
        model: 'Sonnet',
        provider: 'claude-code',
        tier: 'mid',
        effort: 'medium',
        durationMs: 600_000,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        tokensMeasured: false,
        costMicros: 0,
      },
    ],
    skills: [],
  });
  assert.equal(projected.stepUsage.length, 1);
  assert.equal(projected.stepUsage[0].tokensMeasured, false);
});

test('project health verdict and delivery outcome filtering/sorting helpers match AI Studio semantics', async () => {
  const {
    computeHealthVerdict,
    computeHealthRunsSubTabCounts,
    filterDeliveryOutcomes,
    fixtureProjectHealth,
    sortDeliveryOutcomes,
  } = await import('../dist/dashboard-health-contract.js');

  const allHealth = fixtureProjectHealth('health');
  assert.equal(computeHealthVerdict(allHealth).tone, 'danger');
  assert.equal(computeHealthVerdict(allHealth).label, 'Attention required');
  assert.match(computeHealthVerdict(allHealth).headline, /2 urgent items need review/);

  const betaHealth = fixtureProjectHealth('health', 'BETA');
  assert.equal(computeHealthVerdict(betaHealth).tone, 'danger');
  assert.match(computeHealthVerdict(betaHealth).headline, /1 overdue human decision/);

  const alphaHealth = fixtureProjectHealth('health', 'ALPHA');
  assert.equal(computeHealthVerdict(alphaHealth).tone, 'warning');
  assert.equal(computeHealthVerdict(alphaHealth).label, 'Watch closely');
  assert.match(computeHealthVerdict(alphaHealth).headline, /1 stalled workflow detected/);

  const emptyHealth = fixtureProjectHealth('empty');
  assert.equal(computeHealthVerdict(emptyHealth).tone, 'success');
  assert.equal(computeHealthVerdict(emptyHealth).label, 'All clear');
  assert.equal(computeHealthVerdict(emptyHealth).headline, 'Delivery flow is healthy');

  const counts = computeHealthRunsSubTabCounts(allHealth.deliveryOutcomes);
  assert.deepEqual(counts, { all: 7, wip: 4, attention: 4, completed: 3 });

  const blockedOnly = filterDeliveryOutcomes(allHealth.deliveryOutcomes, {
    subTab: 'all',
    statusFilter: 'Blocked',
    query: '',
  });
  assert.deepEqual(blockedOnly.map((row) => row.jiraKey), ['BETA-40']);

  const searchedPr = filterDeliveryOutcomes(allHealth.deliveryOutcomes, {
    subTab: 'all',
    statusFilter: 'ALL',
    query: '#73',
  });
  assert.deepEqual(searchedPr.map((row) => row.jiraKey), ['BETA-42']);

  const byKey = sortDeliveryOutcomes(allHealth.deliveryOutcomes, 'jiraKey');
  assert.equal(byKey[0].jiraKey, 'ALPHA-101');
  assert.equal(byKey.at(-1).jiraKey, 'BETA-42');

  const byEscalations = sortDeliveryOutcomes(allHealth.deliveryOutcomes, 'escalations');
  assert.equal(byEscalations[0].escalationCount, 1);
  assert.equal(byEscalations.at(-1).escalationCount, 0);

  const reopenedRows = [
    { ...allHealth.deliveryOutcomes[0], jiraKey: 'ALPHA-50', run: 1, status: 'Failed', outcome: 'failed' },
    { ...allHealth.deliveryOutcomes[0], jiraKey: 'ALPHA-50', run: 2, status: 'Done', outcome: 'merged' },
  ];
  assert.deepEqual(
    filterDeliveryOutcomes(reopenedRows, {
      subTab: 'all',
      statusFilter: 'Failed',
      query: '',
      latestRunOnly: true,
    }),
    [],
  );
  assert.deepEqual(
    filterDeliveryOutcomes(reopenedRows, {
      subTab: 'all',
      statusFilter: 'Done',
      query: '',
      latestRunOnly: true,
    }).map((row) => row.run),
    [2],
  );
});

test('budgets workspace geometry and sub-tab filtering helpers match AI Studio semantics', async () => {
  const {
    computeWeeklyQuotaBarGeometry,
    filterBlockedReservationsByWaitKind,
    filterBudgetAccountsByScopeTab,
    filterPendingDecisionsByKind,
    fixtureBudgetsQuotas,
  } = await import('../dist/dashboard-budgets-contract.js');

  const all = fixtureBudgetsQuotas('budgets');
  const claude = all.providerQuotas.find((p) => p.provider === 'claude-code');
  const codex = all.providerQuotas.find((p) => p.provider === 'codex');

  const claudeGeom = computeWeeklyQuotaBarGeometry(claude);
  assert.equal(claudeGeom.usedPct, 62);
  assert.equal(claudeGeom.pacePct, 52);
  assert.equal(claudeGeom.agentCapPct, 80);
  assert.equal(claudeGeom.reservePct, 20);
  assert.equal(claudeGeom.isPastPace, true);

  const codexGeom = computeWeeklyQuotaBarGeometry(codex);
  assert.equal(Math.round(codexGeom.usedPct), 43);
  assert.equal(codexGeom.pacePct, 52);
  assert.equal(codexGeom.agentCapPct, 80);
  assert.equal(codexGeom.reservePct, 20);
  assert.equal(codexGeom.isPastPace, false);

  // Zero-limit and over-limit clamping
  const zeroGeom = computeWeeklyQuotaBarGeometry({
    ...claude,
    weeklyLimitTokens: 0,
    weeklyUsedTokens: 100,
    allowedPaceTokens: 50,
    agentWeeklyLimitTokens: 0,
    interactiveReserveTokens: 0,
  });
  assert.equal(zeroGeom.usedPct, 0);
  assert.equal(zeroGeom.pacePct, 0);
  assert.equal(zeroGeom.reservePct, 0);

  // Blocked reservations wait-kind filtering
  assert.equal(filterBlockedReservationsByWaitKind(all.blockedReservations, 'all').length, 3);
  assert.deepEqual(
    filterBlockedReservationsByWaitKind(all.blockedReservations, 'human-approval').map((r) => r.jiraKey),
    ['ALPHA-108', 'ALPHA-101'],
  );
  assert.deepEqual(
    filterBlockedReservationsByWaitKind(all.blockedReservations, 'timed-wait').map((r) => r.jiraKey),
    ['BETA-42'],
  );

  // Budget accounts scope-tab filtering
  assert.equal(filterBudgetAccountsByScopeTab(all.budgetAccounts, 'all').length, 5);
  assert.deepEqual(
    filterBudgetAccountsByScopeTab(all.budgetAccounts, 'attention').map((a) => a.accountId),
    ['project:ALPHA', 'task:ALPHA-108'],
  );
  assert.deepEqual(
    filterBudgetAccountsByScopeTab(all.budgetAccounts, 'global').map((a) => a.accountId),
    ['global:stage1'],
  );
  assert.deepEqual(
    filterBudgetAccountsByScopeTab(all.budgetAccounts, 'project').map((a) => a.accountId),
    ['project:ALPHA', 'project:BETA'],
  );
  assert.deepEqual(
    filterBudgetAccountsByScopeTab(all.budgetAccounts, 'task').map((a) => a.accountId),
    ['task:ALPHA-108', 'task:BETA-42'],
  );

  // Pending decisions kind filtering
  assert.equal(filterPendingDecisionsByKind(all.pendingDecisions, 'all').length, 3);
  assert.deepEqual(
    filterPendingDecisionsByKind(all.pendingDecisions, 'pace-decision').map((d) => d.id),
    ['pace-decision:claude-code'],
  );
  assert.deepEqual(
    filterPendingDecisionsByKind(all.pendingDecisions, 'budget-approval').map((d) => d.id),
    ['budget-approval:ALPHA-108:1'],
  );
  assert.deepEqual(
    filterPendingDecisionsByKind(all.pendingDecisions, 'task-gate').map((d) => d.id),
    ['task-gate:BETA-42:2:pr-approval'],
  );
});

test('run reports AI Studio helpers compute lead-time split, scorecard swap pair, usage shares, and cross-project traces', async () => {
  const {
    computeRunTimeSplit,
    computeUsageSharePercent,
    fixtureRunReportsScorecards,
    resolveCrossProjectTrace,
    resolveScorecardSwapPair,
  } = await import('../dist/dashboard-reports-contract.js');

  const all = fixtureRunReportsScorecards('reports');
  const costly = all.runs.find((run) => run.runKey === 'BETA-42#2');
  assert.ok(costly);

  // Lead-time split (4.5M agent, 12.6M human out of 24.6M lead time => 7.5M = 2h 5m other)
  const split = computeRunTimeSplit(costly);
  assert.equal(split.agentPct, 18.3);
  assert.equal(split.humanPct, 51.2);
  assert.equal(split.otherPct, 30.5);
  assert.equal(split.otherMs, 7_500_000);
  assert.equal(split.otherLabel, '2h 5m');

  // Fallback to durationMs when leadTimeMs is null and safe zero handling
  const fallbackSplit = computeRunTimeSplit({
    leadTimeMs: null,
    durationMs: 1000,
    agentWorkingTimeMs: 400,
    humanWaitingTimeMs: 800,
  });
  assert.equal(fallbackSplit.agentPct, 40);
  assert.equal(fallbackSplit.humanPct, 60);
  assert.equal(fallbackSplit.otherPct, 0);
  assert.equal(fallbackSplit.otherMs, 0);

  // Post-merge work can make durationMs exceed leadTimeMs; denominator uses the full measured span so human wait is not crushed
  const postMergeSplit = computeRunTimeSplit({
    leadTimeMs: 3_600_000,
    durationMs: 4_800_000,
    agentWorkingTimeMs: 3_000_000,
    humanWaitingTimeMs: 1_800_000,
  });
  assert.equal(postMergeSplit.agentPct, 62.5);
  assert.equal(postMergeSplit.humanPct, 37.5);
  assert.equal(postMergeSplit.otherPct, 0);
  assert.equal(postMergeSplit.otherMs, 0);

  const zeroSplit = computeRunTimeSplit({
    leadTimeMs: 0,
    durationMs: 0,
    agentWorkingTimeMs: 0,
    humanWaitingTimeMs: 0,
  });
  assert.equal(zeroSplit.agentPct, 0);
  assert.equal(zeroSplit.humanPct, 0);
  assert.equal(zeroSplit.otherPct, 0);

  // Scorecard swap pair resolution
  const swap = resolveScorecardSwapPair(all.scorecard);
  assert.equal(swap.primaryChange?.role, 'implementer');
  assert.equal(swap.currentRow?.model, 'Opus');
  assert.equal(swap.proposedRow?.model, 'Sonnet');
  assert.equal(swap.stableRows.length, 2);
  assert.equal(swap.costDeltaPercent, -59);
  assert.equal(swap.ciDeltaPoints, 19);

  // Live scorecards store catalog provider names (e.g. 'anthropic') while routing proposals carry harness agent names ('claude-code')
  const liveScorecard = {
    ...all.scorecard,
    rows: all.scorecard.rows.map((row) => ({
      ...row,
      provider: row.provider === 'claude-code' ? 'anthropic' : row.provider,
    })),
    proposal: {
      ...all.scorecard.proposal,
      changes: all.scorecard.proposal.changes.map((change) => ({
        ...change,
        evidence: { current: null, proposed: null },
      })),
    },
  };
  const liveSwap = resolveScorecardSwapPair(liveScorecard);
  assert.equal(liveSwap.currentRow?.model, 'Opus');
  assert.equal(liveSwap.currentRow?.provider, 'anthropic');
  assert.equal(liveSwap.proposedRow?.model, 'Sonnet');
  assert.equal(liveSwap.costDeltaPercent, -59);
  assert.equal(liveSwap.ciDeltaPoints, 19);

  const emptySwap = resolveScorecardSwapPair(null);
  assert.equal(emptySwap.currentRow, null);
  assert.equal(emptySwap.proposedRow, null);
  assert.deepEqual(emptySwap.stableRows, []);

  // Usage share percentages
  assert.equal(computeUsageSharePercent(10_300_000, 15_850_000), 65);
  assert.equal(computeUsageSharePercent(100, 0), 0);
  assert.equal(computeUsageSharePercent(200, 100), 100);

  // Cross-project scorecard trace resolution
  const alpha = fixtureRunReportsScorecards('reports', 'ALPHA');
  const alphaImplementer = alpha.scorecard.rows.find((row) => row.role === 'implementer' && row.model === 'Opus');
  const betaMatch = alphaImplementer.matchedRuns.find((item) => item.runKey === 'BETA-42#2');
  assert.ok(betaMatch);
  assert.deepEqual(resolveCrossProjectTrace('ALPHA', betaMatch), {
    nextProject: '',
    nextRunKey: 'BETA-42#2',
    didResetFilter: true,
  });

  const alphaSonnet = alpha.scorecard.rows.find((row) => row.role === 'implementer' && row.model === 'Sonnet');
  const alphaMatch = alphaSonnet.matchedRuns.find((item) => item.runKey === 'ALPHA-108#1');
  assert.ok(alphaMatch);
  assert.deepEqual(resolveCrossProjectTrace('ALPHA', alphaMatch), {
    nextProject: 'ALPHA',
    nextRunKey: 'ALPHA-108#1',
    didResetFilter: false,
  });
});

test('agents and subscriptions AI Studio workspace helpers parse views, summarize counts, and format account models', async () => {
  const {
    fixtureAgentsSettings,
    formatAccountModelNames,
    parseAgentsViewTab,
    summarizeAgentsWorkspace,
  } = await import('../dist/dashboard-agents-contract.js');

  assert.equal(parseAgentsViewTab(null), 'subscriptions');
  assert.equal(parseAgentsViewTab(''), 'subscriptions');
  assert.equal(parseAgentsViewTab('unknown'), 'subscriptions');
  assert.equal(parseAgentsViewTab('subscriptions'), 'subscriptions');
  assert.equal(parseAgentsViewTab('roles'), 'roles');
  assert.equal(parseAgentsViewTab('history'), 'history');

  const populated = fixtureAgentsSettings('settings');
  assert.deepEqual(summarizeAgentsWorkspace(populated), {
    availableCount: 2,
    totalCount: 3,
    overrideCount: 1,
    pendingPrCount: 1,
    totalPrCount: 2,
  });

  const empty = fixtureAgentsSettings('empty');
  assert.deepEqual(summarizeAgentsWorkspace(empty), {
    availableCount: 0,
    totalCount: 0,
    overrideCount: 0,
    pendingPrCount: 0,
    totalPrCount: 0,
  });

  assert.equal(formatAccountModelNames(populated.accounts[0]), 'Opus, Sonnet, Haiku');
  assert.equal(formatAccountModelNames(populated.accounts[1]), 'gpt-5.1-codex');
  assert.equal(formatAccountModelNames(populated.accounts[2]), '0 models');
});





test('missing-information answer validates required text independently of rejection', async () => {
  const { validateDecisionInput } = await import('../dist/dashboard-ui-contract.js');
  assert.equal(validateDecisionInput({action: 'grill', reason: '  '}), 'Readiness answers are required.');
  assert.equal(validateDecisionInput({action: 'grill', reason: 'x'.repeat(2001)}), 'Readiness answers must be 2000 characters or fewer.');
  assert.equal(validateDecisionInput({action: 'grill', reason: 'Scope: bounded fixture.'}), null);
  assert.equal(validateDecisionInput({action: 'start-as-is', reason: ''}), null);
});
