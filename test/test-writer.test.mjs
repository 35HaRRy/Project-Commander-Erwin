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

test('Claude Test writer stages only scoped acceptance tests and leaves publication to the host', async () => {
  const { runClaudeCodeTestWriter } = await import('../dist/claude-test-writer.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp, readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-test-writer-acp-'));
  await writeFile(join(cwd, 'package.json'), '{"name":"fixture-target"}\n');

  const result = await runClaudeCodeTestWriter({
    command: process.execPath,
    args: [fixture, 'test-writer'],
    cwd,
    env: {
      ...process.env,
      FAKE_ACP_TEST_FILE: 'test/acceptance/RISK-32/webhook.test.mjs',
      FAKE_ACP_TEST_CONTENT: 'import test from "node:test";\ntest("rejects invalid signatures", () => { throw new Error("not implemented"); });\n',
    },
    jiraKey,
    prompt: 'write the acceptance tests',
  });

  assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0].path, 'test/acceptance/RISK-32/webhook.test.mjs');
  assert.equal(result.catalog.files[0].path, result.writes[0].path);
  assert.equal(result.catalog.failingTests.length, 1);
  await assert.rejects(() => readFile(join(cwd, result.writes[0].path), 'utf8'), /ENOENT/);
});

test('acceptance test publication writes validated tests without following linked directories', async () => {
  const { validateAcceptanceTestWrites, writeAcceptanceTestFiles } = await import('../dist/test-writer.js');
  const { mkdtemp, mkdir, readFile, symlink, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-test-writer-publish-'));
  const writes = validateAcceptanceTestWrites(jiraKey, [{
    path: 'test/acceptance/RISK-32/webhook.test.mjs',
    content: 'import test from "node:test";\ntest("rejects invalid signatures", () => { throw new Error("not implemented"); });\n',
  }]);

  await writeAcceptanceTestFiles(cwd, jiraKey, writes);
  assert.match(await readFile(join(cwd, writes[0].path), 'utf8'), /rejects invalid signatures/);

  const linked = await mkdtemp(join(tmpdir(), 'erwin-test-writer-linked-'));
  await mkdir(join(linked, 'test/acceptance', 'RISK-32'), { recursive: true });
  await mkdir(join(linked, 'src'), { recursive: true });
  await writeFile(join(linked, 'src', 'outside'), 'outside');
  await symlink(join(linked, 'src'), join(linked, 'test/acceptance/RISK-32/link'), 'dir');
  await assert.rejects(() => writeAcceptanceTestFiles(linked, jiraKey, [{
    path: 'test/acceptance/RISK-32/link/webhook.test.mjs',
    content: writes[0].content,
  }]), /linked directories|outside the acceptance test write scope/);
  await assert.rejects(() => writeAcceptanceTestFiles(linked, jiraKey, [{
    path: 'test/acceptance/RISK-32/link/nested/webhook.test.mjs',
    content: writes[0].content,
  }]), /linked directories|outside the acceptance test write scope/);
  const { stat } = await import('node:fs/promises');
  await assert.rejects(() => stat(join(linked, 'src', 'nested')), /ENOENT/);
});

test('Test writer activity stores deterministic failing evidence once per plan revision', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const store = inMemoryAcceptanceTestStore();
  const activities = createTestWriterActivities(null, {}, store);
  const planSha256 = 'd'.repeat(64);
  const produced = {
    record: {
      jiraKey,
      run: 1,
      workflowId: `lead/${jiraKey}/1`,
      executionId: 'exec-test-writer',
      plannerAgent: 'claude-code',
      plannerMode: 'simulated',
      planSha256,
      plan,
      appliedStandards: {},
      clarity: { status: 'complete', action: null, answer: null },
      writeScope: [],
      createdAt: new Date(0).toISOString(),
    },
    reassessment: { mode: 'subagent-driven' },
  };
  const run = { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: 'exec-test-writer' };

  const first = await activities.writeAcceptanceTests(run, 5, produced);
  assert.equal(first.writerMode, 'simulated');
  assert.equal(first.evidence.status, 'failing');
  assert.equal(first.evidence.testsFailed, plan.acceptanceCriteria.length);
  const retry = await activities.writeAcceptanceTests(run, 5, produced);
  assert.equal(retry.createdAt, first.createdAt);
  assert.equal((await store.readRun({ jiraKey, run: 1 }, planSha256)).detail, first.detail);
});

