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
