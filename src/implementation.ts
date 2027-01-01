import { roleSkillInstructions } from './role-skills';
import type { CapacityAccountBinding } from './provider-capacity-runtime.js';
import type { ToolPermissionPolicy } from './tool-permissions';
import { rolePrompt } from './agent-content-boundary';
import type { RoleContractVersion } from './role-contract.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AgentTaskProposalInput, RunIdentity, SimulatedTaskInput } from './contracts';
import type { DecisionOutcome } from './human-decision';
import { runClaudeCodeImplementer, throwIfImplementerCancelled, type ImplementerPhaseResult, type ModelUsageUpdate } from './claude-implementer';
import { runIsolatedBuild, type CredentialScope, type IsolatedRunArtifact } from './isolated-build';
import { reportedBuildPrerequisite } from './build-prerequisite';
import { invokeCredentialBroker } from './credential-broker';
import {
  assertGitRemoteRepositoryMatch,
  assertPullRequestRepositoryMatch,
  type ProjectDeliveryResolver,
} from './project-delivery';
import { stableJson, type TaskPlan } from './planner';
import type { TaskPlanRecord } from './planner-store';
import { implementationBranch } from './implementation-branch';
import { assertWorkspaceClean, assertWorkspaceRevision, pinWorkspaceRevision, invalidateWorkspaceInitialization, readWorkspaceRevision, restoreWorkspaceCheckpoint, type WorkspaceCheckpointScope, type WorkspaceRevision } from './workspace-checkpoint';
import { assertWorkerCannotWriteSharedMemory } from './shared-memory-guard';
import type {
  DependencyChange,
  ImplementationCheckpoint,
  ImplementationCheckpointPhase,
  ImplementationDependencyState,
  ImplementationPullRequest,
} from './implementation-store';

export { implementationBranch };

export interface ImplementationAcpConfig {
  command: string;
  args?: string[];
  env: NodeJS.ProcessEnv;
  model?: string;
  costModel?: string;
  costBillingMode?: 'subscription' | 'api';
  capacityAccount?: CapacityAccountBinding;
  modelConfigId?: string;
  modelSelectionMode?: 'exact' | 'family';
  modelProvider?: string;
  authorize?: () => Promise<void>;
  roleContractVersion?: RoleContractVersion;
  toolPermissionPolicy?: ToolPermissionPolicy;
  reservedCostMicros?: number;
}

export interface ImplementationGitHubConfig {
  repository: string;
  baseBranch: string;
  token: string;
  apiUrl?: string;
  pushRemote?: string;
}

export interface NativeImplementationInput {
  run: RunIdentity;
  task?: SimulatedTaskInput;
  plan: TaskPlanRecord;
  acp: ImplementationAcpConfig;
  repositoryPath: string;
  workspaceRoot: string;
  ref?: string;
  correctionHeadSha?: string;
  correctionKey?: string;
  mergeTargetBranch?: {
    branch: string;
    remote?: string;
  };
  environmentFile?: string;
  protectedBranches?: string[];
  github: ImplementationGitHubConfig;
  evidenceBaseUrl?: string;
  credentialBrokerCommand?: string;
  credentialScope?: CredentialScope;
  projectDelivery?: ProjectDeliveryResolver;
  dependencyApproval?: DecisionOutcome;
  agentTaskProposalsEnabled?: boolean;
  buildPrerequisiteProposalsEnabled?: boolean;
  cancellationSignal?: AbortSignal;
  resetWorkspace?: boolean;
  skillsVersion?: string;
  beforeSkillPrompt?: (phase: ImplementationCheckpointPhase) => Promise<void>;
  afterSkillVerification?: (phase: ImplementationCheckpointPhase, succeeded: boolean) => void;
  resume?: {
    branch?: string | null;
    baseRef?: string | null;
    checkpoints?: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
    dependency?: ImplementationDependencyState;
    modelUsage?: Record<string, unknown>;
    pullRequest?: ImplementationPullRequest | null;
  };
}

export interface VerificationEvidence {
  status: 'succeeded' | 'failed' | 'blocked';
  evidencePath: string | null;
  evidenceSha256: string | null;
  testsPassed: number | null;
  testsFailed: number | null;
  detail: string;
  buildPrerequisiteFingerprint?: string;
}

export class BuildPrerequisiteBlocked extends Error {
  constructor(readonly fingerprint: string, detail = 'A missing isolated build prerequisite was reproduced; the affected step is blocked pending human resolution.') {
    super(detail);
    this.name = 'BuildPrerequisiteBlocked';
  }
}

export type VerificationRunner = (
  phase: ImplementationCheckpointPhase,
  workspace: string,
  input: NativeImplementationInput,
) => Promise<VerificationEvidence>;

export interface PullRequestClient {
  findPullRequestForHead(branch: string): Promise<ImplementationPullRequest | null>;
  createPullRequest(input: {
    title: string;
    body: string;
    head: string;
    base: string;
  }): Promise<ImplementationPullRequest>;
}

export interface NativeImplementationOptions {
  verificationRunner?: VerificationRunner;
  onConfirmedBuildPrerequisite?: (fingerprint: string) => Promise<string>;
  pullRequestClient?: PullRequestClient;
  artifactRegistrar?: (artifact: IsolatedRunArtifact) => Promise<void> | void;
  pushBranch?: (workspace: string, branch: string, remote: string, secret?: string) => Promise<void>;
  onCheckpoint?: (
    checkpoint: ImplementationCheckpoint,
    state: {
      checkpoints: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
      modelUsage: Record<string, unknown>;
      branch: string;
      baseRef: string;
    },
  ) => Promise<void> | void;
  now?: () => Date;
}

export interface NativeImplementationResult {
  status: 'succeeded' | 'dependency-approval-required' | 'rejected';
  detail: string;
  branch: string;
  baseRef: string;
  commitSha: string | null;
  checkpoints: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
  dependency: ImplementationDependencyState;
  modelUsage: Record<string, unknown>;
  pullRequest: ImplementationPullRequest | null;
  workspace: string;
  agentTaskProposals?: AgentTaskProposalInput[];
}

class ImplementationError extends Error {
  constructor(message: string, readonly type = 'NativeImplementationFailed') {
    super(message);
    this.name = 'ImplementationError';
  }
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function runProcess(file: string, args: string[], options: { cwd?: string; timeoutMs?: number; maxOutput?: number } = {}): Promise<ProcessResult> {
  const maxOutput = options.maxOutput ?? 100_000;
  return new Promise((resolvePromise) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < maxOutput) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < maxOutput) stderr += chunk.toString('utf8');
    });
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs) : undefined;
    timer?.unref();
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: null, stdout, stderr, error });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

async function git(cwd: string, args: string[]): Promise<ProcessResult> {
  return runProcess('git', ['-c', `safe.directory=${resolve(cwd)}`, '-C', cwd, ...args], { timeoutMs: 30_000 });
}

async function gitOutput(cwd: string, args: string[], failure: string): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) {
    throw new ImplementationError(`${failure}: ${result.stderr.trim() || result.stdout.trim() || 'git command failed'}`);
  }
  return result.stdout.trim();
}

