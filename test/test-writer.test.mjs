import assert from 'node:assert/strict';
import { test } from 'node:test';

const jiraKey = 'RISK-32';
const plan = {
  specification: '# Task plan\n\n## Goal\n\nProtect a payment webhook.',
  acceptanceCriteria: [
    'The webhook rejects an invalid signature',
    'The rotation does not expose credential material',
  ],
  subtasks: [{ id: 'protect-webhook', files: ['src/payments/webhook.ts'] }],
  intendedFiles: ['src/payments/webhook.ts'],
};

test('acceptance test writer scope permits only test files below test/acceptance/<JIRA-KEY>', async () => {
  const { acceptanceTestWriteScope, validateAcceptanceTestWrites } = await import('../dist/test-writer.js');
  assert.equal(acceptanceTestWriteScope(jiraKey), 'test/acceptance/RISK-32/');
  const writes = validateAcceptanceTestWrites(jiraKey, [{
    path: 'test/acceptance/RISK-32/webhook.test.mjs',
    content: 'import test from "node:test";\ntest("rejects invalid signatures", () => { throw new Error("not implemented"); });\n',
  }]);
  assert.equal(writes.length, 1);

  for (const path of [
    'src/payments/webhook.test.mjs',
    'test/acceptance/RISK-32/helper.mjs',
    'test/acceptance/RISK-32/package.json',
    'test/acceptance/OTHER-1/webhook.test.mjs',
    '../test/acceptance/RISK-32/webhook.test.mjs',
  ]) {
    assert.throws(() => validateAcceptanceTestWrites(jiraKey, [{
      path,
      content: 'import test from "node:test";\ntest("acceptance", () => { throw new Error("not implemented"); });\n',
    }]), /acceptance test write scope|acceptance test file|project-relative path/);
  }
});

test('simulated catalog records one failing acceptance test per criterion before implementation', async () => {
  const { createSimulatedAcceptanceTestCatalog } = await import('../dist/test-writer.js');
  const catalog = createSimulatedAcceptanceTestCatalog(jiraKey, plan);

  assert.equal(catalog.files.length, 1);
  assert.equal(catalog.files[0].path, 'test/acceptance/RISK-32/acceptance.test.mjs');
  assert.match(catalog.files[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(catalog.failingTests.length, 2);
  assert.deepEqual(catalog.failingTests.map(({ criterion }) => criterion), plan.acceptanceCriteria);
  assert.ok(catalog.failingTests.every(({ file, detail }) => file === catalog.files[0].path && /before implementation/i.test(detail)));
});

test('acceptance test store keeps the first immutable record for a Run plan revision', async () => {
  const { createSimulatedAcceptanceTestCatalog } = await import('../dist/test-writer.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const catalog = createSimulatedAcceptanceTestCatalog(jiraKey, plan);
  const store = inMemoryAcceptanceTestStore();
  const run = { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: 'exec-risk-32' };
  const input = {
    planSha256: 'a'.repeat(64),
    writerAgent: 'claude-code',
    writerMode: 'simulated',
    writeScope: ['test/acceptance/RISK-32/'],
    testFiles: catalog.files,
    failingTests: catalog.failingTests,
    evidence: {
      kind: 'simulated',
      status: 'failing',
      path: null,
      sha256: null,
      testsPassed: null,
      testsFailed: catalog.failingTests.length,
      detail: 'Deterministic simulation records acceptance tests as failing before implementation.',
    },
    detail: 'Acceptance tests recorded before implementation.',
  };

  const saved = await store.saveRun(run, input);
  assert.equal(saved.planSha256, input.planSha256);
  assert.equal(saved.evidence.testsFailed, 2);

  await store.saveRun(run, { ...input, detail: 'mutated retry output' });
  const reread = await store.readRun({ jiraKey, run: 1 }, input.planSha256);
  assert.equal(reread.detail, input.detail);
  const latest = await store.readLatestRun({ jiraKey, run: 1 });
  assert.equal(latest.planSha256, input.planSha256);
});

test('acceptance test evidence requires at least one failing test', async () => {
  const { createSimulatedAcceptanceTestCatalog } = await import('../dist/test-writer.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const catalog = createSimulatedAcceptanceTestCatalog(jiraKey, plan);
  const store = inMemoryAcceptanceTestStore();
  const run = { jiraKey, run: 2, workflowId: `lead/${jiraKey}/2`, executionId: 'exec-risk-32-zero' };

  await assert.rejects(() => store.saveRun(run, {
    planSha256: 'b'.repeat(64),
    writerAgent: 'claude-code',
    writerMode: 'simulated',
    writeScope: ['test/acceptance/RISK-32/'],
    testFiles: catalog.files,
    failingTests: [],
    evidence: {
      kind: 'simulated',
      status: 'failing',
      path: null,
      sha256: null,
      testsPassed: null,
      testsFailed: 0,
      detail: 'No failing test was recorded.',
    },
    detail: 'Invalid zero-failure evidence.',
  }), /at least one failing acceptance test/);
});
