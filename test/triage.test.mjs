import assert from 'node:assert/strict';
import { test } from 'node:test';

test('triage covers every risk trigger from the brief with evidence and reasons', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  const cases = [
    {
      trigger: 'authorization',
      input: { jiraKey: 'PILOT-10', title: 'Update RBAC permission checks', affectedPaths: ['src/auth/policy.ts'] },
    },
    {
      trigger: 'payments',
      input: { jiraKey: 'PILOT-11', title: 'Handle Stripe invoice refunds', affectedPaths: ['src/billing/refund.ts'] },
    },
    {
      trigger: 'data-deletion-migration',
      input: { jiraKey: 'PILOT-12', title: 'Drop legacy audit rows in migration', affectedPaths: ['db/migrations/009-drop-old.sql'] },
    },
    {
      trigger: 'ci-deploy-infra',
      input: { jiraKey: 'PILOT-13', title: 'Adjust GitHub Actions deploy pipeline', affectedPaths: ['.github/workflows/ci.yml'] },
    },
    {
      trigger: 'secret-files',
      input: { jiraKey: 'PILOT-14', title: 'Rotate signing key configuration', affectedPaths: ['.env.production'] },
    },
  ];

  for (const { trigger, input } of cases) {
    const { outcome } = triageTask(input, pinned);
    assert.equal(outcome.risk.isRisky, true, `expected ${trigger} to be risky`);
    assert.equal(outcome.risk.label, 'risk');
    assert.equal(outcome.risk.preservedHumanRiskLabel, false);
    assert.equal(outcome.risk.requiresPlanApproval, true);
    assert.equal(outcome.risk.requiresTestWriter, true);
    assert.ok(
      outcome.risk.matchedTriggers.some((item) => item.id === trigger && item.evidence.length > 0),
      `expected matched trigger ${trigger} with evidence`,
    );
    assert.equal(outcome.executionMode.mode, 'subagent-driven');
    assert.equal(outcome.executionMode.provisional, true);
    assert.ok(outcome.executionMode.triggers.includes('risk-labelled'));
    assert.ok(outcome.risk.reasons.length > 0);
    assert.ok(outcome.summary.length > 0);
  }
});

test('triage preserves a human risk label even when no automated risk trigger matches', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  const { outcome } = triageTask({
    jiraKey: 'PILOT-15',
    title: 'Update dashboard copy',
    description: 'Clarify empty state wording',
    labels: ['RISK', 'ui'],
    workType: 'documentation',
  }, pinned);

  assert.equal(outcome.risk.isRisky, true);
  assert.equal(outcome.risk.label, 'risk');
  assert.equal(outcome.risk.preservedHumanRiskLabel, true);
  assert.deepEqual(outcome.risk.matchedTriggers, []);
  assert.equal(outcome.risk.requiresPlanApproval, true);
  assert.equal(outcome.risk.requiresTestWriter, true);
  assert.ok(outcome.risk.reasons.some((reason) => /human/i.test(reason)));
  assert.equal(outcome.executionMode.mode, 'subagent-driven');
  assert.equal(outcome.executionMode.provisional, true);
});

test('low-risk Task receives native provisional execution mode and deterministic tier/effort routing', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  const cheap = triageTask({
    jiraKey: 'PILOT-16',
    title: 'Document local setup steps',
    workType: 'documentation',
  }, pinned).outcome;
  assert.equal(cheap.risk.isRisky, false);
  assert.equal(cheap.risk.label, null);
  assert.equal(cheap.executionMode.mode, 'native');
  assert.equal(cheap.executionMode.provisional, true);
  assert.equal(cheap.routing.tier, 'cheap');
  assert.equal(cheap.routing.effort, 'low');
  assert.equal(cheap.routing.model, 'Haiku');
  assert.equal(cheap.routing.provider, 'anthropic');
  assert.equal(cheap.routing.selection, 'primary');

  const mid = triageTask({
    jiraKey: 'PILOT-17',
    title: 'Add CSV export button',
    workType: 'standard-feature',
  }, pinned).outcome;
  assert.equal(mid.routing.tier, 'mid');
  assert.equal(mid.routing.effort, 'medium');
  assert.equal(mid.routing.model, 'Sonnet');

  const top = triageTask({
    jiraKey: 'PILOT-18',
    title: 'Investigate race condition in scheduler',
    workType: 'hard-bug',
  }, pinned).outcome;
  assert.equal(top.routing.tier, 'top');
  assert.equal(top.routing.effort, 'high');
  assert.equal(top.routing.model, 'Opus');
});