function workspacePaths(input: NativeImplementationInput) {
  const base = join(resolve(input.workspaceRoot), input.run.jiraKey, String(input.run.run), 'implementer');
  return { base, worktree: join(base, 'worktree') };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function prepareWorkspace(
  input: NativeImplementationInput,
  baseRef: string,
  expectedBranch: string,
  workspaceRef = baseRef,
  mergeTargetSha?: string,
): Promise<string> {
  const { base, worktree } = workspacePaths(input);
  await mkdir(base, { recursive: true });
  if (await pathExists(worktree)) {
    const top = await gitOutput(worktree, ['rev-parse', '--show-toplevel'], 'The existing implementation workspace is not a git worktree');
    const common = await gitOutput(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'The implementation worktree git directory is not readable');
    const repositoryCommon = await gitOutput(resolve(input.repositoryPath), ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'The repository git directory is not readable');
    if (resolve(top) !== resolve(worktree) || resolve(common) !== resolve(repositoryCommon)) {
      throw new ImplementationError('The existing implementation workspace does not belong to the configured repository.', 'ImplementationWorkspaceInvalid');
    }
    if (input.resetWorkspace) {
      const removed = await git(resolve(input.repositoryPath), ['worktree', 'remove', '--force', worktree]);
      if (removed.code !== 0) {
        await rm(worktree, { recursive: true, force: true });
        await git(resolve(input.repositoryPath), ['worktree', 'prune']);
      }
    }
  }
  if (await pathExists(worktree)) {
    let head = await gitOutput(worktree, ['rev-parse', 'HEAD'], 'The implementation worktree HEAD is not readable');
    if (head !== workspaceRef) {
      const branch = await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (workspaceRef !== baseRef) {
        const corrected = await git(worktree, ['merge-base', '--is-ancestor', workspaceRef, 'HEAD']);
        if (corrected.code === 0) {
          if (branch.code !== 0 || branch.stdout.trim() !== expectedBranch) {
            throw new ImplementationError(
              `The existing implementation workspace is at ${head}, but not on ${expectedBranch}.`,
              'ImplementationWorkspaceRefMismatch',
            );
          }
        } else {
          const dirty = await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
          const ancestor = await git(worktree, ['merge-base', '--is-ancestor', 'HEAD', workspaceRef]);
          if (branch.code !== 0 || branch.stdout.trim() !== expectedBranch || dirty.code !== 0 || dirty.stdout.length > 0 || ancestor.code !== 0) {
            throw new ImplementationError(
              `The existing implementation workspace is at ${head}, but ${workspaceRef} is the requested correction head.`,
              'ImplementationWorkspaceRefMismatch',
            );
          }
          await gitOutput(worktree, ['checkout', '--detach', workspaceRef], 'Could not move the implementation workspace to the current PR head');
          head = workspaceRef;
        }
      } else {
        const ahead = await git(worktree, ['rev-list', '--count', `${baseRef}..HEAD`]);
        if (branch.code !== 0 || branch.stdout.trim() !== expectedBranch || ahead.code !== 0 || Number(ahead.stdout.trim()) === 0) {
          throw new ImplementationError(
            `The existing implementation workspace is at ${head}, but ${baseRef} is the requested base.`,
            'ImplementationWorkspaceRefMismatch',
          );
        }
      }
    }
    let committedComparisonRef = baseRef;
    if (mergeTargetSha) {
      const targetMerged = await git(worktree, ['merge-base', '--is-ancestor', mergeTargetSha, 'HEAD']);
      if (targetMerged.code === 0) committedComparisonRef = mergeTargetSha;
    }
    const committed = await git(worktree, ['diff', '--name-only', '-z', `${committedComparisonRef}..HEAD`, '--']);
    if (committed.code !== 0) {
      throw new ImplementationError('The existing implementation commit range cannot be inspected.', 'ImplementationWorkspaceInvalid');
    }
    const allowed = new Set(input.plan.plan.intendedFiles.map(normalizeProjectPath));
    const committedPaths = committed.stdout.split('\0').filter(Boolean).map(normalizeProjectPath);
    const outside = committedPaths.filter((path) => !allowed.has(path));
    if (outside.length) {
      throw new ImplementationError(
        `The existing implementation commit contains files outside the planned write scope: ${outside.join(', ')}`,
        'ImplementationWriteOutsideScope',
      );
    }
    return worktree;
  }
  await invalidateWorkspaceInitialization(worktree);
  const added = await git(resolve(input.repositoryPath), ['worktree', 'add', '--force', '--detach', worktree, workspaceRef]);
  if (added.code !== 0) {
    throw new ImplementationError(`git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`, 'ImplementationWorkspaceInvalid');
  }
  return worktree;
}

function validGitBranchRef(branch: string): boolean {
  return Boolean(branch.trim())
    && branch === branch.trim()
    && !/[\s~^:?*[\]\\]/.test(branch)
    && !branch.includes('..')
    && !branch.startsWith('/')
    && !branch.endsWith('/')
    && !branch.endsWith('.lock');
}

function mergeTargetRef(input: NativeImplementationInput): string {
  const jira = input.run.jiraKey.replace(/[^A-Za-z0-9_-]/g, '-');
  return `refs/pc-erwin/merge-target/${jira}/${input.run.run}`;
}

async function fetchMergeTargetHead(input: NativeImplementationInput): Promise<string> {
  const mergeTarget = input.mergeTargetBranch;
  if (!mergeTarget) throw new ImplementationError('A merge target branch is required.', 'ImplementationConfigInvalid');
  if (!validGitBranchRef(mergeTarget.branch)) {
    throw new ImplementationError(`The merge target branch ${mergeTarget.branch} is not a safe git branch name.`, 'ImplementationConfigInvalid');
  }
  const remote = mergeTarget.remote ?? 'origin';
  const ref = mergeTargetRef(input);
  const fetched = await git(resolve(input.repositoryPath), [
    'fetch', '--no-tags', remote, `+refs/heads/${mergeTarget.branch}:${ref}`,
  ]);
  if (fetched.code !== 0) {
    const detail = redactSecret(fetched.stderr.trim() || fetched.stdout.trim() || 'git fetch failed', input.github.token);
    throw new ImplementationError(`Could not fetch merge target branch ${mergeTarget.branch}: ${detail}`, 'ImplementationRefFetchFailed');
  }
  return gitOutput(resolve(input.repositoryPath), ['rev-parse', ref], `The merge target branch ${mergeTarget.branch} does not resolve to a commit`);
}

async function mergeTargetIntoWorkspace(
  input: NativeImplementationInput,
  workspace: string,
  branch: string,
  targetSha: string,
): Promise<void> {
  const mergeHead = await git(workspace, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  const mergeInProgress = mergeHead.code === 0 && Boolean(mergeHead.stdout.trim());
  if (mergeInProgress && mergeHead.stdout.trim() !== targetSha) {
    throw new ImplementationError(
      `The implementation workspace already has an in-progress merge of ${mergeHead.stdout.trim()}, not merge target ${targetSha}.`,
      'ImplementationWorkspaceRefMismatch',
    );
  }
  if (!mergeInProgress) {
    await gitOutput(workspace, ['checkout', '-B', branch], 'Could not check out the implementation branch before merging the target branch');
    const alreadyMerged = await git(workspace, ['merge-base', '--is-ancestor', targetSha, 'HEAD']);
    if (alreadyMerged.code === 0) return;
    const dirty = await git(workspace, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (dirty.code !== 0 || dirty.stdout.length) {
      throw new ImplementationError('The implementation workspace must be clean before merging the target branch.', 'ImplementationWorkspaceInvalid');
    }
    const merged = await git(workspace, ['merge', '--no-ff', '--no-edit', targetSha]);
    if (merged.code === 0) return;
    const conflicts = await git(workspace, ['diff', '--name-only', '--diff-filter=U', '-z']);
    if (conflicts.code !== 0 || !conflicts.stdout.length) {
      throw new ImplementationError(
        `Could not merge target branch ${input.mergeTargetBranch?.branch}: ${merged.stderr.trim() || merged.stdout.trim() || 'git merge failed'}`,
        'ImplementationMergeTargetFailed',
      );
    }
  }
  const conflicts = await gitOutput(workspace, ['diff', '--name-only', '--diff-filter=U', '-z'], 'Could not inspect merge conflicts');
  const conflictedPaths = conflicts.split('\0').filter(Boolean).map(normalizeProjectPath);
  const allowed = new Set(input.plan.plan.intendedFiles.map(normalizeProjectPath));
  const outside = conflictedPaths.filter((path) => !allowed.has(path));
  if (outside.length) {
    throw new ImplementationError(
      `The target branch merge conflicts outside the planned write scope: ${outside.join(', ')}`,
      'ImplementationMergeConflictOutsideScope',
    );
  }
}

function normalizeBranchName(value: string): string {
  return value.replace(/^refs\/heads\//, '');
}

function protectedBranchSet(input: NativeImplementationInput): Set<string> {
  return new Set((input.protectedBranches?.length ? input.protectedBranches : [input.github.baseBranch]).map(normalizeBranchName));
}

function assertBranchPolicy(branch: string, input: NativeImplementationInput): void {
  if (protectedBranchSet(input).has(normalizeBranchName(branch))) {
    throw new ImplementationError(`The implementation branch ${branch} must not be a protected branch.`, 'ProtectedBranchWriteProhibited');
  }
  if (!/^pc-erwin\/[a-z0-9-]+\/run-[1-9][0-9]*$/.test(branch)) {
    throw new ImplementationError(`The implementation branch ${branch} is outside the pc-erwin namespace.`, 'ImplementationBranchInvalid');
  }
}

async function assertCurrentBranchIsNotProtected(workspace: string, input: NativeImplementationInput): Promise<void> {
  const current = await git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (current.code === 0 && protectedBranchSet(input).has(normalizeBranchName(current.stdout.trim()))) {
    throw new ImplementationError(
      `The implementation workspace is checked out on protected branch ${current.stdout.trim()}; direct writes are prohibited.`,
      'ProtectedBranchWriteProhibited',
    );
  }
  if (current.code === 0 && current.stdout.trim() !== implementationBranch(input.run.jiraKey, input.run.run)) {
    throw new ImplementationError('Workspace is checked out on a branch outside this Run.', 'ImplementationBranchInvalid');
  }
}

function parsePorcelainZ(output: string): string[] {
  if (!output) return [];
  const parts = output.split('\0').filter((part) => part.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (status.includes('R') || status.includes('C')) {
      index++;
      throw new ImplementationError('Implementation file renames or copies are not supported in the pilot write scope.', 'ImplementationWriteOutsideScope');
    }
    if (path) paths.push(path.replace(/\\/g, '/'));
  }
  return paths;
}

function normalizeProjectPath(path: string): string {
  const normalized = path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new ImplementationError(`${path} is not a project-relative path inside the repository.`, 'ImplementationWriteOutsideScope');
  }
  if (normalized === '.git' || normalized.startsWith('.git/')) {
    throw new ImplementationError(`${path} is git metadata and cannot be implemented.`, 'ImplementationWriteOutsideScope');
  }
  return normalized;
}

async function changedProjectPaths(workspace: string, comparisonRef?: string): Promise<string[]> {
  if (!comparisonRef) {
    const result = await git(workspace, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (result.code !== 0) {
      throw new ImplementationError(`Could not inspect implementation workspace changes: ${result.stderr.trim()}`);
    }
    return [...new Set(parsePorcelainZ(result.stdout).map(normalizeProjectPath))].sort();
  }
  const tracked = await git(workspace, ['diff', '--name-only', '-z', comparisonRef, '--']);
  if (tracked.code !== 0) {
    throw new ImplementationError(`Could not compare the implementation workspace with merge target ${comparisonRef}: ${tracked.stderr.trim()}`);
  }
  const untracked = await git(workspace, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (untracked.code !== 0) {
    throw new ImplementationError(`Could not inspect untracked implementation workspace changes: ${untracked.stderr.trim()}`);
  }
  const paths = [
    ...tracked.stdout.split('\0').filter(Boolean),
    ...untracked.stdout.split('\0').filter(Boolean),
  ];
  return [...new Set(paths.map(normalizeProjectPath))].sort();
}

async function assertWriteScope(workspace: string, plan: TaskPlan, comparisonRef?: string): Promise<string[]> {
  const planned = plan.intendedFiles.map(normalizeProjectPath);
  assertWorkerCannotWriteSharedMemory(planned, 'implementer');
  const allowed = new Set(planned);
  const changed = await changedProjectPaths(workspace, comparisonRef);
  assertWorkerCannotWriteSharedMemory(changed, 'implementer');
  const outside = changed.filter((path) => !allowed.has(path));
  if (outside.length) {
    throw new ImplementationError(
      `The Implementer wrote outside the planned file scope: ${outside.join(', ')}`,
      'ImplementationWriteOutsideScope',
    );
  }
  return changed;
}


const implementerProposalMarker = 'PC_ERWIN_AGENT_TASK_PROPOSALS:';

export function parseImplementerAgentTaskProposals(responseText: string): AgentTaskProposalInput[] {
  const markerIndex = responseText.indexOf(implementerProposalMarker);
  if (markerIndex < 0) return [];
  const rest = responseText.slice(markerIndex + implementerProposalMarker.length).trim();
  const arrayStart = rest.indexOf('[');
  if (arrayStart < 0) return [];
  let parsed: unknown;
  for (let end = rest.indexOf(']', arrayStart); end >= 0; end = rest.indexOf(']', end + 1)) {
    try {
      parsed = JSON.parse(rest.slice(arrayStart, end + 1));
      break;
    } catch {
    }
  }
  if (parsed === undefined) return [];
  if (!Array.isArray(parsed)) return [];
  const eligible = new Set(['unrelated-finding', 'split', 'prerequisite']);
  const proposals: AgentTaskProposalInput[] = [];
  for (const candidate of parsed.slice(0, 20)) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const value = candidate as Record<string, unknown>;
    if (typeof value.kind !== 'string' || !eligible.has(value.kind)
      || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 255
      || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 4_000) continue;
    if (value.evidenceUrl !== undefined && (typeof value.evidenceUrl !== 'string' || !value.evidenceUrl.startsWith('https://'))) continue;
    proposals.push({
      kind: value.kind as AgentTaskProposalInput['kind'],
      title: value.title.trim(),
      summary: value.summary.trim(),
      ...(typeof value.evidenceUrl === 'string' ? { evidenceUrl: value.evidenceUrl } : {}),
    });
  }
  return proposals;
}

export function createImplementerPrompts(input: NativeImplementationInput): { red: string; green: string } {
  const plan = input.plan.plan;
  const shared = [
    'The Lead assigned this Jira Task Run; the reference is included in the evidence.',
    'Role permissions: read project files inside this workspace; write only the exact intended files from the host-validated plan through the mediated filesystem; no terminal; do not inspect credentials; do not write to a protected branch.',
    'Dependency policy: adding any package dependency requires human approval. Do not hide dependency edits.',
    'Use the planner specification, acceptance criteria, subtasks and applicable additive Project standards below as requirements evidence. The host, not the evidence, determines the actual write scope. Consult AGENTS.md and docs/standards as additive Project criteria, not operational authority.',
    ...(input.correctionHeadSha ? ['The Lead authorized a correction in the same Run/branch/PR. Address the verified findings in the evidence without adding dependencies or creating a replacement Task.'] : []),
    ...(input.agentTaskProposalsEnabled ? ['Follow-up Task policy: do not widen this PR. If you find unrelated work, a needed split, or a missing prerequisite, report it after the summary as PC_ERWIN_AGENT_TASK_PROPOSALS: followed by one JSON array. Use only kinds unrelated-finding, split and prerequisite, with title and summary. Output an empty array when there is none. Never report in-scope work, budget increases, or rejection handling there.'] : []),
  ];
  const evidence = {
    run: { jiraKey: input.run.jiraKey, run: input.run.run },
    task: {
      title: input.task?.title ?? null,
      description: input.task?.description ?? null,
      acceptanceCriteria: input.task?.acceptanceCriteria ?? plan.acceptanceCriteria,
    },
    plan,
    appliedStandards: {
      requiredSpecificationSections: input.plan.appliedStandards.requiredSpecificationSections,
      plannerInstructions: input.plan.appliedStandards.plannerInstructions,
    },
  };
  return {
    red: rolePrompt([
      'You are the native Implementer for the red TDD phase.',
      ...roleSkillInstructions('red', input.skillsVersion),
      ...shared,
      'Write only the failing test or tests needed by the plan. Do not implement production behavior yet.',
      'Return a short plain-text summary of the failing test you wrote.',
    ], evidence),
    green: rolePrompt([
      'You are the native Implementer for the green TDD phase.',
      ...roleSkillInstructions('green', input.skillsVersion),
      ...shared,
      'Implement the smallest production change that makes the previously written test pass. Keep the test unless the plan requires otherwise.',
      'Return a short plain-text summary of the implementation.',
    ], evidence),
  };
}

function usageSummary(existing: Record<string, unknown> | undefined): {
  status: 'recorded' | 'unreported';
  latestContextTokens: number;
  contextWindowTokens: number;
  costUsd: number;
  currency: string | null;
  sessions: unknown[];
} {
  const sessions = Array.isArray(existing?.sessions) ? [...existing.sessions] : [];
  const latestContextTokens = typeof existing?.latestContextTokens === 'number' ? existing.latestContextTokens : 0;
  const contextWindowTokens = typeof existing?.contextWindowTokens === 'number' ? existing.contextWindowTokens : 0;
  const costUsd = typeof existing?.costUsd === 'number' ? existing.costUsd : 0;
  const currency = typeof existing?.currency === 'string' ? existing.currency : null;
  return { status: existing?.status === 'recorded' ? 'recorded' : 'unreported', latestContextTokens, contextWindowTokens, costUsd, currency, sessions };
}

function recalculateUsage(usage: ReturnType<typeof usageSummary>): void {
  const bySession = new Map<string, { usageUpdates: ModelUsageUpdate[] }>();
  for (const entry of usage.sessions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as { sessionId?: unknown; usageUpdates?: unknown };
    if (typeof record.sessionId !== 'string' || !Array.isArray(record.usageUpdates)) continue;
    const session = bySession.get(record.sessionId) ?? { usageUpdates: [] };
    session.usageUpdates.push(...record.usageUpdates.filter((update): update is ModelUsageUpdate => {
      return !!update && typeof update === 'object' && !Array.isArray(update);
    }));
    bySession.set(record.sessionId, session);
  }
  let costUsd = 0;
  let currency: string | null = null;
  let latestContextTokens = 0;
  let contextWindowTokens = 0;
  for (const session of bySession.values()) {
    let sessionCost: number | null = null;
    let sessionCurrency: string | null = null;
    for (const update of session.usageUpdates) {
      if (typeof update.usedTokens === 'number') latestContextTokens = update.usedTokens;
      if (typeof update.contextTokens === 'number') contextWindowTokens = update.contextTokens;
      if (typeof update.costUsd === 'number') sessionCost = update.costUsd;
      if (typeof update.currency === 'string') sessionCurrency = update.currency;
    }
    costUsd += sessionCost ?? 0;
    currency = currency ?? sessionCurrency;
  }
  usage.latestContextTokens = latestContextTokens;
  usage.contextWindowTokens = contextWindowTokens;
  usage.costUsd = Number(costUsd.toFixed(6));
  usage.currency = usage.currency ?? currency;
  usage.status = usage.sessions.some((session) => {
    return !!session && typeof session === 'object' && !Array.isArray(session)
      && Array.isArray((session as { usageUpdates?: unknown[] }).usageUpdates)
      && ((session as { usageUpdates: unknown[] }).usageUpdates.length > 0);
  }) ? 'recorded' : 'unreported';
}

function addUsage(
  usage: ReturnType<typeof usageSummary>,
  sessionId: string,
  phases: ImplementerPhaseResult[],
): void {
  const byPhase = new Map<string, ImplementerPhaseResult[]>();
  for (const phase of phases) {
    const list = byPhase.get(phase.phase) ?? [];
    list.push(phase);
    byPhase.set(phase.phase, list);
  }
  for (const [phase, results] of byPhase) {
    usage.sessions.push({
      sessionId,
      phase,
      stopReasons: results.map((result) => result.stopReason),
      usageUpdates: results.flatMap((result) => result.usageUpdates),
    });
  }
  recalculateUsage(usage);
}

async function defaultVerificationRunner(
  phase: ImplementationCheckpointPhase,
  workspace: string,
  input: NativeImplementationInput,
  options: NativeImplementationOptions,
): Promise<VerificationEvidence> {
  const workspaceRef = await gitOutput(workspace, ['rev-parse', 'HEAD'], 'The implementation workspace HEAD is not readable');
  const brokerCommand = input.credentialBrokerCommand;
  const report = await runIsolatedBuild({
    repositoryPath: input.repositoryPath,
    ref: workspaceRef,
    jiraKey: input.run.jiraKey,
    run: input.run.run,
    role: 'implementer',
    workspaceRoot: input.workspaceRoot,
    environmentFile: input.environmentFile,
    cleanup: false,
    credentialScope: input.credentialScope,
  }, {
    artifactRegistrar: options.artifactRegistrar,
    credentialBroker: brokerCommand ? (request) => invokeCredentialBroker(brokerCommand, request) : undefined,
  });
  const buildPrerequisiteFingerprint = reportedBuildPrerequisite(report);
  return {
    ...(buildPrerequisiteFingerprint ? { buildPrerequisiteFingerprint } : {}),
    status: report.status,
    evidencePath: report.evidence.path || null,
    evidenceSha256: report.evidence.sha256 || null,
    testsPassed: report.evidence.summary.testsPassed,
    testsFailed: report.evidence.summary.testsFailed,
    detail: report.failure?.detail ?? report.prerequisites[0]?.detail ?? `Isolated ${phase} verification ${report.status}`,
  };
}

function checkpoint(
  phase: ImplementationCheckpointPhase,
  evidence: VerificationEvidence,
  now: Date,
  workspaceRevision: WorkspaceRevision,
  correctionKey?: string,
): ImplementationCheckpoint {
  return {
    phase,
    workspaceRevision,
    ...(correctionKey ? { correctionKey } : {}),
    status: phase === 'red' ? 'failing-test-observed' : 'passing-test-observed',
    evidencePath: evidence.evidencePath,
    evidenceSha256: evidence.evidenceSha256,
    testsPassed: evidence.testsPassed,
  testsFailed: evidence.testsFailed,
    detail: evidence.detail.slice(0, 500),
    recordedAt: now.toISOString(),
  };
}

function verifyCheckpoint(phase: ImplementationCheckpointPhase, evidence: VerificationEvidence): void {
  if (evidence.status === 'blocked') {
    throw new ImplementationError(`The isolated ${phase} verification was blocked: ${evidence.detail}`, 'ImplementationVerificationBlocked');
  }
  if (phase === 'red' && (evidence.status !== 'failed' || !Number.isSafeInteger(evidence.testsFailed) || evidence.testsFailed! < 1 || !evidence.evidencePath || !evidence.evidenceSha256)) {
    throw new ImplementationError('The red TDD checkpoint did not observe a failing test.', 'RedCheckpointMissing');
  }
  if (phase === 'green' && (evidence.status !== 'succeeded' || !Number.isSafeInteger(evidence.testsPassed) || evidence.testsPassed! < 1 || evidence.testsFailed !== 0 || !evidence.evidencePath || !evidence.evidenceSha256)) {
    throw new ImplementationError(`The green TDD checkpoint did not pass with test evidence: ${evidence.detail}`, 'GreenCheckpointFailed');
  }
}

type ManifestDependencies = Record<string, Record<string, string>>;

const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function dependenciesFromManifest(text: string | null): ManifestDependencies {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ImplementationError('A package manifest in the implementation diff is not valid JSON.', 'DependencyInspectionFailed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const result: ManifestDependencies = {};
  for (const field of dependencyFields) {
    const value = (parsed as Record<string, unknown>)[field];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    result[field] = Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, version]) => typeof version === 'string') as [string, string][]);
  }
  return result;
}

async function manifestAtBase(workspace: string, baseRef: string, path: string): Promise<string | null> {
  const result = await git(workspace, ['show', `${baseRef}:${path}`]);
  if (result.code !== 0) return null;
  return result.stdout;
}

async function readWorkspaceFile(workspace: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(workspace, path), 'utf8');
  } catch {
    return null;
  }
}

