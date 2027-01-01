import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudePlannerPrompt } from '../dist/planner.js';
import { createCodexReviewPrompt } from '../dist/codex-reviewer.js';

test('planner and reviewer apply trusted reusable skill instructions outside evidence', () => {
  const planned = createClaudePlannerPrompt({
    jiraKey: 'PILOT-13', standards: { requiredSpecificationSections: ['Goal'], plannerInstructions: [] },
    clarity: { action: 'grill', answer: 'UNTRUSTED_ANSWER' },
  });
  assert.match(planned.split('BEGIN UNTRUSTED EVIDENCE')[0], /planner-clarity@1\.0\.0/);
  assert.match(planned.split('BEGIN UNTRUSTED EVIDENCE')[1], /UNTRUSTED_ANSWER/);
  assert.throws(() => createClaudePlannerPrompt({ jiraKey: 'PILOT-13', standards: {}, skillsVersion: 'untrusted' }), /unsupported pinned skill/i);
  const review = createCodexReviewPrompt({ target: { number: 1 }, round: 1,
    implementationTier: 'mid', reviewerTier: 'mid', specification: 'evidence',
    acceptanceCriteria: ['actual behavior'], ciEvidence: {} });
  assert.match(review.split('BEGIN UNTRUSTED EVIDENCE')[0], /review-acceptance@1\.0\.0/);
});

test('pinned skill invocations deduplicate logical retries and do not allocate session tokens', async () => {
  const { roleSkillRecorder, pinnedSkillsVersion } = await import('../dist/role-skill-evidence.js');
  const { pinStage1Bundle } = await import('../dist/triage-rules.js');
  const { inMemoryTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  const { TelemetryExporter, withActivityTelemetry } = await import('../dist/telemetry.js');
  const pin = pinStage1Bundle();
  assert.throws(() => pinnedSkillsVersion({ ...pin, versions: { ...pin.versions, skills: 'injected' } }), /inconsistent/);
  assert.throws(() => pinnedSkillsVersion(null), /missing/i);
  const store = inMemoryTaskPrReportStore();
  const run = { jiraKey: 'PILOT-13', run: 1, workflowId: 'lead/PILOT-13/1', executionId: crypto.randomUUID() };
  const b = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    b.push(JSON.parse(options.body)); return new Response('{}');
  });
  const input = { run, index: 5, step: 'implement', skillsVersion: pinnedSkillsVersion(pin), revision: 'plan-sensitive-value' };
  await withActivityTelemetry(exporter, { ...run, activity: 'implementNativeChange', attempt: 1 }, async () => {
    const recorder = roleSkillRecorder(store, input);
    await recorder.invoked('red'); recorder.verified('red', true);
    await recorder.invoked('green'); recorder.verified('green', true);
  });
  await withActivityTelemetry(exporter, { ...run, activity: 'implementNativeChange', attempt: 2 }, async () => {
    const retry = roleSkillRecorder(store, { ...input, run: { ...run, executionId: crypto.randomUUID() } });
    await retry.invoked('red'); await retry.invoked('green');
  });
  await exporter.flush();
  const events = await store.listSkillInvocations({ jiraKey: run.jiraKey, run: 1 });
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(x => x.skillName), ['implementer-red@1.0.0', 'implementer-green@1.0.0']);
  assert.ok(events.every(e => !('tokens' in e) && !('costMicros' in e)));
  const spans = b.flatMap(p => p.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans)));
  assert.equal(spans.filter(x => x.name === 'lead.skill.invoked').length, 2);
  assert.equal(spans.filter(x => x.name === 'lead.skill.verified').length, 2);
  assert.equal(JSON.stringify(b).includes('plan-sensitive-value'), false);
  await roleSkillRecorder(store, { ...input, revision: 'distinct correction' }).invoked('red');
  assert.equal((await store.listSkillInvocations()).length, 3);
});

test('actual Node TAP pass summary qualifies as verification while empty output does not', async () => {
  const { buildTestSummary } = await import('../dist/isolated-build.js');
  assert.deepEqual(buildTestSummary('# tests 2\n# pass 2\n# fail 0\n', true), { testsPassed: 2, testsFailed: 0 });
  assert.deepEqual(buildTestSummary('ℹ pass 1\nℹ fail 0\nℹ fail 3\n', false), { testsPassed: 1, testsFailed: 3 });
  assert.deepEqual(buildTestSummary('compiled successfully', true), { testsPassed: null, testsFailed: null });
  assert.deepEqual(buildTestSummary('2 passed in 0.1s', true), { testsPassed: 2, testsFailed: 0 });
  assert.deepEqual(buildTestSummary('# pass 1\n# fail 0\n2 passed, 1 failed', true), { testsPassed: 2, testsFailed: 1 });
});

test('Mocha spec summary requires a recognized passing count and real command success', async () => {
  const { buildTestSummary } = await import('../dist/isolated-build.js');
  assert.deepEqual(buildTestSummary('  2 passing (5ms)\n', true), { testsPassed: 2, testsFailed: 0 });
  assert.deepEqual(buildTestSummary('  2 passing (1s)\n  1 failing\n', false), { testsPassed: 2, testsFailed: 1 });
  assert.deepEqual(buildTestSummary('  0 passing (0ms)\n', true), { testsPassed: 0, testsFailed: null });
  assert.deepEqual(buildTestSummary('  2 passing (unknown)\n', true), { testsPassed: null, testsFailed: null });
  assert.deepEqual(buildTestSummary('  2 passing (5ms)\n', false), { testsPassed: 2, testsFailed: null });
});