test('routing respects project provider allowlist and confidential free-model exclusion', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  // Confidential project without anthropic or tera: cheap free model (opencode) is excluded, so cheap falls back to mid (sol).
  const confidential = triageTask({
    jiraKey: 'PILOT-19',
    title: 'Write API docs',
    workType: 'documentation',
    project: { confidential: true, permittedProviders: ['opencode', 'sol'] },
  }, pinned).outcome;
  assert.equal(confidential.routing.requestedTier, 'cheap');
  assert.equal(confidential.routing.tier, 'mid');
  assert.equal(confidential.routing.effort, 'medium');
  assert.equal(confidential.routing.model, 'Sol');
  assert.equal(confidential.routing.provider, 'sol');
  assert.equal(confidential.routing.selection, 'tier-fallback');
  assert.ok(confidential.routing.skippedCandidates.some((item) => /confidential/i.test(item.reason)));

  // Non-confidential project allowing opencode uses the free fallback in cheap tier.
  const nonConfidential = triageTask({
    jiraKey: 'PILOT-20',
    title: 'Write API docs',
    workType: 'documentation',
    project: { confidential: false, permittedProviders: ['opencode', 'sol'] },
  }, pinned).outcome;
  assert.equal(nonConfidential.routing.tier, 'cheap');
  assert.equal(nonConfidential.routing.effort, 'low');
  assert.equal(nonConfidential.routing.provider, 'opencode');
  assert.equal(nonConfidential.routing.selection, 'fallback');
});

test('execution mode is reassessed when the plan is available', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { reassessExecutionMode, triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  const { outcome: lowRisk } = triageTask({
    jiraKey: 'PILOT-21',
    title: 'Build reporting widgets',
    workType: 'standard-feature',
  }, pinned);
  assert.equal(lowRisk.executionMode.mode, 'native');

  // 3 independent subtasks (disjoint files, no dependencies) -> subagent-driven.
  const threeIndependent = reassessExecutionMode(lowRisk, {
    subtasks: [
      { id: 's1', files: ['src/a.ts'] },
      { id: 's2', files: ['src/b.ts'] },
      { id: 's3', files: ['src/c.ts'] },
    ],
  }, pinned).outcome;
  assert.equal(threeIndependent.mode, 'subagent-driven');
  assert.equal(threeIndependent.provisional, false);
  assert.equal(threeIndependent.previousMode, 'native');
  assert.equal(threeIndependent.changed, true);
  assert.equal(threeIndependent.independentSubtaskCount, 3);
  assert.ok(threeIndependent.triggers.includes('independent-subtasks'));

  // 3 subtasks where two share a file -> only 1 strictly independent subtask -> stays native.
  const sharedFiles = reassessExecutionMode(lowRisk, {
    subtasks: [
      { id: 's1', files: ['src/shared.ts', 'src/a.ts'] },
      { id: 's2', files: ['src/shared.ts', 'src/b.ts'] },
      { id: 's3', files: ['src/c.ts'] },
    ],
  }, pinned).outcome;
  assert.equal(sharedFiles.mode, 'native');
  assert.equal(sharedFiles.changed, false);
  assert.equal(sharedFiles.independentSubtaskCount, 1);

  // 3 subtasks where one depends on another -> stays native.
  const dependent = reassessExecutionMode(lowRisk, {
    subtasks: [
      { id: 's1', files: ['src/a.ts'] },
      { id: 's2', files: ['src/b.ts'], dependsOn: ['s1'] },
      { id: 's3', files: ['src/c.ts'] },
    ],
  }, pinned).outcome;
  assert.equal(dependent.mode, 'native');
  assert.equal(dependent.independentSubtaskCount, 1);

  // Separate context required -> subagent-driven even with 2 subtasks.
  const separateContext = reassessExecutionMode(lowRisk, {
    subtasks: [
      { id: 's1', files: ['src/a.ts'], needsSeparateContext: true },
      { id: 's2', files: ['src/b.ts'] },
    ],
  }, pinned).outcome;
  assert.equal(separateContext.mode, 'subagent-driven');
  assert.equal(separateContext.changed, true);
  assert.ok(separateContext.triggers.includes('separate-context'));

  // Risk-labelled Task stays subagent-driven even with 1 simple subtask.
  const { outcome: risky } = triageTask({
    jiraKey: 'PILOT-22',
    title: 'Small wording tweak',
    labels: ['risk'],
  }, pinned);
  const riskyPlan = reassessExecutionMode(risky, {
    subtasks: [{ id: 's1', files: ['src/copy.ts'] }],
  }, pinned).outcome;
  assert.equal(riskyPlan.mode, 'subagent-driven');
  assert.equal(riskyPlan.changed, false);
  assert.ok(riskyPlan.triggers.includes('risk-labelled'));
});

