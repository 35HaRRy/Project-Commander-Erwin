import type { MergeQueueInspection, MergeQueueProtection, MergeQueueTarget } from './merge-queue';
import type { CiCheckObservation } from './verification';

export type SerializedMergeLaneStatus = 'waiting' | 'active' | 'completed' | 'released';
export type SerializedMergeRunStatus = 'queued' | 'merging' | 'conflict' | 'correcting' | 'merged' | 'blocked' | 'failed';

export interface SerializedMergePullRequest {
  number: number;
  state: string;
  merged: boolean;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  headSha: string;
  baseSha: string | null;
  baseBranch: string;
}

export interface SerializedMergeSnapshot {
  pullRequest: SerializedMergePullRequest;
}

export interface SerializedMergeTargetBranch {
  name: string;
  sha: string;
  protected: boolean;
}

export interface SerializedMergeAttemptRecord {
  round: number;
  approvedRevision: string;
  mergeHeadSha: string | null;
  outcome: string;
  detail: string;
  observedAt: string;
}

export interface SerializedMergeLoopRecord {
  laneStatus: SerializedMergeLaneStatus;
  queuePosition: number;
  status: SerializedMergeRunStatus;
  currentRound: number;
  target: MergeQueueTarget;
  protection: MergeQueueProtection;
  attempts: SerializedMergeAttemptRecord[];
  approvedRevision: string;
  approvedBy: string;
  targetSha: string | null;
  mergeHeadSha: string | null;
  mergedRevision: string | null;
  mergeCommitSha: string | null;
  detail: string;
}

export interface SerializedMergeLaneRecordInput extends SerializedMergeLoopRecord {
  laneKey: string;
  repository: string;
  targetBranch: string;
}

export type UpdateBranchResult =
  | { status: 'up-to-date' }
  | { status: 'merged'; sha: string }
  | { status: 'conflict'; detail: string };

export type DirectMergeResult =
  | { status: 'merged'; mergeCommitSha: string | null }
  | { status: 'head-mismatch'; detail: string }
  | { status: 'conflict'; detail: string }
  | { status: 'protection-blocked'; detail: string };


export type MechanicalMergeValidator = (input: {
  currentHeadSha: string;
  previousHeadSha: string;
  targetSha: string;
  targetBranch: string;
  pullRequestBranch: string;
}) => Promise<boolean>;

export interface SerializedMergeProvider {
  inspectTarget(branch?: string): Promise<MergeQueueInspection>;
  readPullRequest(target: MergeQueueTarget): Promise<SerializedMergeSnapshot>;
  readTargetBranch(branch: string): Promise<SerializedMergeTargetBranch>;
  readCommitParents(sha: string): Promise<string[]>;
  mergeTargetIntoPullRequestBranch(input: {
    targetBranch: string;
    targetSha: string;
    pullRequestBranch: string;
    commitMessage: string;
  }): Promise<UpdateBranchResult>;
  listChecks(headSha: string, target: MergeQueueTarget): Promise<CiCheckObservation[]>;
  mergePullRequest(input: {
    number: number;
    headSha: string;
    commitTitle: string;
    commitMessage: string;
  }): Promise<DirectMergeResult>;
}

export class UncertainSerializedMergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UncertainSerializedMergeError';
  }
}

export class MechanicalMergeValidationConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MechanicalMergeValidationConfigurationError';
  }
}

export function validMergeSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

export function sameMergeSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function serializedMergeLaneKey(repository: string, targetBranch: string): string {
  return `${repository.trim().toLowerCase()}#${targetBranch.trim()}`;
}

export function serializedMergeProtectionProblem(inspection: Pick<MergeQueueInspection, 'protection'>): string | null {
  const problems: string[] = [];
  if (!inspection.protection.protected) problems.push('the target branch is not protected');
  if (!inspection.protection.strictRequiredChecks) {
    problems.push('GitHub is not configured to require up-to-date branches before merging');
  }
  if (!inspection.protection.requiredChecks.length) {
    problems.push('the target branch has no required checks, so GitHub cannot enforce passing checks');
  }
  return problems.length ? problems.join('; ') : null;
}

export function mechanicalMergeHeadAccepted(input: {
  currentHeadSha: string;
  previousHeadSha: string;
  targetSha: string;
  parents: string[];
}): boolean {
  if (!validMergeSha(input.currentHeadSha) || !validMergeSha(input.previousHeadSha) || !validMergeSha(input.targetSha)) return false;
  const parents = input.parents.map((parent) => parent.toLowerCase());
  return parents.length === 2
    && parents[0] === input.previousHeadSha.toLowerCase()
    && parents[1] === input.targetSha.toLowerCase();
}

export function serializedMergeConflictHandoff(input: {
  target: MergeQueueTarget;
  revision: string;
  detail: string;
  round: number;
}): string {
  const detail = input.detail.trim() || 'GitHub could not merge the approved head through the serialized fallback';
  return [
    `The serialized merge fallback could not merge PR #${input.target.number} at approved revision ${input.revision} in conflict round ${input.round}.`,
    `Merge result: ${detail}`,
    `Correct the same branch/PR (${input.target.branch}) in the same Run through implementation. Resolve the conflict with the current target branch and any semantic incompatibility in the combined result. Do not create a replacement Task or PR.`,
    'After implementation produces a new head, CI must verify it, independent review must approve it, and the supervisor must give renewed human approval before the PR is merged again.',
  ].join('\n').slice(0, 4_000);
}

export function initialSerializedMergeRecord(input: {
  laneKey: string;
  repository: string;
  targetBranch: string;
  target: MergeQueueTarget;
  approvedRevision: string;
  approvedBy: string;
  protection: MergeQueueProtection;
  conflictRound?: number;
}): SerializedMergeLaneRecordInput {
  return {
    laneKey: input.laneKey,
    repository: input.repository,
    targetBranch: input.targetBranch,
    laneStatus: 'waiting',
    queuePosition: 0,
    status: 'queued',
    currentRound: Math.max(1, (input.conflictRound ?? 0) + 1),
    target: input.target,
    protection: input.protection,
    attempts: [],
    approvedRevision: input.approvedRevision,
    approvedBy: input.approvedBy,
    targetSha: null,
    mergeHeadSha: null,
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'Waiting for the serialized merge lane',
  };
}

export function appendSerializedMergeAttempt(
  record: SerializedMergeLoopRecord,
  input: { outcome: string; detail: string; mergeHeadSha?: string | null },
): SerializedMergeLoopRecord {
  const next = structuredClone(record);
  const attempt: SerializedMergeAttemptRecord = {
    round: next.currentRound,
    approvedRevision: next.approvedRevision,
    mergeHeadSha: input.mergeHeadSha === undefined ? next.mergeHeadSha : input.mergeHeadSha,
    outcome: input.outcome,
    detail: input.detail.slice(0, 1_000),
    observedAt: new Date().toISOString(),
  };
  const existing = next.attempts.findIndex((candidate) => candidate.round === attempt.round
    && candidate.approvedRevision === attempt.approvedRevision
    && candidate.outcome === attempt.outcome);
  if (existing >= 0) next.attempts[existing] = attempt;
  else next.attempts.push(attempt);
  return next;
}