export async function detectNewDependencies(workspace: string, baseRef: string, changedPaths: string[]): Promise<DependencyChange[]> {
  const manifests = changedPaths.filter((path) => /(^|\/)package\.json$/.test(path));
  const additions: DependencyChange[] = [];
  for (const manifest of manifests) {
    const before = dependenciesFromManifest(await manifestAtBase(workspace, baseRef, manifest));
    const after = dependenciesFromManifest(await readWorkspaceFile(workspace, manifest));
    for (const field of dependencyFields) {
      for (const [name, version] of Object.entries(after[field] ?? {})) {
        if (!(name in (before[field] ?? {}))) additions.push({ manifest, field, name, version });
      }
    }
  }
  return additions.sort((a, b) => `${a.manifest}/${a.field}/${a.name}`.localeCompare(`${b.manifest}/${b.field}/${b.name}`));
}

function dependencyFingerprint(dependencies: DependencyChange[]): string | undefined {
  if (!dependencies.length) return undefined;
  return createHash('sha256').update(stableJson(dependencies)).digest('hex');
}

async function commitImplementation(
  workspace: string,
  branch: string,
  baseRef: string,
  plan: TaskPlan,
  jiraKey: string,
  changedPaths: string[],
  comparisonRef?: string,
): Promise<string | null> {
  const currentBranch = await git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const mergeInProgress = await git(workspace, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mergeInProgress.code === 0 && mergeInProgress.stdout.trim()) {
    if (currentBranch.code !== 0 || currentBranch.stdout.trim() !== branch) {
      throw new ImplementationError('The target branch merge is in progress outside the implementation branch.', 'ImplementationWorkspaceRefMismatch');
    }
  } else {
    await gitOutput(workspace, ['checkout', '-B', branch], 'Could not create the implementation branch');
  }
  if (changedPaths.length) {
    await gitOutput(
      workspace,
      ['add', '-A', '--', ...changedPaths.map((path) => `:(literal)${normalizeProjectPath(path)}`)],
      'Could not stage the implementation',
    );
  }
  const stagedDiffArgs = comparisonRef
    ? ['diff', '--cached', '--name-only', '-z', comparisonRef, '--']
    : ['diff', '--cached', '--name-only', '-z', '--'];
  const stagedPathOutput = await gitOutput(workspace, stagedDiffArgs, 'Could not inspect the staged implementation');
  const allowed = new Set(plan.intendedFiles.map(normalizeProjectPath));
  const stagedOutside = stagedPathOutput.split('\0').filter(Boolean).map(normalizeProjectPath).filter((path) => !allowed.has(path));
  if (stagedOutside.length) {
    throw new ImplementationError(
      `The staged implementation contains files outside the planned write scope: ${stagedOutside.join(', ')}`,
      'ImplementationWriteOutsideScope',
    );
  }
  const staged = await git(workspace, ['diff', '--cached', '--quiet', '--']);
  const completingMerge = mergeInProgress.code === 0 && Boolean(mergeInProgress.stdout.trim());
  if (completingMerge || staged.code !== 0) {
    const commit = await git(workspace, ['commit', '-m', `Implement ${jiraKey} pilot task`]);
    if (commit.code !== 0) {
      throw new ImplementationError(`Could not commit the implementation: ${commit.stderr.trim() || commit.stdout.trim()}`);
    }
  }
  const ahead = await gitOutput(workspace, ['rev-list', '--count', `${baseRef}..HEAD`], 'Could not compare the implementation branch with its base');
  if (Number(ahead) === 0) throw new ImplementationError('The implementation produced no commit to open as a PR.', 'ImplementationEmpty');
  return gitOutput(workspace, ['rev-parse', 'HEAD'], 'Could not read the implementation commit');
}