test('version pinning is deterministic and identical inputs replay identically', async () => {
  const { defaultStage1Bundle, pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { reassessExecutionMode, triageTask } = await import('../dist/triage.js');

  const pinA = pinStage1Bundle();
  const pinB = pinStage1Bundle();
  assert.equal(pinA.bundleSha256, pinB.bundleSha256);
  assert.ok(pinA.versions.rules);
  assert.ok(pinA.versions.skills);
  assert.ok(pinA.versions.prompts);
  assert.ok(pinA.versions.routing);

  const inputA = {
    jiraKey: 'PILOT-23',
    title: 'Add OAuth callback endpoint',
    description: 'Supports SSO login',
    labels: ['backend', 'auth'],
    workType: 'standard-feature',
    affectedPaths: ['src/auth/oauth.ts', 'src/routes/callback.ts'],
    estimatedFileCount: 2,
    project: { confidential: true, permittedProviders: ['anthropic', 'sol'] },
  };
  const inputB = {
    ...inputA,
    labels: ['auth', 'backend', 'auth'],
    affectedPaths: ['src/routes/callback.ts', 'src/auth/oauth.ts'],
  };

  const first = triageTask(inputA, pinA);
  const second = triageTask(inputB, pinB);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));

  const plan = { subtasks: [{ id: 's1', files: ['src/auth/oauth.ts'] }] };
  assert.deepEqual(
    reassessExecutionMode(first.outcome, plan, pinA),
    reassessExecutionMode(second.outcome, plan, pinB),
  );

  // Changing a table produces a different bundle hash and different outcome when evaluated with the new bundle.
  const modified = defaultStage1Bundle();
  modified.versions.routing = '2026.12.stage1.v2';
  modified.routing.tiers.mid.effort = 'high';
  const pinV2 = pinStage1Bundle(modified);
  assert.notEqual(pinV2.bundleSha256, pinA.bundleSha256);
  assert.equal(triageTask(inputA, pinA).outcome.routing.effort, 'medium');
  assert.equal(triageTask(inputA, pinV2).outcome.routing.effort, 'high');

  // Mutating the source object after pinning cannot affect the pinned snapshot.
  modified.routing.tiers.mid.effort = 'low';
  assert.equal(triageTask(inputA, pinV2).outcome.routing.effort, 'high');
});

test('triage handles combined human+automated risk, unknown workType defaults, module-scoped plans, and empty allowlists', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { reassessExecutionMode, triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  const combined = triageTask({
    jiraKey: 'PILOT-24',
    title: 'Rotate payment webhook secret',
    labels: ['risk'],
    workType: 'unknown-type',
  }, pinned).outcome;
  assert.equal(combined.risk.preservedHumanRiskLabel, true);
  assert.ok(combined.risk.matchedTriggers.some((t) => t.id === 'payments'));
  assert.match(combined.summary, /human label preserved/);
  assert.match(combined.summary, /payments/);
  assert.equal(combined.routing.tier, 'mid');
  assert.equal(combined.routing.effort, 'medium');

  const modulePlan = reassessExecutionMode(
    triageTask({ jiraKey: 'PILOT-25', title: 'Modular refactor', workType: 'refactoring' }, pinned).outcome,
    { subtasks: [{ id: 'a', module: 'billing' }, { id: 'b', module: 'ui' }, { id: 'c', module: 'audit' }] },
    pinned,
  ).outcome;
  assert.equal(modulePlan.mode, 'subagent-driven');
  assert.equal(modulePlan.independentSubtaskCount, 3);

  assert.throws(() => triageTask({
    jiraKey: 'PILOT-26',
    title: 'Blocked allowlist',
    workType: 'standard-feature',
    project: { confidential: true, permittedProviders: ['unavailable-provider'] },
  }, pinned), /No permitted model available/);
});

