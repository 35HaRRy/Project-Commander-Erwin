import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { sameMergeSha, validMergeSha, type MechanicalMergeValidator } from './serialized-merge';

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: string[]): Promise<ProcessResult> {
  const directory = resolve(cwd);
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['-c', `safe.directory=${directory}`, '-C', directory, ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result.stdout.trim();
}

async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  const result = await git(cwd, ['cat-file', '-e', `${sha}^{commit}`]);
  return result.code === 0;
}

export function gitMechanicalMergeValidator(input: {
  repositoryPath: string;
  remote?: string;
}): MechanicalMergeValidator {
  const repositoryPath = resolve(input.repositoryPath);
  const remote = input.remote ?? 'origin';
  return async (merge) => {
    if (![merge.currentHeadSha, merge.previousHeadSha, merge.targetSha].every(validMergeSha)) return false;
    try {
      const missing = [];
      for (const sha of [merge.currentHeadSha, merge.previousHeadSha, merge.targetSha]) {
        if (!await hasCommit(repositoryPath, sha)) missing.push(sha);
      }
      if (missing.length) {
        await git(repositoryPath, ['fetch', '--no-tags', remote, `refs/heads/${merge.targetBranch}`, `refs/heads/${merge.pullRequestBranch}`]);
      }
      for (const sha of [merge.currentHeadSha, merge.previousHeadSha, merge.targetSha]) {
        if (!await hasCommit(repositoryPath, sha)) return false;
      }
      const mergeTree = await git(repositoryPath, ['merge-tree', '--write-tree', merge.previousHeadSha, merge.targetSha]);
      if (mergeTree.code !== 0) return false;
      const expectedTree = mergeTree.stdout.split('\n').map((line) => line.trim()).find((line) => /^[0-9a-f]{40}$/i.test(line));
      if (!expectedTree) return false;
      const actualTree = await gitOutput(repositoryPath, ['rev-parse', `${merge.currentHeadSha}^{tree}`]);
      return sameMergeSha(actualTree, expectedTree);
    } catch {
      return false;
    }
  };
}
