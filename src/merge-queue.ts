import type { VerificationTarget } from './verification';

export type MergeQueueTarget = VerificationTarget & { baseBranch?: string };

export type MergeQueueEntryState = 'QUEUED' | 'AWAITING_CHECKS' | 'MERGEABLE' | 'UNMERGEABLE' | 'LOCKED';

export interface MergeQueueEntrySnapshot {
  id: string;
  state: MergeQueueEntryState;
  position: number;
  enqueuedAt: string;
  headSha: string | null;
  baseSha: string | null;
}

export interface MergeQueueSnapshot {
  pullRequest: {
    nodeId: string;
    number: number;
    state: string;
    merged: boolean;
    mergedAt: string | null;
    mergeCommitSha: string | null;
    headSha: string;
    baseSha: string | null;
    baseBranch: string;
    isInMergeQueue: boolean;
  };
  entry: MergeQueueEntrySnapshot | null;
}

export interface RequiredMergeQueueCheck {
  context: string;
  appId: number | null;
}

export interface MergeQueueProtection {
  protected: boolean;
  mergeQueueConfigured: boolean;
  strictRequiredChecks: boolean;
  requiredChecks: RequiredMergeQueueCheck[];
}

export type MergeQueueIssueCategory = 'unsupported' | 'configuration' | 'service' | 'inconclusive';

export interface MergeQueueIssue {
  code: string;
  category: MergeQueueIssueCategory;
  detail: string;
}

export interface MergeQueueInspection {
  eligibility: 'eligible' | 'ineligible' | 'unknown';
  path: 'native' | null;
  branch: string;
  protection: MergeQueueProtection;
  issues: MergeQueueIssue[];
}

export type MergeQueueEvaluation =
  | { status: 'not-queued' }
  | { status: 'uncertain'; detail: string }
  | { status: 'stale-head'; currentHeadSha: string; detail: string }
  | { status: 'closed-unmerged'; detail: string }
  | { status: 'queued'; entry: MergeQueueEntrySnapshot }
  | { status: 'awaiting-checks'; entry: MergeQueueEntrySnapshot }
  | { status: 'mergeable'; entry: MergeQueueEntrySnapshot }
  | { status: 'conflict'; entry: MergeQueueEntrySnapshot; detail: string }
  | { status: 'merged'; mergedAt: string | null; mergeCommitSha: string | null; detail: string };

function validSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

function sameSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function evaluateMergeQueueSnapshot(snapshot: MergeQueueSnapshot, approvedRevision: string): MergeQueueEvaluation {
  if (!validSha(approvedRevision)) throw new Error('Merge queue evaluation requires a full approved head SHA.');
  const pullRequest = snapshot.pullRequest;
  if (!sameSha(pullRequest.headSha, approvedRevision)) {
    return {
      status: 'stale-head',
      currentHeadSha: pullRequest.headSha,
      detail: `The PR head changed from approved revision ${approvedRevision} to ${pullRequest.headSha} before merge`,
    };
  }
  if (pullRequest.merged || pullRequest.state === 'MERGED') {
    return {
      status: 'merged',
      mergedAt: pullRequest.mergedAt,
      mergeCommitSha: pullRequest.mergeCommitSha,
      detail: `GitHub confirms PR #${pullRequest.number} merged`,
    };
  }
  if (pullRequest.state === 'CLOSED') {
    return { status: 'closed-unmerged', detail: `PR #${pullRequest.number} was closed without merging` };
  }
  const entry = snapshot.entry;
  if (!entry) {
    if (pullRequest.isInMergeQueue) {
      return { status: 'uncertain', detail: 'GitHub says the PR is in the merge queue but did not return its queue entry' };
    }
    return { status: 'not-queued' };
  }
  if (entry.state === 'UNMERGEABLE') {
    return {
      status: 'conflict',
      entry: structuredClone(entry),
      detail: `GitHub marked the merge queue entry UNMERGEABLE while testing the approved head against base ${entry.baseSha}`,
    };
  }
  if (entry.state === 'AWAITING_CHECKS') return { status: 'awaiting-checks', entry: structuredClone(entry) };
  if (entry.state === 'MERGEABLE' || entry.state === 'LOCKED') return { status: 'mergeable', entry: structuredClone(entry) };
  return { status: 'queued', entry: structuredClone(entry) };
}

export function mergeConflictHandoff(input: {
  target: MergeQueueTarget;
  revision: string;
  detail: string;
  round: number;
}): string {
  const detail = input.detail.trim() || 'GitHub could not merge the approved head through the native queue';
  return [
    `GitHub Merge Queue could not merge PR #${input.target.number} at approved revision ${input.revision} in conflict round ${input.round}.`,
    `Queue result: ${detail}`,
    `Correct the same branch/PR (${input.target.branch}) in the same Run. Resolve the conflict with the current target branch and any semantic incompatibility in the combined result. Do not create a replacement Task or PR.`,
    'After implementation produces a new head, CI must verify it, independent review must approve it, and the supervisor must give renewed human approval before the PR is queued again.',
  ].join('\n').slice(0, 4_000);
}

