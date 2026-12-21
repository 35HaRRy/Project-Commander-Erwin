import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { MechanicalMergeValidationConfigurationError, sameMergeSha, validMergeSha, type MechanicalMergeValidator } from './serialized-merge';

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

type GitRunner = (cwd: string, args: string[]) => Promise<ProcessResult>;

class GitCommandError extends Error {
  constructor(command: string, result: ProcessResult) {
    super(result.stderr.trim() || `git ${command} failed with exit ${result.code}`);
    this.name = 'GitCommandError';
  }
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
    child.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(code)) {
        reject(new MechanicalMergeValidationConfigurationError(`Unable to launch git for mechanical merge validation: ${error.message}`));
        return;
      }
      reject(error);
    });
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

async function gitOutput(runGit: GitRunner, cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) throw new GitCommandError(args[0] ?? 'command', result);
  return result.stdout.trim();
}

async function hasCommit(runGit: GitRunner, cwd: string, sha: string): Promise<boolean> {
  const result = await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`]);
  return result.code === 0;
}

export function gitMechanicalMergeValidator(input: {
  repositoryPath: string;
  remote?: string;
}, options: { gitRunner?: GitRunner } = {}): MechanicalMergeValidator {
  const repositoryPath = resolve(input.repositoryPath);
  const remote = input.remote ?? 'origin';
  const gitRunner = options.gitRunner ?? git;
  return async (merge) => {
    if (![merge.currentHeadSha, merge.previousHeadSha, merge.targetSha].every(validMergeSha)) return false;
    const missing = [];
    for (const sha of [merge.currentHeadSha, merge.previousHeadSha, merge.targetSha]) {
      if (!await hasCommit(gitRunner, repositoryPath, sha)) missing.push(sha);
    }
    if (missing.length) {
      const fetched = await gitRunner(repositoryPath, ['fetch', '--no-tags', remote, `refs/heads/${merge.targetBranch}`, `refs/heads/${merge.pullRequestBranch}`]);
      if (fetched.code !== 0) {
        throw new Error(`Unable to fetch refs for mechanical merge validation from ${remote}: ${fetched.stderr.trim() || `git exited ${fetched.code}`}`);
      }
    }
    for (const sha of [merge.currentHeadSha, merge.previousHeadSha, merge.targetSha]) {
      if (!await hasCommit(gitRunner, repositoryPath, sha)) return false;
    }
    const mergeTree = await gitRunner(repositoryPath, ['merge-tree', '--write-tree', merge.previousHeadSha, merge.targetSha]);
    if (mergeTree.code === 1) return false;
    if (mergeTree.code !== 0) {
      throw new MechanicalMergeValidationConfigurationError(`Unable to compare the mechanical merge tree: ${mergeTree.stderr.trim() || `git exited ${mergeTree.code}`}`);
    }
    const expectedTree = mergeTree.stdout.split('\n').map((line) => line.trim()).find((line) => /^[0-9a-f]{40}$/i.test(line));
    if (!expectedTree) throw new MechanicalMergeValidationConfigurationError('Unable to read the expected mechanical merge tree from git merge-tree output');
    let actualTree: string;
    try {
      actualTree = await gitOutput(gitRunner, repositoryPath, ['rev-parse', `${merge.currentHeadSha}^{tree}`]);
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error;
      throw new MechanicalMergeValidationConfigurationError(`Unable to read the updated merge head tree: ${error.message}`);
    }
    return sameMergeSha(actualTree, expectedTree);
  };
}
