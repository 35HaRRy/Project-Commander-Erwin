import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pinStage1Bundle } from '../dist/triage-rules.js';
import { triageTask } from '../dist/triage.js';

const jiraKey = 'PILOT-11';
const completeTask = {
  title: 'Add a supervised planning gate',
  description: 'Plan the approved pilot change without editing project code.',
  acceptanceCriteria: ['The Planner emits a validated Task plan'],
  affectedPaths: ['src/planner.ts'],
};

function pinnedPlannerPool(queries, connectionConfig = {}, triageInput = { jiraKey, ...completeTask }) {
  const pinned = pinStage1Bundle();
  const triage = triageTask(triageInput, pinned);
  const pin = {
    workflowId: 'fixture-workflow', executionId: 'fixture-exec', pinnedAt: new Date().toISOString(),
    rulesVersion: pinned.versions.rules, skillsVersion: pinned.versions.skills,
    promptsVersion: pinned.versions.prompts, routingVersion: pinned.versions.routing,
    pinnedBundle: pinned.bundle, bundleSha256: pinned.bundleSha256,
  };
  let savedPlan;
  const pinRow = {
    role: 'planner',
    agent: 'claude-code',
    model: 'Opus',
    account_alias: 'planner@example.test',
    model_provider: 'anthropic',
    account_id: crypto.randomUUID(),
    provider: 'claude-code',
    connection_state: 'available',
    validation_status: 'available',
    billing: { choice: 'subscription' },
    connection_config: connectionConfig,
    capabilities: {
      authentication: { status: 'verified' },
      acp: {
        protocolVersion: 1,
        modelSelection: 'verified',
        availableModels: [{ value: 'Opus', name: 'Opus' }, { value: 'Sonnet', name: 'Sonnet' }],
      },
    },
    validation_sample: { sessionCreated: true, modelSelectionVerified: true },
    decision_key: 'planner-claude-opus',
    tier: 'top',
    execution: { protocol: 'acp', modelConfigId: 'model' },
  };
  return {
    query: async (text, params) => {
      queries.push({ text, params });
      if (/FROM effective_run_agent_assignment_pins/i.test(text)) return { rows: [pinRow] };
      if (/FROM run_pinned_versions/i.test(text)) return { rows: [pin] };
      if (/INSERT INTO skill_invocation_events/i.test(text)) return { rows: [{
        idempotency_key: params[0], jira_key: params[1], run: params[2], project_key: params[3],
        step_number: params[6], step: params[7], role: params[8], skill_name: params[9],
        model: params[10], provider: params[11], occurred_at: params[12],
      }] };
      if (/FROM triage_decisions/i.test(text)) return { rows: [{
        ...pin, jiraKey, run: 1, decisionPoint: 'triage', inputs: triage.inputs, outcome: triage.outcome, decidedAt: new Date().toISOString(),
      }] };
      if (/INSERT INTO task_plans/i.test(text)) {
        savedPlan = {
          workflowId: params[2], executionId: params[3], plannerAgent: params[4], plannerMode: params[5],
          planSha256: params[6], plan: JSON.parse(params[7]), appliedStandards: JSON.parse(params[8]),
          clarity: JSON.parse(params[9]), writeScope: JSON.parse(params[10]), createdAt: new Date().toISOString(),
        };
      }
      if (/FROM task_plans/i.test(text)) return { rows: savedPlan ? [savedPlan] : [] };
      return { rows: [] };
    },
  };
}

test('readiness proceeds directly for a complete Task and applies global standards', async () => {
  const { assessTaskReadiness, resolvePlanningStandards } = await import('../dist/readiness.js');
  const standards = resolvePlanningStandards();
  const assessment = assessTaskReadiness(completeTask, standards);

  assert.equal(assessment.status, 'complete');
  assert.deepEqual(assessment.missing, []);
  assert.equal(assessment.standards.requireAcceptanceCriteria, true);
  assert.ok(assessment.standards.requiredSpecificationSections.includes('Goal'));
  assert.ok(assessment.standards.requiredSpecificationSections.includes('Verification'));
  assert.match(assessment.summary, /complete/i);
});