export type MergeQueueMergeResult =
  | { status: 'merged'; detail: string; mergeCommitSha?: string | null; mergedAt?: string | null }
  | { status: 'conflict'; detail: string; entry?: MergeQueueEntrySnapshot; handoff?: string }
  | { status: 'blocked' | 'rejected' | 'stale' | 'unsupported' | 'configuration-error' | 'service-error' | 'closed-unmerged' | 'uncertain'; detail: string; protectionBlocked?: boolean };

export type MergeQueueLoopResult =
  | { status: 'merged'; detail: string; mergeCommitSha?: string | null; mergedAt?: string | null; conflictRounds: number }
  | { status: 'blocked' | 'rejected' | 'stale' | 'unsupported' | 'configuration-error' | 'service-error' | 'closed-unmerged' | 'uncertain'; detail: string; protectionBlocked?: boolean; approvedRevision?: string; conflictRounds?: number };

export async function runNativeMergeQueueLoop(input: {
  target: MergeQueueTarget;
  approvedRevision: string;
  maxConflictRounds?: number;
  initialConflictRound?: number;
  mergeApprovedRevision: (request: { revision: string; conflictRound: number }) => Promise<MergeQueueMergeResult>;
  correctConflict: (request: {
    round: number;
    revision: string;
    detail: string;
    handoff: string;
    entry?: MergeQueueEntrySnapshot;
  }) => Promise<{ status: 'corrected'; headSha: string; detail: string } | { status: 'not-corrected' | 'stale' | 'unavailable'; detail: string }>;
  verifyAndReview: (request: { round: number; headSha: string }) => Promise<{ status: 'approved'; detail: string } | { status: 'rejected'; detail: string }>;
  renewApproval: (request: { round: number; headSha: string }) => Promise<
    | { status: 'approved'; approvedRevision: string; approvedBy: string; detail: string }
    | { status: 'rejected'; detail: string }
  >;
}): Promise<MergeQueueLoopResult> {
  if (!validSha(input.approvedRevision)) throw new Error('The native merge queue requires a full approved head SHA.');
  const maxConflictRounds = input.maxConflictRounds ?? 3;
  if (!Number.isInteger(maxConflictRounds) || maxConflictRounds < 1 || maxConflictRounds > 10) {
    throw new Error('maxConflictRounds must be an integer between 1 and 10.');
  }
  if (!Number.isInteger(input.initialConflictRound ?? 0) || (input.initialConflictRound ?? 0) < 0 || (input.initialConflictRound ?? 0) > maxConflictRounds) {
    throw new Error('initialConflictRound must be an integer between 0 and maxConflictRounds.');
  }
  let revision = input.approvedRevision;
  for (let conflictRound = input.initialConflictRound ?? 0;;) {
    const merged = await input.mergeApprovedRevision({ revision, conflictRound });
    if (merged.status === 'merged') {
      return { ...merged, conflictRounds: conflictRound };
    }
    if (merged.status !== 'conflict') {
      return {
        status: merged.status,
        detail: merged.detail,
        approvedRevision: revision,
        conflictRounds: conflictRound,
        ...(merged.protectionBlocked ? { protectionBlocked: true } : {}),
      };
    }
    if (conflictRound >= maxConflictRounds) {
      return {
        status: 'blocked',
        detail: `The merge queue still could not merge the PR after ${maxConflictRounds} conflict correction rounds: ${merged.detail}`,
        conflictRounds: conflictRound,
      };
    }

    conflictRound += 1;
    const handoff = merged.handoff ?? mergeConflictHandoff({
      target: input.target,
      revision,
      detail: merged.detail,
      round: conflictRound,
    });
    const correction = await input.correctConflict({
      round: conflictRound,
      revision,
      detail: merged.detail,
      handoff,
      entry: merged.entry,
    });
    if (correction.status !== 'corrected' || !validSha(correction.headSha)) {
      return { status: 'blocked', detail: `Merge conflict correction round ${conflictRound} did not produce a valid new PR head: ${correction.detail}` };
    }
    const reviewed = await input.verifyAndReview({ round: conflictRound, headSha: correction.headSha });
    if (reviewed.status !== 'approved') return { status: 'rejected', detail: reviewed.detail };
    const renewed = await input.renewApproval({ round: conflictRound, headSha: correction.headSha });
    if (renewed.status !== 'approved') return { status: 'rejected', detail: renewed.detail };
    if (!validSha(renewed.approvedRevision)) {
      return {
        status: 'blocked',
        detail: `Renewed approval did not bind a full corrected revision: ${renewed.approvedRevision ?? 'no revision'}`,
      };
    }
    if (sameSha(renewed.approvedRevision, revision)) {
      return {
        status: 'blocked',
        detail: `Renewed approval still covers the conflicted revision ${revision}; correction and review must produce a new head`,
      };
    }
    revision = renewed.approvedRevision;
  }
}