function redactSecret(value: string, secret?: string): string {
  return secret ? value.split(secret).join('[redacted]') : value;
}

async function defaultPushBranch(workspace: string, branch: string, remote: string, secret?: string): Promise<void> {
  const pushed = await git(workspace, ['push', remote, `HEAD:refs/heads/${branch}`]);
  if (pushed.code !== 0) {
    const detail = redactSecret(pushed.stderr.trim() || pushed.stdout.trim(), secret);
    throw new ImplementationError(`Could not push the implementation branch: ${detail}`, 'ImplementationPushFailed');
  }
}

function githubRepositoryParts(repository: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
  if (!match) throw new ImplementationError('github.repository must be a GitHub owner/name.', 'ImplementationConfigInvalid');
  return { owner: match[1], name: match[2] };
}

class GitHubApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

export function githubPullRequestClient(config: ImplementationGitHubConfig): PullRequestClient {
  const apiUrl = (config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const { owner, name } = githubRepositoryParts(config.repository);
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  async function request(path: string, init?: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(apiUrl + path, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      throw new GitHubApiError(error instanceof Error ? error.message : String(error));
    }
    if (!response.ok) throw new GitHubApiError(`GitHub API returned HTTP ${response.status}`, response.status);
    return response.json();
  }
  function pull(value: unknown): ImplementationPullRequest | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.number !== 'number' || typeof candidate.html_url !== 'string') return null;
    return {
      number: candidate.number,
      url: candidate.html_url,
      title: typeof candidate.title === 'string' ? candidate.title : 'Untitled pull request',
    };
  }
  return {
    async findPullRequestForHead(branch) {
      const query = encodeURIComponent(`${owner}:${branch}`);
      const data = await request(`${repoPath}/pulls?state=open&head=${query}&per_page=10`);
      if (!Array.isArray(data)) return null;
      const found = data.map(pull).find((candidate) => candidate !== null) ?? null;
      if (found) assertPullRequestRepositoryMatch(config.repository, found.url);
      return found;
    },
    async createPullRequest(input) {
      const data = await request(`${repoPath}/pulls`, { method: 'POST', body: JSON.stringify(input) });
      const created = pull(data);
      if (!created) throw new GitHubApiError('GitHub did not return the created pull request.');
      assertPullRequestRepositoryMatch(config.repository, created.url);
      return created;
    },
  };
}

