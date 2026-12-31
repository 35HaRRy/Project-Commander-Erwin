import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { basename, dirname, join, resolve } from 'node:path';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import type { RunKey } from './contracts';
import { emitTelemetry } from './telemetry';

const exec = promisify(execFile);
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export interface WorkspaceRevision {
  commitSha: string;
  treeSha: string;
}
export interface WorkspaceCheckpointScope extends RunKey {
  repository: string;
  planSha256: string;
  step: 'implement-red' | 'implement-green' | 'test-writer' | 'child';
  childId?: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const result = await exec('git', ['-c', `safe.directory=${resolve(cwd)}`, '-C', cwd, ...args], {
      timeout: 30_000, maxBuffer: 1024 * 1024,
    });
    return result.stdout.trim();
  } catch {
    // Do not export Git output: it may contain credentials or repository paths.
    throw new Error('Workspace checkpoint Git operation failed.');
  }
}

function ref(scope: WorkspaceCheckpointScope, revision: WorkspaceRevision): string {
  if (scope.step === 'child' ? !scope.childId?.trim() : scope.childId !== undefined) {
    throw new Error('Invalid workspace checkpoint child scope.');
  }
  const id = createHash('sha256').update(JSON.stringify([
    scope.repository, scope.jiraKey, scope.run, scope.planSha256, scope.step, scope.childId ?? null,
  ])).digest('hex');
  return `refs/pc-erwin/workspace-checkpoints/${id}/${revision.commitSha}`;
}