test('a changed rule/routing table affects only new Runs while active Runs keep their pinned versions', async () => {
  const { defaultStage1Bundle } = await import('../dist/triage-rules.js');
  const { createTriageRunner, inMemoryTriageStore } = await import('../dist/triage-store.js');

  let currentTable = defaultStage1Bundle();
  const store = inMemoryTriageStore();
  const runner = createTriageRunner(store, () => currentTable);

  const run1 = { jiraKey: 'PILOT-30', run: 1, workflowId: 'lead/PILOT-30/1', executionId: 'exec-1' };
  const task = { jiraKey: 'PILOT-30', title: 'Add export view', workType: 'standard-feature' };

  const first = await runner.runTriage(run1, task);
  assert.equal(first.pinned.versions.rules, 'stage1-rules@1.0.0');
  assert.equal(first.outcome.routing.effort, 'medium');
  assert.equal(first.outcome.executionMode.mode, 'native');

  // Mutate the live table: raise minIndependentSubtasks from 3 to 5, change routing effort to high, bump versions.
  const v2 = defaultStage1Bundle();
  v2.versions.rules = 'stage1-rules@2.0.0';
  v2.versions.routing = 'stage1-routing@2.0.0';
  v2.rules.executionMode.minIndependentSubtasks = 5;
  v2.routing.tiers.mid.effort = 'high';
  currentTable = v2;

  // Retrying triage for Run 1 still uses Run 1's pinned v1 bundle.
  const retried = await runner.runTriage(run1, task);
  assert.equal(retried.pinned.bundleSha256, first.pinned.bundleSha256);
  assert.equal(retried.outcome.routing.effort, 'medium');

  // Plan reassessment for active Run 1 uses its pinned v1 threshold (3), so 3 independent subtasks -> subagent-driven.
  const plan = {
    subtasks: [
      { id: 's1', files: ['src/a.ts'] },
      { id: 's2', files: ['src/b.ts'] },
      { id: 's3', files: ['src/c.ts'] },
    ],
  };
  const reassessed1 = await runner.runPlanReassessment(run1, plan);
  assert.equal(reassessed1.pinned.versions.rules, 'stage1-rules@1.0.0');
  assert.equal(reassessed1.outcome.mode, 'subagent-driven');

  // New Run 2 picks up the changed v2 table (effort=high, threshold=5 -> 3 subtasks stays native).
  const run2 = { jiraKey: 'PILOT-30', run: 2, workflowId: 'lead/PILOT-30/2', executionId: 'exec-2' };
  const second = await runner.runTriage(run2, task);
  assert.equal(second.pinned.versions.rules, 'stage1-rules@2.0.0');
  assert.equal(second.pinned.versions.routing, 'stage1-routing@2.0.0');
  assert.equal(second.outcome.routing.effort, 'high');

  const reassessed2 = await runner.runPlanReassessment(run2, plan);
  assert.equal(reassessed2.pinned.versions.rules, 'stage1-rules@2.0.0');
  assert.equal(reassessed2.outcome.mode, 'native');

  // Retrospective evaluation log keeps inputs and outcomes for both decision points without duplicates.
  const view1 = await store.readRunTriage(run1);
  assert.equal(view1.decisions.length, 2);
  assert.deepEqual(view1.decisions.map((d) => d.decisionPoint), ['triage', 'execution-mode-reassessment']);
  assert.equal(view1.decisions[0].inputs.jiraKey, 'PILOT-30');
  assert.equal(view1.decisions[1].outcome.mode, 'subagent-driven');
});