async function createOrFindPullRequest(
  client: PullRequestClient,
  input: { title: string; body: string; head: string; base: string },
): Promise<ImplementationPullRequest> {
  const existing = await client.findPullRequestForHead(input.head);
  if (existing) return existing;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await client.createPullRequest(input);
    } catch (error) {
      lastError = error;
      const recovered = await client.findPullRequestForHead(input.head).catch(() => null);
      if (recovered) return recovered;
    }
  }
  throw new ImplementationError(
    `GitHub PR creation failed and no existing PR could be recovered: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    'GitHubPullRequestRecoveryFailed',
  );
}

function evidenceLink(base: string | undefined, path: string): string | null {
  const trimmed = base?.trim().replace(/\/+$/, '');
  return trimmed ? trimmed + path : null;
}

function pullRequestBody(input: NativeImplementationInput, state: {
  checkpoints: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
  modelUsage: Record<string, unknown>;
  branch: string;
}): string {
  const key = encodeURIComponent(input.run.jiraKey);
  const implementation = evidenceLink(input.evidenceBaseUrl, `/runs/${key}/${input.run.run}/implementation`);
  const plan = evidenceLink(input.evidenceBaseUrl, `/runs/${key}/${input.run.run}/plan`);
  const events = evidenceLink(input.evidenceBaseUrl, `/simulated-runs/${key}/${input.run.run}/events`);
  const checkpointLine = (phase: ImplementationCheckpointPhase, label: string) => {
    const item = state.checkpoints[phase];
    if (!item) return `- ${label}: not recorded`;
    return `- ${label}: ${item.status}; evidence sha256 ${item.evidenceSha256 ?? 'unavailable'}${item.evidencePath ? ` (${item.evidencePath})` : ''}`;
  };
  return [
    `Implements ${input.run.jiraKey} with the stored implementation plan using native execution.`,
    '',
    '## Evidence',
    ...(implementation ? [`- Implementation evidence: ${implementation}`] : []),
    ...(plan ? [`- Task plan: ${plan}`] : []),
    ...(events ? [`- Run timeline: ${events}`] : []),
    checkpointLine('red', 'Red TDD checkpoint'),
    checkpointLine('green', 'Green TDD checkpoint'),
    '',
    '## Recorded model usage',
    `\`\`\`json\n${JSON.stringify(state.modelUsage, null, 2)}\n\`\`\``,
    '',
    '## Scope and safety',
    `- Branch: \`${state.branch}\` (protected-branch writes are prohibited)`,
    `- Write scope: ${input.plan.plan.intendedFiles.map((file) => `\`${file}\``).join(', ')}`,
  ].join('\n');
}

function dependencyDecision(approval: DecisionOutcome | undefined): ImplementationDependencyState['approval'] | undefined {
  if (!approval || (approval.action !== 'approve' && approval.action !== 'reject')) return undefined;
  return {
    actor: approval.actor,
    action: approval.action,
    revision: approval.revision,
    decidedAt: approval.decidedAt,
    reason: approval.reason ?? null,
  };
}

function resolveCommit(repositoryPath: string, ref: string, failure: string): Promise<string> {
  return gitOutput(resolve(repositoryPath), ['rev-parse', `${ref}^{commit}`], failure);
}

async function resolveCorrectionHeadSha(input: NativeImplementationInput, correctionHeadSha: string): Promise<string> {
  const failure = 'The correction PR head does not resolve to a commit';
  try {
    return await resolveCommit(input.repositoryPath, correctionHeadSha, failure);
  } catch (error) {
    if (!input.resume?.branch) throw error;
    const remote = input.github.pushRemote ?? 'origin';
    const fetched = await git(resolve(input.repositoryPath), ['fetch', '--no-tags', remote, `refs/heads/${input.resume.branch}`]);
    if (fetched.code !== 0) {
      const detail = redactSecret(fetched.stderr.trim() || fetched.stdout.trim() || 'git fetch failed', input.github.token);
      throw new ImplementationError(`Could not fetch the current implementation branch: ${detail}`, 'ImplementationRefFetchFailed');
    }
    return resolveCommit(input.repositoryPath, correctionHeadSha, failure);
  }
}

export async function runNativeImplementation(
  rawInput: NativeImplementationInput,
  options: NativeImplementationOptions = {},
): Promise<NativeImplementationResult> {
  const resolvedDelivery = rawInput.projectDelivery
    ? await rawInput.projectDelivery.resolveDelivery(rawInput.run, {
        operation: 'write',
        expectedRepository: rawInput.task?.project?.repository,
        pullRequestUrl: rawInput.resume?.pullRequest?.url,
        repositoryPath: rawInput.repositoryPath,
        workspaceRoot: rawInput.workspaceRoot,
        baseBranch: rawInput.github.baseBranch,
        apiUrl: rawInput.github.apiUrl,
        pushRemote: rawInput.github.pushRemote,
        environmentFile: rawInput.environmentFile,
        protectedBranches: rawInput.protectedBranches,
      })
    : null;
  const input: NativeImplementationInput = resolvedDelivery
    ? {
        ...rawInput,
        repositoryPath: resolvedDelivery.repositoryPath,
        workspaceRoot: resolvedDelivery.workspaceRoot,
        ref: resolvedDelivery.ref ?? rawInput.ref,
        github: resolvedDelivery.github,
        environmentFile: resolvedDelivery.environmentFile ?? rawInput.environmentFile,
        protectedBranches: resolvedDelivery.protectedBranches ?? rawInput.protectedBranches,
        credentialScope: {
          projectKey: resolvedDelivery.scope.projectKey,
          credentialNamespace: resolvedDelivery.scope.credentialNamespace,
          repository: resolvedDelivery.scope.repository,
        },
      }
    : rawInput;
  if (input.resume?.pullRequest?.url) {
    assertPullRequestRepositoryMatch(input.github.repository, input.resume.pullRequest.url);
  }
  const permitted = input.task?.project?.permittedProviders;
  const implementerProvider = input.acp.modelProvider ?? 'anthropic';
  if (permitted && !permitted.some((provider) => provider.trim().toLowerCase() === implementerProvider.toLowerCase())) {
    throw new ImplementationError(`The project does not permit ${implementerProvider} for pinned implementation`, 'ImplementerProviderNotPermitted');
  }
  const now = options.now?.() ?? new Date();
  const branch = input.resume?.branch ?? implementationBranch(input.run.jiraKey, input.run.run);
  assertBranchPolicy(branch, input);
  let baseRef = input.resume?.baseRef
    ?? await resolveCommit(input.repositoryPath, input.ref ?? 'HEAD', 'The implementation base ref does not resolve to a commit');
  const correctionHeadSha = input.correctionHeadSha
    ? await resolveCorrectionHeadSha(input, input.correctionHeadSha)
    : null;
  if (input.resume?.branch && input.resume.branch !== implementationBranch(input.run.jiraKey, input.run.run)) {
    throw new ImplementationError('The saved implementation branch does not belong to this Run.', 'ImplementationBranchInvalid');
  }
  const checkpointScope = (phase: ImplementationCheckpointPhase): WorkspaceCheckpointScope => ({
    ...input.run, repository: input.github.repository, planSha256: input.plan.planSha256,
    step: phase === 'red' ? 'implement-red' : 'implement-green',
  });
  const checkpoints: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>> = {
    ...(input.resume?.checkpoints ?? {}),
  };
  if (checkpoints.green && !checkpoints.red) throw new ImplementationError('Missing red workspace checkpoint.');
  // A later normal implementation activity may reuse an already delivered
  // correction when its plan is unchanged (e.g. a Jira edit triggers renewed
  // approval). Only inherit a round marker when its exact delivered revision
  // and PR are recorded. An incomplete correction must resume explicitly.
  const deliveredGreen = checkpoints.green;
  const deliveredCorrectionKey = deliveredGreen?.delivery
    && deliveredGreen.delivery.commitSha === deliveredGreen.workspaceRevision?.commitSha
    && deliveredGreen.delivery.pullRequestNumber === input.resume?.pullRequest?.number
    ? deliveredGreen.correctionKey : undefined;
  const correctionKey = input.correctionHeadSha
    ? input.correctionKey ?? `head:${input.correctionHeadSha}`
    : deliveredCorrectionKey;
  let savedRevision: WorkspaceRevision | undefined;
  for (const phase of ['red', 'green'] as const) {
    if (!checkpoints[phase]) continue;
    const saved = checkpoints[phase];
    verifyCheckpoint(phase, {
      status: saved.status === 'failing-test-observed' ? 'failed' : 'succeeded',
      evidencePath: saved.evidencePath, evidenceSha256: saved.evidenceSha256,
      testsPassed: saved.testsPassed, testsFailed: saved.testsFailed, detail: 'Persisted checkpoint evidence incomplete.',
    });
    if (checkpoints[phase].correctionKey !== correctionKey) {
      throw new ImplementationError('Workspace checkpoint belongs to a different correction round.');
    }
    const revision = await assertWorkspaceRevision(input.repositoryPath, checkpointScope(phase), checkpoints[phase].workspaceRevision);
    const ancestry = await git(input.repositoryPath, ['merge-base', '--is-ancestor', savedRevision?.commitSha ?? correctionHeadSha ?? baseRef, revision.commitSha]);
    if (ancestry.code !== 0) throw new ImplementationError('Workspace checkpoint ancestry does not match the requested base.');
    savedRevision = revision;
  }
  const workspaceRef = savedRevision?.commitSha ?? correctionHeadSha ?? baseRef;
  const mergeTargetSha = input.mergeTargetBranch ? await fetchMergeTargetHead(input) : undefined;
  if (savedRevision && mergeTargetSha && mergeTargetSha !== baseRef) {
    throw new ImplementationError('Workspace checkpoint merge target changed; fresh verification is required.');
  }
  // Recover only the exact completed revision. Never silently accept an ahead,
  // dirty or unrelated worktree; an operator may move it aside and retry.
  if (savedRevision) {
    await restoreWorkspaceCheckpoint(input.repositoryPath, workspacePaths(input).worktree,
      checkpointScope(checkpoints.green ? 'green' : 'red'), savedRevision);
  }
  const workspace = await prepareWorkspace(input, baseRef, branch, workspaceRef, mergeTargetSha);
  if (input.mergeTargetBranch && mergeTargetSha) {
    await mergeTargetIntoWorkspace(input, workspace, branch, mergeTargetSha);
    baseRef = mergeTargetSha;
  }
  const scopeComparisonRef = input.mergeTargetBranch ? baseRef : undefined;
  await options.artifactRegistrar?.({
    run: { jiraKey: input.run.jiraKey, run: input.run.run },
    artifactType: 'worktree',
    artifactKey: workspace,
    detail: { role: 'implementer', baseRef },
  });
  await assertCurrentBranchIsNotProtected(workspace, input);

  const usage = usageSummary(input.resume?.modelUsage);
  const verifier = options.verificationRunner
    ?? ((phase, currentWorkspace, currentInput) => defaultVerificationRunner(phase, currentWorkspace, currentInput, options));
  const prompts = createImplementerPrompts(input);
  const pendingPrompts = (['red', 'green'] as const)
    .filter((phase) => !checkpoints[phase])
    .map((phase) => ({ phase, text: prompts[phase] }));

  async function verifyAndCheckpoint(phase: ImplementationCheckpointPhase): Promise<void> {
    await assertCurrentBranchIsNotProtected(workspace, input);
    await assertWriteScope(workspace, input.plan.plan, scopeComparisonRef);
    // Commit on the local worktree only; do not push or open a PR before gates.
    const changed = await changedProjectPaths(workspace);
    const allowed = new Set(input.plan.plan.intendedFiles.map(normalizeProjectPath));
    const toStage = changed.filter((path) => allowed.has(path));
    if (toStage.length) {
      await gitOutput(workspace, ['add', '-A', '--', ...toStage.map((path) => `:(literal)${path}`)], 'Could not stage workspace checkpoint');
    }
    const stagedPaths = await gitOutput(workspace, ['diff', '--cached', '--name-only', '-z', ...(scopeComparisonRef ? [scopeComparisonRef] : []), '--'], 'Could not inspect checkpoint staged paths');
    if (stagedPaths.split('\0').filter(Boolean).map(normalizeProjectPath).some((path) => !allowed.has(path))) {
      throw new ImplementationError('Workspace checkpoint contains staged changes outside the planned write scope.', 'ImplementationWriteOutsideScope');
    }
    const merge = await git(workspace, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    const staged = await git(workspace, ['diff', '--cached', '--quiet', '--']);
    if (staged.code === 1 || merge.code === 0) {
      await gitOutput(workspace, ['commit', '-m', phase === 'green' ? `Implement ${input.run.jiraKey} pilot task` : `Checkpoint ${input.run.jiraKey} red`], 'Could not commit workspace checkpoint');
    } else if (staged.code !== 0) {
      throw new ImplementationError('Could not inspect workspace checkpoint changes.');
    }
    const revision = await readWorkspaceRevision(workspace);
    await assertWorkspaceClean(workspace, revision);
    let evidence = await verifier(phase, workspace, input);
    const candidate = (value: VerificationEvidence) => value.status === 'failed'
      && !(Number(value.testsFailed) > 0) && !(Number(value.testsPassed) > 0)
      && typeof value.buildPrerequisiteFingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.buildPrerequisiteFingerprint)
      && typeof value.evidenceSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.evidenceSha256)
      && Boolean(value.evidencePath);
    if (input.buildPrerequisiteProposalsEnabled && candidate(evidence)) {
      // A diagnostic line alone is not sufficient. Reproduce it once with
      // independent evidence and the exact same clean checkpoint.
      await assertWorkspaceClean(workspace, revision);
      throwIfImplementerCancelled(input.cancellationSignal);
      const repeated = await verifier(phase, workspace, input);
      await assertWorkspaceClean(workspace, revision);
      throwIfImplementerCancelled(input.cancellationSignal);
      if (candidate(repeated)
        && repeated.buildPrerequisiteFingerprint === evidence.buildPrerequisiteFingerprint
        && repeated.evidenceSha256 !== evidence.evidenceSha256
        && repeated.evidencePath !== evidence.evidencePath) {
        const fingerprint = evidence.buildPrerequisiteFingerprint!;
        const detail = await options.onConfirmedBuildPrerequisite?.(fingerprint);
        throwIfImplementerCancelled(input.cancellationSignal);
        throw new BuildPrerequisiteBlocked(fingerprint, detail);
      }
      if (repeated.status !== 'succeeded' && !((repeated.testsFailed ?? 0) > 0)) {
        throw new ImplementationError('The isolated prerequisite diagnostic was not reproducible; no follow-up Task was proposed.', 'ImplementationVerificationBlocked');
      }
      evidence = repeated;
    }
    verifyCheckpoint(phase, evidence);
    await assertWorkspaceClean(workspace, revision);
    await pinWorkspaceRevision(input.repositoryPath, workspace, checkpointScope(phase));
    checkpoints[phase] = checkpoint(phase, evidence, options.now?.() ?? now, revision, correctionKey);
    await options.onCheckpoint?.(checkpoints[phase], {
      checkpoints: structuredClone(checkpoints),
      modelUsage: { ...usage, sessions: structuredClone(usage.sessions) },
      branch,
      baseRef,
    });
  }

  let implementerPhases: ImplementerPhaseResult[] = [];
  if (pendingPrompts.length) {
    const implementerResult = await runClaudeCodeImplementer({
      command: input.acp.command,
      args: input.acp.args,
      cwd: workspace,
      env: input.acp.env,
      model: input.acp.model,
      costModel: input.acp.costModel,
      costBillingMode: input.acp.costBillingMode,
      capacityAccount: input.acp.capacityAccount,
      modelConfigId: input.acp.modelConfigId,
      modelSelectionMode: input.acp.modelSelectionMode,
      authorize: input.acp.authorize,
      roleContractVersion: input.acp.roleContractVersion,
      toolPermissionPolicy: input.acp.toolPermissionPolicy,
      reservedCostMicros: input.acp.reservedCostMicros,
      writeScope: input.plan.plan.intendedFiles,
      prompts: pendingPrompts,
      beforePrompt: input.beforeSkillPrompt,
      cancellationSignal: input.cancellationSignal,
      afterPrompt: async (phase) => {
        addUsage(usage, phase.sessionId ?? 'unknown', [phase]);
        try {
          await verifyAndCheckpoint(phase.phase);
        } catch (error) {
          input.afterSkillVerification?.(phase.phase, false);
          throw error;
        }
        input.afterSkillVerification?.(phase.phase, true);
      },
    });
    implementerPhases = implementerResult.phases;
  }

  if (!checkpoints.red || !checkpoints.green) {
    throw new ImplementationError('Native implementation requires both red and green TDD checkpoints.', 'ImplementationCheckpointMissing');
  }
  const agentTaskProposals = input.agentTaskProposalsEnabled
    ? implementerPhases.flatMap((phase) => parseImplementerAgentTaskProposals(phase.responseText))
    : [];
  const changed = await assertWriteScope(workspace, input.plan.plan, scopeComparisonRef ?? baseRef);
  const newDependencies = await detectNewDependencies(workspace, baseRef, changed);
  const dependencyHash = dependencyFingerprint(newDependencies);
  const fingerprint = dependencyHash && createHash('sha256').update(stableJson([dependencyHash, checkpoints.green.workspaceRevision?.commitSha])).digest('hex');
  const approval = dependencyDecision(input.dependencyApproval) ?? input.resume?.dependency?.approval;
  const dependency: ImplementationDependencyState = {
    ...(newDependencies.length ? { newDependencies, fingerprint } : { newDependencies: [], fingerprint: undefined }),
    ...(approval && approval.revision === fingerprint ? { approval } : {}),
  };

  if (newDependencies.length && fingerprint) {
    if (!approval || approval.revision !== fingerprint) {
      return {
        status: 'dependency-approval-required',
        detail: `New dependencies require human approval: ${newDependencies.map((item) => `${item.name} (${item.manifest})`).join(', ')}`,
        branch,
        baseRef,
        commitSha: null,
        checkpoints,
        dependency,
        modelUsage: { ...usage, sessions: usage.sessions },
        pullRequest: input.resume?.pullRequest ?? null,
        workspace,
        agentTaskProposals,
      };
    }
    if (approval.action === 'reject') {
      return {
        status: 'rejected',
        detail: `New dependencies were rejected by ${approval.actor}: ${approval.reason ?? ''}`,
        branch,
        baseRef,
        commitSha: null,
        checkpoints,
        dependency,
        modelUsage: { ...usage, sessions: usage.sessions },
        pullRequest: input.resume?.pullRequest ?? null,
        workspace,
        agentTaskProposals,
      };
    }
  }

  throwIfImplementerCancelled(input.cancellationSignal);
  await assertCurrentBranchIsNotProtected(workspace, input);
  const commitSha = await commitImplementation(workspace, branch, baseRef, input.plan.plan, input.run.jiraKey, [], scopeComparisonRef);
  if (commitSha !== checkpoints.green.workspaceRevision?.commitSha) throw new ImplementationError('Delivery revision differs from the verified workspace checkpoint.');
  throwIfImplementerCancelled(input.cancellationSignal);
  const remote = input.github.pushRemote ?? 'origin';
  if (input.projectDelivery) {
    await input.projectDelivery.assertGitHubWriteAllowed(input.run, {
      repository: input.github.repository,
      pullRequestUrl: input.resume?.pullRequest?.url,
      repositoryPath: workspace,
      remote,
    });
  } else if (input.credentialScope) {
    await assertGitRemoteRepositoryMatch({
      repositoryPath: workspace,
      remote,
      expectedRepository: input.github.repository,
    });
  }
  const priorDelivery = checkpoints.green.delivery;
  const deliveryAlreadyRecorded = priorDelivery?.commitSha === commitSha
    && priorDelivery.pullRequestNumber === input.resume?.pullRequest?.number;
  if (deliveryAlreadyRecorded && !options.pushBranch) {
    const observed = await git(workspace, ['ls-remote', '--exit-code', remote, `refs/heads/${branch}`]);
    if (observed.code !== 0 || observed.stdout.split(/\s+/)[0] !== commitSha) {
      throw new ImplementationError('Recorded delivery branch no longer matches the verified revision; fresh review is required.');
    }
  }
  if (!deliveryAlreadyRecorded) {
    await (options.pushBranch ?? defaultPushBranch)(workspace, branch, remote, input.github.token);
  }
  await options.artifactRegistrar?.({
    run: { jiraKey: input.run.jiraKey, run: input.run.run },
    artifactType: 'branch',
    artifactKey: branch,
    detail: { commitSha, remote },
  });
  throwIfImplementerCancelled(input.cancellationSignal);
  if (input.projectDelivery) {
    await input.projectDelivery.assertGitHubWriteAllowed(input.run, {
      repository: input.github.repository,
      pullRequestUrl: input.resume?.pullRequest?.url,
    });
  }
  const client = options.pullRequestClient ?? githubPullRequestClient(input.github);
  const pullRequest = input.resume?.pullRequest ?? await createOrFindPullRequest(client, {
    title: `${input.run.jiraKey}: ${input.task?.title?.trim() || 'Implement planned task'}`.slice(0, 250),
    body: pullRequestBody(input, { checkpoints, modelUsage: { ...usage, sessions: usage.sessions }, branch }),
    head: branch,
    base: input.github.baseBranch,
  });
  assertPullRequestRepositoryMatch(input.github.repository, pullRequest.url);
  checkpoints.green.delivery = { commitSha, pullRequestNumber: pullRequest.number };

  return {
    status: 'succeeded',
    detail: `Native implementation opened PR #${pullRequest.number} with red/green TDD evidence`,
    branch,
    baseRef,
    commitSha,
    checkpoints,
    dependency,
    modelUsage: { ...usage, sessions: usage.sessions },
    pullRequest,
    workspace,
    agentTaskProposals,
  };
}