async function assertWorkspaceRepository(repository: string, worktree: string): Promise<void> {
  const top = await git(worktree, ['rev-parse', '--show-toplevel']);
  const common = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const expectedCommon = await git(repository, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (resolve(top) !== resolve(worktree) || resolve(common) !== resolve(expectedCommon)
    || resolve(await realpath(worktree)) !== resolve(worktree)) {
    throw new Error('Workspace checkpoint belongs to a different repository or worktree.');
  }
}

export async function readWorkspaceRevision(workspace: string): Promise<WorkspaceRevision> {
  const commitSha = await git(workspace, ['rev-parse', 'HEAD']);
  const treeSha = await git(workspace, ['rev-parse', 'HEAD^{tree}']);
  if (!shaPattern.test(commitSha) || !shaPattern.test(treeSha)) throw new Error('Invalid workspace Git revision.');
  return { commitSha, treeSha };
}

export async function assertWorkspaceClean(workspace: string, expected: WorkspaceRevision): Promise<void> {
  const actual = await readWorkspaceRevision(workspace);
  // Do not allow index flags to hide modified tracked files from Git status.
  const indexed = await git(workspace, ['ls-files', '-v']);
  if (indexed.split('\n').some((line) => /^[a-zS] /.test(line))) throw new Error('Workspace checkpoint contains hidden index entries.');
  if (actual.commitSha !== expected.commitSha || actual.treeSha !== expected.treeSha
    || await git(workspace, ['status', '--porcelain=v1', '--untracked-files=all'])) {
    throw new Error('Workspace checkpoint contents do not match the recorded Git revision.');
  }
}

/** Pin the verified commit in the durable project repository, not the disposable worktree.
 * The namespace is independent of Temporal history and delivery branches.
 * An unchanged workspace uses the exact same commit, including across steps.
 */
export async function pinWorkspaceRevision(repository: string, workspace: string, scope: WorkspaceCheckpointScope): Promise<WorkspaceRevision> {
  const started = Date.now();
  try {
    await assertWorkspaceRepository(repository, workspace);
    const revision = await readWorkspaceRevision(workspace);
    await assertWorkspaceClean(workspace, revision);
    const target = ref(scope, revision);
    // Create once with a zero old SHA. A retry may observe the same pin, but must
    // never overwrite mismatched evidence, even when the object itself exists.
    try {
      await git(repository, ['update-ref', target, revision.commitSha, '0'.repeat(revision.commitSha.length)]);
    } catch {
      if (await git(repository, ['rev-parse', '--verify', target]) !== revision.commitSha) {
        throw new Error('Workspace checkpoint ref is already bound to different evidence.');
      }
    }
    await assertWorkspaceRevision(repository, scope, revision);
    emitTelemetry('workspace.checkpoint.saved', { outcome: 'success', durationMs: Date.now() - started, workspaceStep: scope.step, workspaceChildId: scope.childId });
    return revision;
  } catch (error) {
    emitTelemetry('workspace.checkpoint.saved', { outcome: 'failure', durationMs: Date.now() - started, workspaceStep: scope.step, workspaceChildId: scope.childId });
    throw error;
  }
}

export async function assertWorkspaceRevision(repository: string, scope: WorkspaceCheckpointScope, revision: WorkspaceRevision | undefined): Promise<WorkspaceRevision> {
  const started = Date.now();
  try {
    if (!revision || !shaPattern.test(revision.commitSha) || !shaPattern.test(revision.treeSha)) {
      throw new Error('Missing or invalid workspace checkpoint revision.');
    }
    const stored = await git(repository, ['rev-parse', '--verify', ref(scope, revision)]);
    const tree = await git(repository, ['rev-parse', `${revision.commitSha}^{tree}`]);
    await git(repository, ['cat-file', '-e', `${revision.treeSha}^{tree}`]);
    if (stored !== revision.commitSha || tree !== revision.treeSha) {
      throw new Error('Workspace checkpoint revision does not match the durable Git evidence.');
    }
    emitTelemetry('workspace.checkpoint.validated', { outcome: 'success', durationMs: Date.now() - started, workspaceStep: scope.step, workspaceChildId: scope.childId });
    return revision;
  } catch (error) {
    emitTelemetry('workspace.checkpoint.validated', { outcome: 'failure', durationMs: Date.now() - started, workspaceStep: scope.step, workspaceChildId: scope.childId });
    throw error;
  }
}

// The isolated build's initialization marker lives outside its standard worktree.
// Git checkout cannot recreate ignored dependency outputs (node_modules, venvs).
// Drop only this slot's marker before checkout, so a crash between operations
// cannot cause the next build to skip required initialization.
export async function invalidateWorkspaceInitialization(worktree: string): Promise<void> {
  if (basename(worktree) !== 'worktree') return;
  const slot = dirname(resolve(worktree));
  if (resolve(await realpath(slot)) !== slot) throw new Error('Workspace checkpoint parent is a symbolic link.');
  await unlink(join(slot, 'environment-state.json')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/** Reconstitute a completed sibling in its own worktree without invoking an agent.
 * The caller chooses the previously registered path; never overwrite an existing
 * checkout, even if its recorded revision or repository differs.
 */
export async function restoreWorkspaceCheckpoint(repository: string, worktree: string, scope: WorkspaceCheckpointScope, saved: WorkspaceRevision | undefined): Promise<WorkspaceRevision> {
  const started = Date.now();
  try {
    const revision = await assertWorkspaceRevision(repository, scope, saved);
    const exists = await lstat(worktree).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    if (!exists) {
      // Never traverse a substituted parent symlink while rebuilding a lost workspace.
      let ancestor = dirname(resolve(worktree));
      while (true) {
        try {
          if (resolve(await realpath(ancestor)) !== ancestor) throw new Error('Workspace checkpoint parent is a symbolic link.');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          const parent = dirname(ancestor);
          if (parent === ancestor) throw error;
          ancestor = parent;
        }
      }
      await mkdir(dirname(worktree), { recursive: true });
      await invalidateWorkspaceInitialization(worktree);
      await git(repository, ['worktree', 'add', '--force', '--detach', worktree, revision.commitSha]);
    }
    await assertWorkspaceRepository(repository, worktree);
    await assertWorkspaceClean(worktree, revision);
    emitTelemetry('workspace.checkpoint.restored', { outcome: 'success', durationMs: Date.now() - started, workspaceStep: scope.step, workspaceChildId: scope.childId });
    return revision;
  } catch (error) {
    emitTelemetry('workspace.checkpoint.restored', { outcome: 'failure', durationMs: Date.now() - started, workspaceStep: scope.step, workspaceChildId: scope.childId });
    throw error;
  }
}