test('Test writer activity publishes ACP tests before running the test-writer isolated build', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const repository = await mkdtemp(join(tmpdir(), 'erwin-test-writer-repo-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-test-writer-workspaces-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repository });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repository });
  const initialHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
  const planSha256 = 'e'.repeat(64);
  const produced = {
    record: {
      jiraKey,
      run: 2,
      workflowId: `lead/${jiraKey}/2`,
      executionId: 'exec-test-writer-acp',
      plannerAgent: 'claude-code',
      plannerMode: 'simulated',
      planSha256,
      plan,
      appliedStandards: {},
      clarity: { status: 'complete', action: null, answer: null },
      writeScope: [],
      createdAt: new Date(0).toISOString(),
    },
    reassessment: { mode: 'subagent-driven' },
  };
  const run = { jiraKey, run: 2, workflowId: `lead/${jiraKey}/2`, executionId: 'exec-test-writer-acp' };
  const builds = [];

  const activities = createTestWriterActivities(null, {
    command: process.execPath,
    args: [fixture, 'test-writer'],
    env: {
      ...process.env,
      FAKE_ACP_TEST_FILE: 'test/acceptance/RISK-32/webhook.test.mjs',
      FAKE_ACP_TEST_CONTENT: 'import test from "node:test";\ntest("acceptance fixture", () => { throw new Error("not implemented"); });\n',
    },
    repositoryPath: repository,
    workspaceRoot,
    buildRunner: async (input) => {
      builds.push(input);
      return {
        status: 'failed',
        steps: [{
          phase: 'build',
          stdout: 'not ok 1 - acceptance fixture\n  at TestContext.<anonymous> (file:///worktree/test/acceptance/RISK-32/webhook.test.mjs:2:1)\n',
          stderr: '',
        }],
        evidence: { path: '/evidence/test-writer.json', sha256: 'f'.repeat(64), summary: { testsPassed: 0, testsFailed: 1 } },
        failure: { step: 'build', exitCode: 1, detail: 'one acceptance test failed' },
      };
    },
  }, inMemoryAcceptanceTestStore());

  const record = await activities.writeAcceptanceTests(run, 5, produced, { project: { confidential: true, permittedProviders: ['anthropic'] } });
  assert.equal(record.writerMode, 'acp');
  assert.equal(record.evidence.kind, 'isolated-build');
  assert.equal(record.evidence.testsFailed, 1);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].role, 'test-writer');
  assert.notEqual(builds[0].ref, initialHead, 'the build must include the written tests');
  assert.equal(builds[0].ref, record.evidence.workspaceRevision.commitSha);
  const written = await readFile(join(workspaceRoot, jiraKey, '2', 'test-writer', 'worktree', 'test/acceptance/RISK-32/webhook.test.mjs'), 'utf8');
  assert.match(written, /acceptance fixture/);
  const worktree = join(workspaceRoot, jiraKey, '2', 'test-writer', 'worktree');
  await rm(worktree, { recursive: true, force: true });
  const recovered = await activities.writeAcceptanceTests(run, 5, produced, { project: { confidential: true, permittedProviders: ['anthropic'] } });
  assert.deepEqual(recovered, record);
  assert.equal(builds.length, 1);
  assert.equal(await readFile(join(worktree, 'test/acceptance/RISK-32/webhook.test.mjs'), 'utf8'), written);
});

test('the shared activity registry exposes the acceptance Test writer activity', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const pool = { query: async () => ({ rows: [] }) };
  const activities = createActivities(pool);
  assert.equal(typeof activities.writeAcceptanceTests, 'function');
});

test('Test writer registers its worktree artifact even when the ACP writer fails before the build', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const repository = await mkdtemp(join(tmpdir(), 'erwin-test-writer-artifact-repo-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-test-writer-artifact-workspaces-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repository });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repository });
  const artifacts = [];
  const activities = createTestWriterActivities(null, {
    command: '/definitely/missing-test-writer-acp',
    repositoryPath: repository,
    workspaceRoot,
    artifactRegistrar: async (artifact) => { artifacts.push(artifact); },
  }, inMemoryAcceptanceTestStore());
  const produced = {
    record: {
      jiraKey,
      run: 3,
      workflowId: `lead/${jiraKey}/3`,
      executionId: 'exec-test-writer-artifact',
      plannerAgent: 'claude-code',
      plannerMode: 'simulated',
      planSha256: 'f'.repeat(64),
      plan,
      appliedStandards: {},
      clarity: { status: 'complete', action: null, answer: null },
      writeScope: [],
      createdAt: new Date(0).toISOString(),
    },
    reassessment: { mode: 'subagent-driven' },
  };

  await assert.rejects(() => activities.writeAcceptanceTests({
    jiraKey, run: 3, workflowId: `lead/${jiraKey}/3`, executionId: 'exec-test-writer-artifact',
  }, 5, produced, { project: { confidential: true, permittedProviders: ['anthropic'] } }), /Acceptance test writer failed/);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].artifactType, 'worktree');
  assert.equal(artifacts[0].detail.role, 'test-writer');
});