test('pinStage1Bundle rejects malformed risk regexes before persisting a pin', async () => {
  const { defaultStage1Bundle, pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { createTriageRunner, inMemoryTriageStore } = await import('../dist/triage-store.js');

  const brokenText = defaultStage1Bundle();
  brokenText.rules.riskTriggers[0].textPatterns.push('[unclosed');
  assert.throws(() => pinStage1Bundle(brokenText), /Invalid textPattern in risk trigger 'authorization'/);

  const brokenPath = defaultStage1Bundle();
  brokenPath.rules.riskTriggers[0].pathPatterns.push('(unclosed');
  assert.throws(() => pinStage1Bundle(brokenPath), /Invalid pathPattern in risk trigger 'authorization'/);

  let current = brokenText;
  const store = inMemoryTriageStore();
  const runner = createTriageRunner(store, () => current);
  const run = { jiraKey: 'PILOT-31', run: 1, workflowId: 'lead/PILOT-31/1', executionId: 'exec-31' };
  const task = { jiraKey: 'PILOT-31', title: 'Regular change', workType: 'standard-feature' };

  await assert.rejects(() => runner.runTriage(run, task), /Invalid textPattern/);
  assert.equal(await store.getPinnedBundle(run), null);

  current = defaultStage1Bundle();
  const recovered = await runner.runTriage(run, task);
  assert.equal(recovered.pinned.versions.rules, 'stage1-rules@1.0.0');

  // Once pinned, a malformed live bundle must not break retries of the already-pinned Run.
  current = brokenText;
  const retriedWithBrokenLive = await runner.runTriage(run, task);
  assert.equal(retriedWithBrokenLive.pinned.bundleSha256, recovered.pinned.bundleSha256);
});

test('secret-files text trigger matches standalone dotenv mentions without affectedPaths', async () => {
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { triageTask } = await import('../dist/triage.js');
  const pinned = pinStage1Bundle();

  const { outcome } = triageTask({
    jiraKey: 'PILOT-32',
    title: 'Update .env.production',
    workType: 'standard-feature',
  }, pinned);

  assert.equal(outcome.risk.isRisky, true);
  assert.equal(outcome.risk.label, 'risk');
  assert.equal(outcome.risk.requiresPlanApproval, true);
  assert.equal(outcome.risk.requiresTestWriter, true);
  assert.deepEqual(
    outcome.risk.matchedTriggers.map((t) => t.id),
    ['secret-files'],
  );
  assert.ok(outcome.risk.matchedTriggers[0].evidence.includes('text:.env.production'));
});

test('blocked routing records the triage decision before rejecting so retrospective evaluation sees why it failed', async () => {
  const { defaultStage1Bundle } = await import('../dist/triage-rules.js');
  const { TriageRoutingError } = await import('../dist/triage.js');
  const { createTriageRunner, inMemoryTriageStore } = await import('../dist/triage-store.js');

  const store = inMemoryTriageStore();
  const runner = createTriageRunner(store, () => defaultStage1Bundle());
  const run = { jiraKey: 'PILOT-33', run: 1, workflowId: 'lead/PILOT-33/1', executionId: 'exec-33' };

  await assert.rejects(
    () => runner.runTriage(run, {
      jiraKey: 'PILOT-33',
      title: 'Update Stripe checkout',
      workType: 'standard-feature',
      project: { confidential: true, permittedProviders: ['unavailable-provider'] },
    }),
    (error) => error instanceof TriageRoutingError && /No permitted model available/.test(error.message),
  );

  const view = await store.readRunTriage(run);
  assert.ok(view);
  assert.equal(view.decisions.length, 1);
  assert.equal(view.decisions[0].decisionPoint, 'triage');
  assert.equal(view.decisions[0].outcome.status, 'blocked');
  assert.equal(view.decisions[0].outcome.risk.isRisky, true);
  assert.ok(view.decisions[0].outcome.routing.skippedCandidates.length > 0);
  assert.match(view.decisions[0].outcome.routing.error, /No permitted model available/);
});


test('native proposed scope checks use the pinned path policy without changing previously risk-labelled plans', async () => {
  const { defaultStage1Bundle } = await import('../dist/triage-rules.js');
  const { createTriageRunner, inMemoryTriageStore, NativePlanRiskScopeError } = await import('../dist/triage-store.js');
  let active = defaultStage1Bundle();
  const runner = createTriageRunner(inMemoryTriageStore(), () => active);
  const run = { jiraKey: 'RISK-40', run: 1, workflowId: 'wf', executionId: 'exec' };
  await runner.runTriage(run, { jiraKey: run.jiraKey, title: 'Add report view' });
  await runner.assertNativePlanRiskScope(run, ['src/report.ts']);
  active = defaultStage1Bundle();
  active.rules.riskTriggers = [];
  await assert.rejects(runner.assertNativePlanRiskScope(run, ['.env.fixture-secret-path']), error =>
    error instanceof NativePlanRiskScopeError && error.reason === 'risk-scope-expanded' && !error.message.includes('.env.fixture-secret-path'));
  active = defaultStage1Bundle();
  const alreadyRisky = { ...run, run: 2 };
  const triage = await runner.runTriage(alreadyRisky, { jiraKey: run.jiraKey, title: 'Update report view', labels: ['risk'] });
  assert.equal(triage.outcome.risk.requiresPlanApproval, true);
  assert.equal(triage.outcome.risk.requiresTestWriter, true);
  await runner.assertNativePlanRiskScope(alreadyRisky, ['db/migrations/009.sql']);
  await assert.rejects(runner.assertNativePlanRiskScope({ ...run, run: 99 }, ['src/report.ts']), error =>
    error instanceof NativePlanRiskScopeError && error.reason === 'risk-scope-unverified');
});
