import './fixtures/native-transport-preload.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runClaudeCodeImplementer } from '../dist/claude-implementer.js';
import { getRoleContract, roleSessionMetadata } from '../dist/role-contract.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
async function run(t, path, allowed, provider = 'claude-code') {
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-workspace-protection-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const capture = join(cwd, 'session.json');
  await writeFile(join(cwd, path), 'original-fixture');
  const promise = runClaudeCodeImplementer({
    command: process.execPath, args: [fixture, 'implementer'], cwd,
    env: { ...process.env, FAKE_ACP_ROLE_CAPTURE: capture,
      FAKE_ACP_IMPLEMENTATION: JSON.stringify({ red: { writes: [{ path, content: 'new-fixture' }] } }) },
    writeScope: allowed, prompts: [{ phase: 'red', text: 'red TDD phase' }],
    ...(provider === 'codex' ? { modelSelectionMode: 'exact' } : {}),
  });
  return { cwd, capture, promise };
}

test('host-mediated native write may not touch a protected path even with a planned scope', async t => {
  const { cwd, promise } = await run(t, '.env', ['.env']);
  await assert.rejects(promise, error => {
    assert.match(error.message, /tool-denied|workspace-protection/);
    assert.doesNotMatch(error.message, /new-fixture|\.env/);
    return true;
  });
  assert.equal(await readFile(join(cwd,'.env'),'utf8'), 'original-fixture');
});

test('native provider is configured read-only but ordinary host-mediated writes continue', async t => {
  const { cwd, capture, promise } = await run(t, 'normal.txt', ['normal.txt']);
  await promise;
  assert.equal(await readFile(join(cwd,'normal.txt'),'utf8'), 'new-fixture');
  const meta = JSON.parse(await readFile(capture,'utf8'))._meta.claudeCode.options;
  assert.deepEqual(meta.tools, ['Read','Glob','Grep']);
  assert.ok(meta.disallowedTools.includes('Write'));
  assert.equal(roleSessionMetadata(getRoleContract('implementer'),'codex').codex.sandbox, 'read-only');
  assert.equal(roleSessionMetadata(getRoleContract('test-writer'),'codex').codex.sandbox, 'read-only');
});

test('an unplanned sensitive write request is denied before the handler can touch it', async t => {
  const { cwd, promise } = await run(t, 'fixture.pem', ['normal.txt']);
  await assert.rejects(promise, /tool-denied/);
  assert.equal(await readFile(join(cwd,'fixture.pem'),'utf8'), 'original-fixture');
});

test('a new file via linked protected directory is denied before any directories are created', async t => {
  const { mkdir, symlink, stat } = await import('node:fs/promises');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-link-protection-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, '.ssh'));
  await symlink(join(cwd, '.ssh'), join(cwd, 'alias'));
  const promise = runClaudeCodeImplementer({
    command: process.execPath, args: [fixture, 'implementer'], cwd,
    env: { ...process.env, FAKE_ACP_IMPLEMENTATION: JSON.stringify({ red: { writes: [{ path: 'alias/nested/new.txt', content: 'synthetic' }] } }) },
    writeScope: ['alias/nested/new.txt'], prompts: [{ phase: 'red', text: 'red TDD phase' }],
  });
  await assert.rejects(promise, /tool-denied/);
  await assert.rejects(stat(join(cwd,'.ssh','nested')), { code: 'ENOENT' });
});

test('the Test Writer cannot persist a protected nested acceptance-test path', async t => {
  const { writeAcceptanceTestFiles } = await import('../dist/test-writer.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-test-writer-protection-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await assert.rejects(writeAcceptanceTestFiles(cwd, 'PILOT-11', [{
    path: 'test/acceptance/PILOT-11/.ssh/fixture.test.mjs', content: 'test("fixture", () => {});',
  }]), /workspace-protection-denied/);
});