test('readiness questions missing information and project overrides tighten or relax requirements', async () => {
  const { assessTaskReadiness, resolvePlanningStandards } = await import('../dist/readiness.js');
  const tightened = resolvePlanningStandards({ requireAffectedPaths: true });
  const missing = assessTaskReadiness({
    title: 'Add report filters',
    acceptanceCriteria: ['Filters are testable'],
  }, tightened);

  assert.equal(missing.status, 'missing-information');
  assert.deepEqual(missing.missing.map(({ field }) => field), ['description', 'affectedPaths']);
  assert.match(missing.missing[0].question, /context|scope|constraints/i);
  assert.match(missing.missing[1].question, /files|modules/i);

  const relaxed = resolvePlanningStandards({ requireAcceptanceCriteria: false });
  const withoutCriteria = assessTaskReadiness({
    title: 'Fix copy',
    description: 'A small copy correction with enough context to plan.',
  }, relaxed);
  assert.equal(withoutCriteria.status, 'complete');

  const withProjectSection = resolvePlanningStandards({ additionalSpecificationSections: ['Rollback'] });
  assert.deepEqual(withProjectSection.requiredSpecificationSections, ['Goal', 'Scope', 'Verification', 'Rollback']);
  assert.ok(withProjectSection.plannerInstructions.some((line) => /read-only/i.test(line)));
});

test('an omitted synthetic Task remains a complete simulation fixture', async () => {
  const { assessTaskReadiness, resolvePlanningStandards } = await import('../dist/readiness.js');
  const assessment = assessTaskReadiness(undefined, resolvePlanningStandards());
  assert.equal(assessment.status, 'complete');
  assert.deepEqual(assessment.missing, []);
});