test('acceptance test publication is idempotent but does not overwrite different existing tests', async () => {
  const { writeAcceptanceTestFiles } = await import('../dist/test-writer.js');
  const { mkdir, mkdtemp, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-test-writer-overwrite-'));
  const path = 'test/acceptance/RISK-32/existing.test.mjs';
  const original = 'import test from "node:test";\ntest("existing", () => { throw new Error("original"); });\n';
  await mkdir(join(cwd, 'test/acceptance/RISK-32'), { recursive: true });
  await writeFile(join(cwd, path), original);

  await writeAcceptanceTestFiles(cwd, jiraKey, [{ path, content: original }]);
  await assert.rejects(() => writeAcceptanceTestFiles(cwd, jiraKey, [{
    path,
    content: 'import test from "node:test";\ntest("replacement", () => { throw new Error("replacement"); });\n',
  }]), /must not overwrite an existing acceptance test/);
});

test('acceptance test evidence count must match the recorded failing tests', async () => {
  const { createSimulatedAcceptanceTestCatalog } = await import('../dist/test-writer.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const catalog = createSimulatedAcceptanceTestCatalog(jiraKey, plan);
  const store = inMemoryAcceptanceTestStore();
  const run = { jiraKey, run: 4, workflowId: `lead/${jiraKey}/4`, executionId: 'exec-risk-32-count' };

  await assert.rejects(() => store.saveRun(run, {
    planSha256: 'c'.repeat(64),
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
      testsFailed: 1,
      detail: 'Only one failure was observed.',
    },
    detail: 'Mismatched failure evidence.',
  }), /must match the recorded failing acceptance tests/);
});

test('isolated build infrastructure failures remain retryable', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const repository = await mkdtemp(join(tmpdir(), 'erwin-test-writer-retry-repo-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-test-writer-retry-workspaces-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repository });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repository });
  const produced = {
    record: {
      jiraKey,
      run: 5,
      workflowId: `lead/${jiraKey}/5`,
      executionId: 'exec-test-writer-retry',
      plannerAgent: 'claude-code',
      plannerMode: 'simulated',
      planSha256: '0'.repeat(64),
      plan,
      appliedStandards: {},
      clarity: { status: 'complete', action: null, answer: null },
      writeScope: [],
      createdAt: new Date(0).toISOString(),
    },
    reassessment: { mode: 'subagent-driven' },
  };
  const activities = createTestWriterActivities(null, {
    command: process.execPath,
    args: [fixture, 'test-writer'],
    env: {
      ...process.env,
      FAKE_ACP_TEST_FILE: 'test/acceptance/RISK-32/webhook.test.mjs',
      FAKE_ACP_TEST_CONTENT: 'import test from "node:test";\ntest("rejects invalid signatures", () => { throw new Error("not implemented"); });\n',
    },
    repositoryPath: repository,
    workspaceRoot,
    buildRunner: async () => { throw new Error('docker unavailable'); },
  }, inMemoryAcceptanceTestStore());

  await assert.rejects(() => activities.writeAcceptanceTests({
    jiraKey, run: 5, workflowId: `lead/${jiraKey}/5`, executionId: 'exec-test-writer-retry',
  }, 5, produced, { project: { confidential: true, permittedProviders: ['anthropic'] } }), /^Error: docker unavailable$/);
});

test('Test writer worktree git commands use repository-safe directory configuration', async () => {
  const { prepareTestWriterWorktree, testWriterWorkspacePath } = await import('../dist/test-writer-activities.js');
  const { mkdir, mkdtemp, readFile, writeFile, chmod } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'erwin-test-writer-safe-git-'));
  const bin = join(root, 'bin');
  const log = join(root, 'git-args.log');
  const repository = join(root, 'repository');
  const workspaceRoot = join(root, 'workspaces');
  await mkdir(bin, { recursive: true });
  await mkdir(repository, { recursive: true });
  await writeFile(join(bin, 'git'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$GIT_ARGS_LOG"\nexec /usr/bin/git "$@"\n');
  await chmod(join(bin, 'git'), 0o755);
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repository });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repository });

  const originalPath = process.env.PATH;
  const originalLog = process.env.GIT_ARGS_LOG;
  process.env.PATH = `${bin}:${originalPath}`;
  process.env.GIT_ARGS_LOG = log;
  try {
    await prepareTestWriterWorktree(repository, workspaceRoot, jiraKey, 6);
    await prepareTestWriterWorktree(repository, workspaceRoot, jiraKey, 6);
  } finally {
    process.env.PATH = originalPath;
    if (originalLog === undefined) delete process.env.GIT_ARGS_LOG;
    else process.env.GIT_ARGS_LOG = originalLog;
  }
  const args = await readFile(log, 'utf8');
  const worktree = testWriterWorkspacePath(workspaceRoot, jiraKey, 6);
  assert.match(args, new RegExp(`safe\\.directory=${repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(args, new RegExp(`safe\\.directory=${worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('Test writer worker configuration can be independent of native implementation settings', async () => {
  const { testWriterActivityConfig } = await import('../dist/test-writer-config.js');
  const config = testWriterActivityConfig({
    CLAUDE_CODE_TEST_WRITER_ACP_COMMAND: '/opt/claude-code-acp',
    CLAUDE_CODE_TEST_WRITER_ACP_ARGS: '["--effort","high"]',
    CLAUDE_CODE_TEST_WRITER_ACP_ENV: 'TEST_WRITER_TOKEN',
    TEST_WRITER_TOKEN: 'fixture-token',
    TEST_WRITER_REPOSITORY_PATH: '/srv/target-repo',
    TEST_WRITER_WORKSPACE_ROOT: '/srv/test-writer-workspaces',
    TEST_WRITER_REF: 'main',
    TEST_WRITER_ENVIRONMENT_FILE: '/srv/environment.yaml',
  });

  assert.equal(config.command, '/opt/claude-code-acp');
  assert.deepEqual(config.args, ['--effort', 'high']);
  assert.equal(config.env.TEST_WRITER_TOKEN, 'fixture-token');
  assert.equal(config.repositoryPath, '/srv/target-repo');
  assert.equal(config.workspaceRoot, '/srv/test-writer-workspaces');
  assert.equal(config.ref, 'main');
  assert.equal(config.environmentFile, '/srv/environment.yaml');
});

test('Test writer worker configuration falls back to implementation infrastructure', async () => {
  const { testWriterActivityConfig } = await import('../dist/test-writer-config.js');
  const fallback = {
    command: '/implementation-acp',
    args: ['--implementation'],
    env: { PATH: '/implementation-path' },
    repositoryPath: '/implementation/repo',
    workspaceRoot: '/implementation/workspaces',
    ref: 'release',
    environmentFile: '/implementation/environment.yaml',
    credentialBrokerCommand: '/broker',
  };

  assert.deepEqual(testWriterActivityConfig({}, fallback), fallback);
});

test('Test writer worker configuration rejects partial independent settings', async () => {
  const { testWriterActivityConfig } = await import('../dist/test-writer-config.js');
  assert.throws(() => testWriterActivityConfig({
    CLAUDE_CODE_TEST_WRITER_ACP_COMMAND: '/opt/claude-code-acp',
    TEST_WRITER_REPOSITORY_PATH: '/srv/target-repo',
  }), /TEST_WRITER_WORKSPACE_ROOT/);
});

test('Test writer refuses Claude execution when the project excludes Anthropic', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const activities = createTestWriterActivities(null, {
    command: '/definitely/missing-test-writer-acp',
    repositoryPath: '/tmp/repository',
    workspaceRoot: '/tmp/workspaces',
  }, inMemoryAcceptanceTestStore());
  const produced = {
    record: {
      jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: 'exec-provider',
      plannerAgent: 'claude-code', plannerMode: 'simulated', planSha256: 'e'.repeat(64), plan,
      appliedStandards: {}, clarity: { status: 'complete', action: null, answer: null },
      writeScope: [], createdAt: new Date(0).toISOString(),
    },
    reassessment: { mode: 'subagent-driven' },
  };

  await assert.rejects(() => activities.writeAcceptanceTests(
    { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: 'exec-provider' },
    5,
    produced,
    { project: { permittedProviders: ['openai'] } },
  ), /does not permit 'anthropic'/i);
});

test('Compose passes independent Test writer settings to the worker', async () => {
  const { readFile } = await import('node:fs/promises');
  const compose = await readFile(new URL('../compose.acceptance-tests.yaml', import.meta.url), 'utf8');
  for (const key of [
    'CLAUDE_CODE_TEST_WRITER_ACP_COMMAND',
    'CLAUDE_CODE_TEST_WRITER_ACP_ARGS',
    'CLAUDE_CODE_TEST_WRITER_ACP_ENV',
    'TEST_WRITER_REPOSITORY_PATH',
    'TEST_WRITER_WORKSPACE_ROOT',
    'TEST_WRITER_REF',
    'TEST_WRITER_ENVIRONMENT_FILE',
  ]) {
    assert.match(compose, new RegExp(`${key}:`), `compose.acceptance-tests.yaml must pass ${key}`);
  }
});

test('acceptance evidence does not depend on a specific test reporter format', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const repository = await mkdtemp(join(tmpdir(), 'erwin-test-writer-unrelated-repo-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-test-writer-unrelated-workspaces-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repository });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repository });
  const planSha256 = 'a'.repeat(64);
  const store = inMemoryAcceptanceTestStore();
  const activities = createTestWriterActivities(null, {
    command: process.execPath,
    args: [fixture, 'test-writer'],
    env: {
      ...process.env,
      FAKE_ACP_TEST_FILE: 'test/acceptance/RISK-32/webhook.test.mjs',
      FAKE_ACP_TEST_CONTENT: 'import test from "node:test";\ntest("acceptance fixture", () => { throw new Error("not implemented"); });\n',
    },
    repositoryPath: repository,
    workspaceRoot,
    buildRunner: async () => ({
      status: 'failed',
      steps: [{ phase: 'build', stdout: '● acceptance fixture\n  at test/acceptance/RISK-32/webhook.test.mjs:2:1\n', stderr: '' }],
      evidence: { path: '/evidence/test-writer.json', sha256: 'f'.repeat(64), summary: { testsPassed: 0, testsFailed: 1 } },
      failure: { step: 'build', exitCode: 1, detail: 'one unrelated test failed' },
    }),
  }, store);
  const produced = {
    record: {
      jiraKey, run: 7, workflowId: `lead/${jiraKey}/7`, executionId: 'exec-unrelated-failure',
      plannerAgent: 'claude-code', plannerMode: 'simulated', planSha256, plan,
      appliedStandards: {}, clarity: { status: 'complete', action: null, answer: null },
      writeScope: [], createdAt: new Date(0).toISOString(),
    },
    reassessment: { mode: 'subagent-driven' },
  };

  const record = await activities.writeAcceptanceTests({
    jiraKey, run: 7, workflowId: `lead/${jiraKey}/7`, executionId: 'exec-unrelated-failure',
  }, 5, produced, { project: { confidential: true, permittedProviders: ['anthropic'] } });
  assert.equal(record.writerMode, 'acp');
  assert.equal((await store.readRun({ jiraKey, run: 7 }, planSha256)).planSha256, planSha256);
});

test('configured Test writer account alias activates its own validated connection rather than implementation credentials', async () => {
  const {testWriterActivityConfig}=await import('../dist/test-writer-config.js');
  const config=testWriterActivityConfig({CLAUDE_CODE_TEST_WRITER_ACCOUNT_ALIAS:'test-writer@example.test',
    TEST_WRITER_REPOSITORY_PATH:'/repo',TEST_WRITER_WORKSPACE_ROOT:'/workspace'});
  assert.equal(config.accountAlias,'test-writer@example.test');
  assert.equal(config.command,undefined);
});

test('native Test writer passes exact account scope and API billing into pre-dispatch admission', async () => {
  const {runClaudeCodeTestWriter}=await import('../dist/claude-test-writer.js');
  const {withModelCallAccounting}=await import('../dist/model-call-accounting.js');
  const {fileURLToPath}=await import('node:url');
  const {mkdtemp}=await import('node:fs/promises'); const {join}=await import('node:path'); const {tmpdir}=await import('node:os');
  const fixture=fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs',import.meta.url));
  const cwd=await mkdtemp(join(tmpdir(),'erwin-writer-capacity-'));
  const binding={accountAlias:'writer',accountId:'00000000-0000-4000-8000-000000000001',connectionRevision:'revision',validationId:'validation'};
  const denials=[];let keys;
  const pool={async query(sql,values){
    if(sql.includes('ORDER BY (status'))return {rows:[{reservation_id:'reservation',step_number:5,status:'reserved',reserved_cost_micros:'10000',billing_mode:'subscription'}]};
    if(sql.includes('FROM provider_routing_models'))return {rows:[{input_rate:'1000000',output_rate:'2000000'}]};
    if(sql.includes('FROM provider_capacity_policies')){keys=values;return {rows:[]};}
    if(sql.includes('INSERT INTO model_call_admission_denials')){denials.push(values);return {rowCount:1};}
    if(sql.includes('SELECT 1 FROM model_call_costs'))return {rows:[]};
    throw Error('Unexpected query');
  }};
  const writer=withModelCallAccounting({async writeAcceptanceTests(){
    return runClaudeCodeTestWriter({command:process.execPath,args:[fixture,'test-writer'],cwd,env:{PATH:process.env.PATH},jiraKey,prompt:'write acceptance tests',
      capacityAccount:binding,costBillingMode:'api'});
  }},pool,()=>({activityId:'writer'}),{PC_ERWIN_TEST_UNCONFIGURED_CAPACITY:'true'});
  await assert.rejects(()=>writer.writeAcceptanceTests({jiraKey,run:1,executionId:'fixture'},5),/capacity-policy-missing/);
  assert.equal(keys[1],'anthropic:'+binding.accountId);
  assert.equal(denials[0][4],'test-writer');
});

test('Test Writer repeats only a confirmed isolated prerequisite and never records it as failing acceptance tests', async () => {
  const { createTestWriterActivities } = await import('../dist/test-writer-activities.js');
  const { inMemoryAcceptanceTestStore } = await import('../dist/test-writer-store.js');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
  const repo = await mkdtemp(join(tmpdir(), 'erwin-test-writer-prereq-repo-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-test-writer-prereq-workspaces-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repo });
  const run = { jiraKey, run: 51, workflowId: `lead/${jiraKey}/51`, executionId: crypto.randomUUID() };
  const produced = { record: {
    ...run, plannerAgent: 'claude-code', plannerMode: 'simulated', planSha256: 'f'.repeat(64), plan,
    appliedStandards: {}, clarity: { status: 'complete', action: null, answer: null }, writeScope: [],
    createdAt: new Date(0).toISOString(),
  }, reassessment: { mode: 'subagent-driven' } };
  const store = inMemoryAcceptanceTestStore();
  const builds = [];
  const notices = [];
  const activities = createTestWriterActivities(null, {
    command: process.execPath, args: [fixture, 'test-writer'], repositoryPath: repo, workspaceRoot,
    env: { ...process.env, FAKE_ACP_TEST_FILE: 'test/acceptance/RISK-32/webhook.test.mjs',
      FAKE_ACP_TEST_CONTENT: 'import test from "node:test";\ntest("synthetic acceptance", () => { throw new Error("not implemented"); });\n' },
    async buildRunner(input) {
      builds.push(input);
      return { status: 'failed', buildPrerequisiteFingerprint: 'c'.repeat(64),
        evidence: { path: '/private/evidence/' + builds.length, sha256: String(builds.length).repeat(64), summary: { testsPassed: null, testsFailed: null } },
        failure: { detail: 'synthetic raw diagnostic' } };
    },
    async handleBuildPrerequisite(value, fingerprint, supervisor, step, index) {
      notices.push({ value, fingerprint, supervisor, step, index });
      return 'Linked inactive proposal RISK-99; human resolution required.';
    },
  }, store);
  await assert.rejects(() => activities.writeAcceptanceTests(run, 5, produced,
    { project: { confidential: true, permittedProviders: ['anthropic'] } }, { supervisor: 'U123' }),
  error => {
    assert.equal(error.type, 'BuildPrerequisiteBlocked');
    assert.match(error.message, /RISK-99/);
    assert.doesNotMatch(error.message, /synthetic raw diagnostic/);
    return true;
  });
  assert.equal(builds.length, 2);
  assert.equal(builds[0].ref, builds[1].ref);
  assert.equal(builds[0].role, 'test-writer');
  assert.deepEqual(notices, [{ value: run, fingerprint: 'c'.repeat(64), supervisor: 'U123', step: 'implement', index: 5 }]);
  assert.equal(await store.readLatestRun(run), null, 'a missing prerequisite is not a verified failing acceptance test');
});