test('global child Git command classification denies mutating and ambiguous options', async () => {
  const { workspaceCommandAllowed } = await import('../dist/workspace-protection.js');
  for (const args of [['git','reset','--hard'],['git','clean','-fd'],['git','push','--force'],
    ['git','update-ref','refs/heads/master'],['git','-c','alias.inspect=branch','inspect'],
    ['git','diff','--out=fixture.env'],['git','diff','--output=fixture.env'],['git','branch','-D','master']]) assert.equal(workspaceCommandAllowed(args), false);
  assert.equal(workspaceCommandAllowed(['git','diff'], ['GIT_EXTERNAL_DIFF']), false);
  assert.equal(workspaceCommandAllowed(['git','log'], ['PATH']), false);
  for (const args of [['git','status','--short'],['git','diff','--stat'],['git','rev-parse','HEAD'],['node','tests.mjs']]) {
    assert.equal(workspaceCommandAllowed(args), true);
  }
});

test('protected-state seal covers nested directory and detects new sensitive paths without contents in errors', async t => {
  const { mkdir, symlink, link } = await import('node:fs/promises');
  const { captureProtectedWorkspace } = await import('../dist/workspace-protection.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-seal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd,'.ssh'));
  await writeFile(join(cwd,'.ssh','fixture-key'), 'synthetic-only');
  const before = await captureProtectedWorkspace(cwd);
  assert.deepEqual(before.mounts, ['.ssh']);
  await writeFile(join(cwd,'ordinary.txt'), 'ordinary edit');
  assert.equal((await captureProtectedWorkspace(cwd)).digest, before.digest);
  await writeFile(join(cwd,'fixture.pem'), 'synthetic-pem');
  assert.notEqual((await captureProtectedWorkspace(cwd)).digest, before.digest);
  await link(join(cwd,'fixture.pem'),join(cwd,'alias.txt'));
  await assert.rejects(captureProtectedWorkspace(cwd), /workspace-protection-denied/);
  await rm(join(cwd,'alias.txt'));
  await symlink(join(cwd,'ordinary.txt'),join(cwd,'.env'));
  await assert.rejects(captureProtectedWorkspace(cwd), /workspace-protection-denied/);
});

test('a protected denial emits only a stable reason and Run correlation despite collector failure', async t => {
  const { TelemetryExporter, withActivityTelemetry } = await import('../dist/telemetry.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-protection-telemetry-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, '.env.fixture-hidden'), 'synthetic-original-not-exported');
  const batches = [];
  const exporter = new TelemetryExporter('https://collector.example/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body));
    throw new Error('synthetic collector outage');
  });
  await withActivityTelemetry(exporter, {
    jiraKey: 'PILOT-11', run: 1, workflowId: 'workflow', executionId: 'exec', projectKey: 'PILOT',
    taskId: 'task-11', activity: 'implementNative', activityId: 'implementation', attempt: 1, stepNumber: 7,
  }, async () => {
    await assert.rejects(runClaudeCodeImplementer({
      command: process.execPath, args: [fixture, 'implementer'], cwd,
      env: { ...process.env, FAKE_ACP_IMPLEMENTATION: JSON.stringify({ red: {
        writes: [{ path: '.env.fixture-hidden', content: 'synthetic-write-not-exported' }],
      } }) }, writeScope: ['.env.fixture-hidden'], prompts: [{ phase: 'red', text: 'red TDD phase' }],
    }), /tool-denied/);
  });
  await exporter.flush();
  const output = JSON.stringify(batches);
  assert.match(output, /lead.role.rejected/);
  assert.match(output, /tool-denied/);
  assert.match(output, /task-11/);
  assert.doesNotMatch(output, /fixture-hidden|synthetic-original-not-exported|synthetic-write-not-exported/);
  assert.ok(exporter.dropped > 0);
  assert.equal(await readFile(join(cwd,'.env.fixture-hidden'),'utf8'), 'synthetic-original-not-exported');
});

test('a lexically external alias cannot read a protected canonical workspace file without Project rules', async t => {
  const { mkdir, symlink } = await import('node:fs/promises');
  const { runClaudeCodePlanner } = await import('../dist/claude-planner.js');
  const base = await mkdtemp(join(tmpdir(), 'erwin-outside-alias-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base,'worktree');
  await mkdir(cwd);
  await writeFile(join(cwd,'.env'), '{"name":"synthetic-protected"}');
  await symlink(cwd, join(base,'outside-alias'));
  const env = { ...process.env, FAKE_ACP_READ_PATH: join(base,'outside-alias','.env'),
    FAKE_ACP_PERMISSION_MAIN_ONLY: '1',
    FAKE_ACP_PLAN_JSON: JSON.stringify({ specification:'# Goal\nPlan only', acceptanceCriteria:['works'],
      subtasks:[{ id:'one', files:['normal.txt'] }], intendedFiles:['normal.txt'] }) };
  await assert.rejects(runClaudeCodePlanner({ command: process.execPath, args: [fixture,'planner'], cwd,
    jiraKey:'PILOT-11', prompt:'Plan', env }), /tool-denied/);
});

test('direct Planner artifact materialization cannot create directories through a protected ancestor', async t => {
  const { mkdir, symlink, stat } = await import('node:fs/promises');
  const { writeTaskPlanArtifacts } = await import('../dist/claude-planner.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-planner-materialize-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd,'.ssh'));
  await symlink(join(cwd,'.ssh'),join(cwd,'specs'));
  await assert.rejects(writeTaskPlanArtifacts(cwd,'PILOT-11',{
    specification:'# Goal\nPlan only', acceptanceCriteria:['works'],
    subtasks:[{ id:'one', files:['normal.txt'] }], intendedFiles:['normal.txt'],
  }), /linked directories/);
  await assert.rejects(stat(join(cwd,'.ssh','PILOT-11')), { code: 'ENOENT' });
});

test('isolated build accepts only bounded exact ordinary file declarations', async () => {
  const { validateProjectEnvironment } = await import('../dist/isolated-build.js');
  const config = writeFiles => ({ knowledge: { build: { run: ['node','build.mjs'], writeFiles } } });
  assert.deepEqual(validateProjectEnvironment(config(['result.txt','out/report.json'])).build.writeFiles,
    ['result.txt','out/report.json']);
  for (const paths of [['.env'],['nested/.ssh/key'],['../outside'],['a/**'],['a/'],['a,b'],['a','a'],['environment.yaml']]) {
    assert.throws(() => validateProjectEnvironment(config(paths)), /workspace-protection|invalid|protected|unsupported/i);
  }
  assert.deepEqual(validateProjectEnvironment({ knowledge: { build: { run:['node','build.mjs'] } } }).build.writeFiles, []);
});

test('host grants only exact existing or safely precreated regular files, never links or directories', async t => {
  const { mkdir, symlink, link, stat } = await import('node:fs/promises');
  const { prepareWorkspaceWriteFiles } = await import('../dist/workspace-protection.js');
  const cwd = await mkdtemp(join(tmpdir(),'erwin-strict-file-grant-'));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  await mkdir(join(cwd,'out'));
  await mkdir(join(cwd,'folder'));
  await writeFile(join(cwd,'ordinary.txt'),'original');
  await prepareWorkspaceWriteFiles(cwd,['out/result.txt','ordinary.txt'],false);
  await assert.rejects(stat(join(cwd,'out','result.txt')),{code:'ENOENT'});
  assert.deepEqual(await prepareWorkspaceWriteFiles(cwd,['out/result.txt','ordinary.txt'],true),['out/result.txt','ordinary.txt']);
  assert.equal(await readFile(join(cwd,'ordinary.txt'),'utf8'),'original');
  await symlink(join(cwd,'ordinary.txt'),join(cwd,'alias.txt'));
  await link(join(cwd,'ordinary.txt'),join(cwd,'hardlink.txt'));
  for (const files of [['folder'],['alias.txt'],['hardlink.txt'],['ordinary.txt'],['missing/target.txt'],['.env']]) {
    await assert.rejects(prepareWorkspaceWriteFiles(cwd,files,true),/workspace-protection-denied/);
  }
  await assert.rejects(stat(join(cwd,'missing')),{code:'ENOENT'});
});
