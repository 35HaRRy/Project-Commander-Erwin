import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

test('two independent child revisions are recoverable without integrating or repeating completed effects', async () => {
  const { pinWorkspaceRevision, restoreWorkspaceCheckpoint } = await import('../dist/workspace-checkpoint.js');
  const repo = await mkdtemp(join(tmpdir(), 'erwin-sibling-repository-'));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'fixture@example.test']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['commit', '--allow-empty', '-m', 'initial']);
  const root = await mkdtemp(join(tmpdir(), 'erwin-sibling-worktrees-'));
  const base = git(repo, ['rev-parse', 'HEAD']);
  const scope = { repository: 'fixture/repository', jiraKey: 'TEST-1', run: 1, planSha256: 'a'.repeat(64), step: 'child' };
  const writes = [];
  const revisions = new Map();
  for (const childId of ['a', 'b']) {
    const workspace = join(root, childId);
    git(repo, ['worktree', 'add', '--detach', workspace, base]);
    writes.push(childId);
    await writeFile(join(workspace, childId), childId);
    git(workspace, ['add', childId]);
    git(workspace, ['commit', '-m', childId]);
    revisions.set(childId, await pinWorkspaceRevision(repo, workspace, { ...scope, childId }));
  }
  const workspace = join(root, 'a');
  await rm(workspace, { recursive: true, force: true });
  // Valid object and tree from a different child are not proof for this child.
  await assert.rejects(() => restoreWorkspaceCheckpoint(repo, workspace, { ...scope, childId: 'a' }, revisions.get('b')));
  await restoreWorkspaceCheckpoint(repo, workspace, { ...scope, childId: 'a' }, revisions.get('a'));
  assert.equal(await readFile(join(workspace, 'a'), 'utf8'), 'a');
  assert.equal(await readFile(join(root, 'b', 'b'), 'utf8'), 'b');
  assert.deepEqual(writes, ['a', 'b']);
  assert.equal(git(repo, ['rev-parse', 'master']), base);
  await assert.rejects(() => restoreWorkspaceCheckpoint(repo, workspace, { ...scope, childId: 'a' }, {
    ...revisions.get('a'), treeSha: revisions.get('b').treeSha,
  }));
  git(workspace, ['update-index', '--assume-unchanged', 'a']);
  await writeFile(join(workspace, 'a'), 'tampered');
  await assert.rejects(() => restoreWorkspaceCheckpoint(repo, workspace, { ...scope, childId: 'a' }, revisions.get('a')), /hidden index entries/);
});

test('checkpoint telemetry correlates step and failed recovery without payload or repeat cost, collector failure is nonfatal', async () => {
  const { pinWorkspaceRevision, restoreWorkspaceCheckpoint } = await import('../dist/workspace-checkpoint.js');
  const { TelemetryExporter, withActivityTelemetry } = await import('../dist/telemetry.js');
  const repo = await mkdtemp(join(tmpdir(), 'erwin-telemetry-secret-path-'));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'fixture@example.test']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['commit', '--allow-empty', '-m', 'initial']);
  const root = await mkdtemp(join(tmpdir(), 'erwin-telemetry-worktrees-'));
  const workspace = join(root, 'child');
  git(repo, ['worktree', 'add', '--detach', workspace, 'HEAD']);
  const run = { jiraKey: 'TEST-1', run: 1, workflowId: 'lead/TEST-1/1', executionId: 'fixture-execution', projectKey: 'TEST', taskId: '1', stepNumber: 5, activity: 'implementNativeChange', attempt: 2 };
  const scope = { ...run, repository: 'fixture/secret-repository', planSha256: 'a'.repeat(64), step: 'child', childId: 'private-child' };
  const batches = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body));
    throw new Error('collector down');
  });
  await withActivityTelemetry(exporter, run, async () => {
    const revision = await pinWorkspaceRevision(repo, workspace, scope);
    await rm(workspace, { recursive: true, force: true });
    await restoreWorkspaceCheckpoint(repo, workspace, scope, revision);
    await assert.rejects(() => restoreWorkspaceCheckpoint(repo, workspace, scope, undefined));
  });
  await exporter.flush();
  const spans = batches.flatMap((batch) => batch.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  const recovered = spans.filter((span) => span.name === 'workspace.checkpoint.restored');
  assert.equal(recovered.length, 2);
  assert.equal(recovered.filter((span) => span.status.code === 2).length, 1);
  const attr = (span, key) => span.attributes.find((item) => item.key === key)?.value;
  assert.ok(recovered.every((span) => attr(span, 'erwin.project.key')?.stringValue === 'TEST'
    && attr(span, 'erwin.task.reference')?.stringValue === 'TEST-1'
    && attr(span, 'erwin.task.id')?.stringValue === '1'
    && attr(span, 'erwin.workspace.step')?.stringValue === 'child'
    && attr(span, 'erwin.attempt')?.intValue === '2'));
  assert.equal(recovered.some((span) => attr(span, 'erwin.settled.cost_micros')), false);
  assert.equal(JSON.stringify(batches).includes('secret-repository'), false);
  assert.equal(JSON.stringify(batches).includes('secret-path'), false);
  assert.equal(JSON.stringify(batches).includes('private-child'), false);
  assert.ok(exporter.dropped > 0);
});