test('planner output contains only specification, acceptance criteria, subtasks and intended files', async () => {
  const { assertExecutableSubtaskGraph, createTaskPlan, validatePlannerOutput } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const standards = resolvePlanningStandards({ additionalSpecificationSections: ['Rollback'] });
  const plan = createTaskPlan({
    jiraKey,
    task: completeTask,
    standards,
    clarity: { action: 'grill', answer: 'Use the existing PostgreSQL event log.' },
    planFixture: { subtasks: [{ id: 'write-plan', files: ['src/planner.ts'] }] },
  });

  assert.deepEqual(Object.keys(plan).sort(), [
    'acceptanceCriteria', 'intendedFiles', 'specification', 'subtasks',
  ]);
  assert.deepEqual(validatePlannerOutput(plan), plan);
  assert.equal(plan.acceptanceCriteria[0], completeTask.acceptanceCriteria[0]);
  assert.equal(plan.intendedFiles[0], 'src/planner.ts');
  assert.match(plan.specification, /## Goal/);
  assert.match(plan.specification, /## Verification/);
  assert.match(plan.specification, /## Rollback/);
  assert.match(plan.specification, /PostgreSQL event log/);

  assert.throws(() => validatePlannerOutput({ ...plan, implementationNotes: 'not allowed' }), /unsupported field/);
  assert.throws(() => validatePlannerOutput({ ...plan, intendedFiles: [] }), /at least one intended file/);
  assert.throws(() => validatePlannerOutput({ ...plan, intendedFiles: ['../outside.ts'] }), /project-relative/);
  assert.throws(() => validatePlannerOutput({
    ...plan,
    subtasks: [{ id: 'write-plan', files: ['src/not-declared.ts'] }],
  }), /not declared in intendedFiles/);
  const legacyDanglingPlan = validatePlannerOutput({
    ...plan,
    subtasks: [{ id: 'write-plan', dependsOn: ['missing-research'] }],
  });
  assert.throws(() => assertExecutableSubtaskGraph(legacyDanglingPlan.subtasks), /unknown dependency/);
  assert.throws(() => assertExecutableSubtaskGraph([
    { id: 'write-plan', dependsOn: ['review-plan'] },
    { id: 'review-plan', dependsOn: ['write-plan'] },
  ]), /dependency cycle/);
});

test('planner write scope permits only the four specification artifacts under specs/<JIRA-KEY>', async () => {
  const { assertPlannerWriteScope } = await import('../dist/planner.js');
  const allowed = [
    `specs/${jiraKey}/specification.md`,
    `specs/${jiraKey}/acceptance-criteria.md`,
    `specs/${jiraKey}/subtasks.md`,
    `specs/${jiraKey}/intended-files.json`,
  ];
  assert.deepEqual(assertPlannerWriteScope(allowed, jiraKey), allowed);
  assert.throws(() => assertPlannerWriteScope(['src/planner.ts'], jiraKey), /outside the Planner write scope/);
  assert.throws(() => assertPlannerWriteScope([`specs/${jiraKey}/implementation.ts`], jiraKey), /outside the Planner write scope/);
  assert.throws(() => assertPlannerWriteScope([`specs/OTHER-1/specification.md`], jiraKey), /outside the Planner write scope/);
});

test('task plan store persists one immutable validated plan per Run with applied standards', async () => {
  const { createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const { inMemoryTaskPlanStore } = await import('../dist/planner-store.js');
  const standards = resolvePlanningStandards();
  const plan = createTaskPlan({ jiraKey, task: completeTask, standards });
  const run = { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: 'exec-plan' };
  const store = inMemoryTaskPlanStore();

  const saved = await store.savePlan(run, {
    plan,
    plannerAgent: 'claude-code',
    plannerMode: 'acp',
    appliedStandards: standards,
    clarity: { status: 'complete', action: null, answer: null },
  });
  assert.equal(saved.plannerAgent, 'claude-code');
  assert.match(saved.planSha256, /^[a-f0-9]{64}$/);
  assert.equal(saved.appliedStandards.requireAcceptanceCriteria, true);

  await store.savePlan(run, {
    plan: { ...plan, specification: 'mutated' },
    plannerAgent: 'claude-code',
    plannerMode: 'acp',
    appliedStandards: standards,
    clarity: { status: 'complete', action: null, answer: null },
  });
  const read = await store.readPlan({ jiraKey, run: 1 });
  assert.equal(read.plan.specification, plan.specification);
  assert.equal(read.planSha256, saved.planSha256);
});


test('planner standards enforcement accepts heading whitespace and rejects plural lookalikes', async () => {
  const { assertPlanUsesStandards, createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const standards = resolvePlanningStandards();
  const plan = createTaskPlan({ jiraKey, task: completeTask, standards });
  const spaced = { ...plan, specification: plan.specification.replace('## Goal\n', '  ##  Goal   \n') };
  assert.equal(assertPlanUsesStandards(spaced, standards), spaced);
  assert.throws(() => assertPlanUsesStandards({
    ...plan,
    specification: plan.specification.replace('## Goal\n', '## Goals\n'),
  }, standards), /missing required specification section Goal/);
  assert.throws(() => assertPlanUsesStandards({
    ...plan,
    specification: plan.specification.replace('## Goal\n', '    ## Goal\n'),
  }, standards), /missing required specification section Goal/);
});

test('Claude planning is refused when the project excludes anthropic', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const { chmod, mkdtemp, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const standards = resolvePlanningStandards();
  const binDir = await mkdtemp(join(tmpdir(), 'erwin-planner-excluded-'));
  const adapterBin = join(binDir, 'claude-agent-acp');
  await writeFile(adapterBin, '#!/bin/sh\nexit 0\n');
  await chmod(adapterBin, 0o755);
  const queries = [];
  const pool = pinnedPlannerPool(queries, { command: adapterBin, args: [] });
  const activities = createActivities(pool, undefined, {
    command: adapterBin,
    env: { PC_ERWIN_ALLOWED_ADAPTER_DIRS: binDir },
  });
  const task = { ...completeTask, project: { permittedProviders: ['openai'] } };
  const run = { jiraKey, run: 2, workflowId: `lead/${jiraKey}/2`, executionId: 'exec-provider' };
  const clarity = { assessment: { status: 'complete', missing: [], standards, summary: 'complete' } };

  await assert.rejects(
    () => activities.produceTaskPlan(run, 3, task, undefined, clarity),
    (error) => error.type === 'PlannerAssignmentInvalid',
  );
  assert.match(String(queries.at(-1).params.at(-1)), /does not permit 'anthropic'/i);
});


test('workspace artifacts follow the first stored plan across planning retries', async () => {
  const { createTaskPlan } = await import('../dist/planner.js');
  const { writeTaskPlanArtifacts } = await import('../dist/claude-planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const { inMemoryTaskPlanStore } = await import('../dist/planner-store.js');
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const standards = resolvePlanningStandards();
  const first = createTaskPlan({ jiraKey, task: completeTask, standards });
  const retry = { ...first, specification: first.specification.replace('Do the planned work.', 'A different retry plan.') };
  const run = { jiraKey, run: 3, workflowId: `lead/${jiraKey}/3`, executionId: 'exec-retry' };
  const store = inMemoryTaskPlanStore();
  await store.savePlan(run, {
    plan: first,
    plannerAgent: 'claude-code',
    plannerMode: 'acp',
    appliedStandards: standards,
    clarity: { status: 'complete', action: null, answer: null },
  });
  const stored = await store.savePlan(run, {
    plan: retry,
    plannerAgent: 'claude-code',
    plannerMode: 'acp',
    appliedStandards: standards,
    clarity: { status: 'complete', action: null, answer: null },
  });
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-plan-artifacts-'));
  await writeTaskPlanArtifacts(cwd, jiraKey, stored.plan);
  assert.equal(await readFile(join(cwd, `specs/${jiraKey}/specification.md`), 'utf8'), `${first.specification}\n`);
});


test('artifact publication failure happens before the plan is stored', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const { createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp, mkdir, symlink, writeFile, chmod } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const standards = resolvePlanningStandards();
  const plan = createTaskPlan({ jiraKey, task: completeTask, standards });
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-planner-blocked-'));
  const adapterBin = join(cwd, 'claude-agent-acp');
  await writeFile(
    adapterBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} planner /dev/null unused-file fake-planner "$FAKE_ACP_PLAN_JSON"\n`,
  );
  await chmod(adapterBin, 0o755);
  await writeFile(join(cwd, 'package.json'), '{"name":"planner-workspace"}\n');
  await mkdir(join(cwd, 'src'));
  await mkdir(join(cwd, 'specs'));
  await symlink('../src', join(cwd, `specs/${jiraKey}`), 'dir');
  const queries = [];
  const pool = pinnedPlannerPool(queries, {
    command: adapterBin,
    args: [],
    configHome: `/tmp/erwin-planner-unit-${jiraKey}`,
  });
  const activities = createActivities(pool, undefined, {
    command: adapterBin,
    args: [],
    cwd,
    env: {
      ...process.env,
      PC_ERWIN_ALLOWED_ADAPTER_DIRS: cwd,
      PC_ERWIN_ALLOWED_CONFIG_HOMES: '/tmp',
      FAKE_ACP_PLAN_JSON: JSON.stringify(plan),
    },
  });
  const run = { jiraKey, run: 4, workflowId: `lead/${jiraKey}/4`, executionId: 'exec-blocked-artifact' };
  const clarity = { assessment: { status: 'complete', missing: [], standards, summary: 'complete' } };

  await assert.rejects(
    () => activities.produceTaskPlan(run, 3, { ...completeTask, project: { confidential: true, permittedProviders: ['anthropic'] } }, undefined, clarity),
    /linked directories/,
  );
  assert.ok(!queries.some(({ text }) => /INSERT INTO task_plans/i.test(text)), 'the plan must not be stored before artifact publication');
});

test('the Claude planner prompt requires the four scoped artifacts without allowing other writes', async () => {
  const { createClaudePlannerPrompt } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const prompt = createClaudePlannerPrompt({ jiraKey, task: completeTask, standards: resolvePlanningStandards() });
  assert.match(prompt, /write exactly the four scoped planning artifacts/i);
  assert.match(prompt, /specs\/PILOT-11\/specification\.md/);
  assert.match(prompt, /specs\/PILOT-11\/acceptance-criteria\.md/);
  assert.match(prompt, /specs\/PILOT-11\/subtasks\.md/);
  assert.match(prompt, /specs\/PILOT-11\/intended-files\.json/);
  assert.match(prompt, /do not edit any other file/i);
  assert.doesNotMatch(prompt, /do not edit files/i);
  const scheduledPrompt = createClaudePlannerPrompt({
    jiraKey,
    task: completeTask,
    standards: resolvePlanningStandards(),
    requiredFiles: ['src/reporting/report.ts'],
  });
  assert.match(scheduledPrompt, /Scheduler-authoritative intended files/);
  assert.match(scheduledPrompt, /exactly these files, no more and no fewer/);
});

test('planner standards enforcement rejects output missing a project-required specification section', async () => {
  const { assertPlanUsesStandards, createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const standards = resolvePlanningStandards({ additionalSpecificationSections: ['Rollback'] });
  const plan = createTaskPlan({ jiraKey, task: completeTask, standards });
  assert.equal(assertPlanUsesStandards(plan, standards), plan);
  assert.throws(() => assertPlanUsesStandards({
    ...plan,
    specification: plan.specification.replace('## Rollback', '## Notes'),
  }, standards), /missing required specification section Rollback/);
});

test('scheduler planned files replace the synthetic fallback as the planner file list', async () => {
  const { assertTaskPlanUsesRequiredFiles, createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const standards = resolvePlanningStandards();
  const plan = createTaskPlan({ jiraKey, standards, requiredFiles: ['src/reporting/report.ts'] });
  assert.deepEqual(plan.intendedFiles, ['src/reporting/report.ts']);
  assert.deepEqual(plan.subtasks[0].files, ['src/reporting/report.ts']);
  const withAffectedPaths = createTaskPlan({
    jiraKey,
    standards,
    task: { affectedPaths: ['src/payments/ledger.ts'] },
    requiredFiles: ['src/reporting/report.ts'],
  });
  assert.deepEqual(withAffectedPaths.intendedFiles, ['src/reporting/report.ts']);
  assert.doesNotThrow(() => assertTaskPlanUsesRequiredFiles(plan, ['src/reporting/report.ts']));
  assert.throws(
    () => assertTaskPlanUsesRequiredFiles(plan, ['src/payments/ledger.ts']),
    /exactly match the scheduler plannedFiles/,
  );
});


test('large scheduler reservations are split into sequenced valid simulated subtasks', async () => {
  const { createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const requiredFiles = Array.from({ length: 101 }, (_, index) => `src/reporting/report-${index + 1}.ts`);
  const plan = createTaskPlan({ jiraKey, standards: resolvePlanningStandards(), requiredFiles });
  assert.equal(plan.intendedFiles.length, 101);
  assert.equal(plan.subtasks.length, 2);
  assert.equal(plan.subtasks[0].files.length, 100);
  assert.deepEqual(plan.subtasks[1].files, ['src/reporting/report-101.ts']);
  assert.deepEqual(plan.subtasks[1].dependsOn, ['implement-task']);

  const { defaultStage1Bundle, pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { reassessExecutionMode, triageTask } = await import('../dist/triage.js');
  const table = defaultStage1Bundle();
  table.rules.executionMode.minIndependentSubtasks = 1;
  const pinned = pinStage1Bundle(table);
  const triageOutcome = triageTask({ jiraKey, title: 'Large reporting update', workType: 'standard-feature' }, pinned).outcome;
  assert.equal(reassessExecutionMode(triageOutcome, { subtasks: plan.subtasks }, pinned).outcome.mode, 'native');
});


test('a native Planner cannot bypass the initial human risk gate by adding a sensitive intended path omitted from subtasks', async (t) => {
  const { createActivities } = await import('../dist/activities.js');
  const { createTaskPlan } = await import('../dist/planner.js');
  const { resolvePlanningStandards } = await import('../dist/readiness.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp, mkdir, writeFile, chmod, stat, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const standards = resolvePlanningStandards();
  const originalTask = { ...completeTask, description: 'An ordinary display change.', project: { confidential: true, permittedProviders: ['anthropic'] } };
  const benignPlan = createTaskPlan({ jiraKey, task: originalTask, standards });
  const widened = { ...benignPlan, intendedFiles: [...benignPlan.intendedFiles, '.env.fixture-secret-path'] };
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-planner-risk-scope-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const adapterBin = join(cwd, 'claude-agent-acp');
  await writeFile(adapterBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} planner /dev/null unused-file fake-planner "$FAKE_ACP_PLAN_JSON"\n`);
  await chmod(adapterBin, 0o755);
  await writeFile(join(cwd, 'package.json'), '{"name":"planner-workspace"}\n');
  await mkdir(join(cwd, 'src'));
  const run = { jiraKey, run: 5, workflowId: 'lead/risk-scope', executionId: 'exec-risk-scope' };
  const queries = [];
  const pool = pinnedPlannerPool(queries, { command: adapterBin, args: [], configHome: '/tmp/erwin-planner-risk-scope-config' }, { jiraKey, ...originalTask });
  const activities = createActivities(pool, undefined, {
    command: adapterBin, cwd, env: { ...process.env, PC_ERWIN_ALLOWED_ADAPTER_DIRS: cwd, PC_ERWIN_ALLOWED_CONFIG_HOMES: '/tmp', FAKE_ACP_PLAN_JSON: JSON.stringify(widened) },
  });
  const clarity = { assessment: { status: 'complete', missing: [], standards, summary: 'complete' } };
  assert.equal(triageTask({ jiraKey, ...originalTask }, pinStage1Bundle()).outcome.risk.isRisky, false);
  await assert.rejects(
    () => activities.produceTaskPlan(run, 3, originalTask, undefined, clarity),
    error => error.type === 'PlannerOutputInvalid' && /risk scope/i.test(error.message) && !error.message.includes('.env.fixture-secret-path'),
  );
  assert.ok(!queries.some(({ text }) => /INSERT INTO task_plans/i.test(text)), 'unsafe scope must not be stored or reused');
  await assert.rejects(stat(join(cwd, 'specs', jiraKey, 'specification.md')), { code: 'ENOENT' });

  // Simulate a previously persisted native plan produced by the older worker.
  // Even a retry must reject it before publishing/returning the old scope.
  const legacyPool = { query: async (sql, params) => /FROM task_plans/i.test(sql)
    ? { rows: [{
      ...run, plannerAgent: 'claude-code', plannerMode: 'acp', planSha256: 'a'.repeat(64),
      plan: widened, appliedStandards: standards, clarity: { status: 'complete', action: null, answer: null },
      writeScope: [], createdAt: new Date().toISOString(),
    }] }
    : pool.query(sql, params) };
  const legacy = createActivities(legacyPool, undefined, { cwd });
  await assert.rejects(
    () => legacy.produceTaskPlan(run, 3, originalTask, undefined, clarity),
    error => error.type === 'PlannerOutputInvalid' && /risk scope/i.test(error.message) && !error.message.includes('.env.fixture-secret-path'),
  );
  await assert.rejects(stat(join(cwd, 'specs', jiraKey, 'specification.md')), { code: 'ENOENT' });
});
