import type { RunKey } from './contracts';
import type { DecisionOutcome, DecisionRequest } from './human-decision';
import type { IndependentReviewRunRecord } from './independent-review-store';
import type { TaskPlanRecord } from './planner-store';
import type { VerificationRunRecord } from './verification-store';
import type { VerificationTarget } from './verification';

export const prApprovalGate = 'pr-approval';

export type PrApprovalStatus = 'awaiting-decision' | 'correcting' | 'approved' | 'stale';
export type PrApprovalRoundStatus = 'awaiting-decision' | 'approved' | 'rejected' | 'invalidated';

export interface PrApprovalEvidence {
  plan: {
    sha256: string;
    specification: string;
    acceptanceCriteria: string[];
    intendedFiles: string[];
    subtasks: TaskPlanRecord['plan']['subtasks'];
  };
  pullRequest: VerificationTarget & { headSha: string };
  ci: {
    status: VerificationRunRecord['status'];
    detail: string;
    currentRound: number;
    verifiedHeadSha: string;
    requiredChecks: VerificationRunRecord['requiredChecks'];
    rounds: VerificationRunRecord['rounds'];
  };
  independentReview: {
    status: IndependentReviewRunRecord['status'];
    detail: string;
    currentRound: number;
    reviewedHeadSha: string;
    reviewerProvider: string;
    reviewerTier: IndependentReviewRunRecord['reviewerTier'];
    rounds: IndependentReviewRunRecord['rounds'];
  };
}

export interface PrApprovalRoundRecord {
  round: number;
  revision: string;
  requestedAt: string;
  status: PrApprovalRoundStatus;
  evidence: PrApprovalEvidence;
  decision: DecisionOutcome | null;
  invalidatedAt: string | null;
  invalidationReason: string | null;
}

export interface PrApprovalLoopRecord {
  status: PrApprovalStatus;
  currentRound: number;
  target: VerificationTarget;
  rounds: PrApprovalRoundRecord[];
  approvedRevision: string | null;
  approvedBy: string | null;
  detail: string;
}

type VerificationEvidenceInput = Pick<VerificationRunRecord,
  'status' | 'detail' | 'currentRound' | 'requiredChecks' | 'rounds'
>;
type IndependentReviewEvidenceInput = Pick<IndependentReviewRunRecord,
  'status' | 'detail' | 'currentRound' | 'reviewerProvider' | 'reviewerTier' | 'context' | 'rounds'
>;
type PlanEvidenceInput = Pick<TaskPlanRecord, 'planSha256' | 'plan'>;

function validSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

export function latestVerificationHeadSha(record: Pick<VerificationRunRecord, 'rounds'> | null | undefined): string | null {
  for (const round of [...(record?.rounds ?? [])].reverse()) {
    const head = round.assessment?.headSha;
    if (typeof head === 'string' && validSha(head)) return head;
  }
  return null;
}

function headFromCiEvidence(ciEvidence: unknown): string | null {
  if (!ciEvidence || typeof ciEvidence !== 'object' || Array.isArray(ciEvidence)) return null;
  const rounds = (ciEvidence as { rounds?: unknown }).rounds;
  if (!Array.isArray(rounds)) return null;
  for (const round of [...rounds].reverse()) {
    if (!round || typeof round !== 'object' || Array.isArray(round)) continue;
    const assessment = (round as { assessment?: unknown }).assessment;
    if (!assessment || typeof assessment !== 'object' || Array.isArray(assessment)) continue;
    const headSha = (assessment as { headSha?: unknown }).headSha;
    if (typeof headSha === 'string' && validSha(headSha)) return headSha;
  }
  return null;
}

export function independentReviewHeadSha(record: Pick<IndependentReviewRunRecord, 'context'> | null | undefined): string | null {
  const changeEvidence = record?.context.changeEvidence;
  const changeHead = changeEvidence && typeof changeEvidence.headSha === 'string' ? changeEvidence.headSha : null;
  if (changeHead && validSha(changeHead)) return changeHead;
  return headFromCiEvidence(record?.context.ciEvidence);
}

export function createPrApprovalEvidence(input: {
  plan: PlanEvidenceInput;
  pullRequest: VerificationTarget;
  verification: VerificationEvidenceInput;
  independentReview: IndependentReviewEvidenceInput;
  headSha: string;
}): PrApprovalEvidence {
  if (!validSha(input.headSha)) throw new Error('PR approval requires a full reviewed head SHA.');
  if (input.verification.status !== 'verified') throw new Error('PR approval requires verified CI evidence.');
  if (input.independentReview.status !== 'approved') throw new Error('PR approval requires an approved independent review.');
  const verifiedHeadSha = latestVerificationHeadSha(input.verification);
  const reviewedHeadSha = independentReviewHeadSha(input.independentReview);
  if (verifiedHeadSha !== input.headSha || reviewedHeadSha !== input.headSha) {
    throw new Error('PR approval evidence head does not match the verified and independently reviewed revision.');
  }
  return {
    plan: {
      sha256: input.plan.planSha256,
      specification: input.plan.plan.specification,
      acceptanceCriteria: [...input.plan.plan.acceptanceCriteria],
      intendedFiles: [...input.plan.plan.intendedFiles],
      subtasks: structuredClone(input.plan.plan.subtasks),
    },
    pullRequest: { ...input.pullRequest, headSha: input.headSha },
    ci: {
      status: input.verification.status,
      detail: input.verification.detail,
      currentRound: input.verification.currentRound,
      verifiedHeadSha,
      requiredChecks: structuredClone(input.verification.requiredChecks),
      rounds: structuredClone(input.verification.rounds),
    },
    independentReview: {
      status: input.independentReview.status,
      detail: input.independentReview.detail,
      currentRound: input.independentReview.currentRound,
      reviewedHeadSha,
      reviewerProvider: input.independentReview.reviewerProvider,
      reviewerTier: input.independentReview.reviewerTier,
      rounds: structuredClone(input.independentReview.rounds),
    },
  };
}

export function createPrApprovalRequest(run: RunKey, evidence: PrApprovalEvidence, evidenceBaseUrl: string, decisionRound = 1): DecisionRequest {
  const base = evidenceBaseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new Error('PR approval evidence requires a public API base URL.');
  const shortRevision = evidence.pullRequest.headSha.slice(0, 7);
  return {
    gate: prApprovalGate,
    revision: evidence.pullRequest.headSha,
    decisionRound,
    reason: `Reviewed PR #${evidence.pullRequest.number} (${evidence.pullRequest.title}) at ${shortRevision} passed CI and independent review. Approve merge readiness or reject it with a reason.`.slice(0, 500),
    evidenceUrl: `${base}/runs/${encodeURIComponent(run.jiraKey)}/${run.run}/pr-approval`,
    actions: ['approve', 'reject'],
  };
}

export function upsertPrApprovalRound(
  existing: PrApprovalLoopRecord | null,
  input: {
    target: VerificationTarget;
    evidence: PrApprovalEvidence;
    revision: string;
    now: Date;
  },
): { record: PrApprovalLoopRecord; round: PrApprovalRoundRecord; reused: boolean } {
  if (!validSha(input.revision)) throw new Error('PR approval rounds require a full head SHA revision.');
  const record: PrApprovalLoopRecord = existing
    ? structuredClone(existing)
    : {
        status: 'awaiting-decision',
        currentRound: 0,
        target: input.target,
        rounds: [],
        approvedRevision: null,
        approvedBy: null,
        detail: 'PR approval request created',
      };
  record.target = input.target;
  const pending = record.rounds.findLast((round) => round.status === 'awaiting-decision');
  if (pending?.revision === input.revision) {
    pending.evidence = structuredClone(input.evidence);
    record.currentRound = pending.round;
    record.status = 'awaiting-decision';
    record.detail = `PR approval is awaiting the supervisor for revision ${input.revision}`;
    return { record, round: pending, reused: true };
  }
  const nowIso = input.now.toISOString();
  for (const round of record.rounds) {
    if (round.status === 'awaiting-decision') {
      round.status = 'invalidated';
      round.invalidatedAt = nowIso;
      round.invalidationReason = `Superseded by reviewed revision ${input.revision} before the supervisor decided`;
    }
  }
  const round: PrApprovalRoundRecord = {
    round: record.rounds.length + 1,
    revision: input.revision,
    requestedAt: nowIso,
    status: 'awaiting-decision',
    evidence: structuredClone(input.evidence),
    decision: null,
    invalidatedAt: null,
    invalidationReason: null,
  };
  record.rounds.push(round);
  record.status = 'awaiting-decision';
  record.currentRound = round.round;
  record.detail = `PR approval is awaiting the supervisor for revision ${input.revision}`;
  return { record, round, reused: false };
}

function pendingRound(record: PrApprovalLoopRecord, revision: string, decisionRound?: number): PrApprovalRoundRecord {
  const round = record.rounds.find((candidate) => candidate.revision === revision
    && (decisionRound === undefined || candidate.round === decisionRound)
    && candidate.status === 'awaiting-decision');
  if (!round) throw new Error(`No awaiting PR approval round exists for revision ${revision}`);
  return round;
}

export function rejectedPrApprovalRound(
  record: Pick<PrApprovalLoopRecord, 'rounds'>,
  outcome: DecisionOutcome,
): PrApprovalRoundRecord | null {
  return [...record.rounds].reverse().find((round) => round.revision === outcome.revision
    && round.status === 'rejected'
    && (outcome.decisionRound === undefined || round.round === outcome.decisionRound)) ?? null;
}

export function recordPrApprovalDecision(record: PrApprovalLoopRecord, outcome: DecisionOutcome): PrApprovalLoopRecord {
  if (outcome.gate !== prApprovalGate) throw new Error(`Expected a ${prApprovalGate} decision, received ${outcome.gate}`);
  const next = structuredClone(record);
  const prior = next.rounds.find((candidate) => candidate.revision === outcome.revision
    && (outcome.decisionRound === undefined || candidate.round === outcome.decisionRound))?.decision;
  if (prior && prior.actor === outcome.actor && prior.action === outcome.action && prior.decidedAt === outcome.decidedAt) {
    return next;
  }
  const round = pendingRound(next, outcome.revision, outcome.decisionRound);
  const reason = outcome.reason?.trim();
  if (outcome.action === 'reject' && !reason) throw new Error('A PR approval rejection reason is required.');
  if (outcome.action !== 'approve' && outcome.action !== 'reject') {
    throw new Error(`PR approval does not accept ${outcome.action}`);
  }
  round.status = outcome.action === 'approve' ? 'approved' : 'rejected';
  round.decision = { ...outcome, ...(outcome.action === 'reject' ? { reason } : {}) };
  next.currentRound = round.round;
  if (outcome.action === 'approve') {
    next.status = 'approved';
    next.approvedRevision = outcome.revision;
    next.approvedBy = outcome.actor;
    next.detail = `PR revision ${outcome.revision} approved by ${outcome.actor}`;
  } else {
    next.status = 'correcting';
    next.detail = `PR revision ${outcome.revision} rejected by ${outcome.actor}: ${reason}`;
  }
  return next;
}

export function recordInvalidatedPrApprovalDecision(record: PrApprovalLoopRecord, outcome: DecisionOutcome): PrApprovalLoopRecord {
  if (outcome.gate !== prApprovalGate) throw new Error(`Expected a ${prApprovalGate} decision, received ${outcome.gate}`);
  if (outcome.action !== 'approve' && outcome.action !== 'reject') {
    throw new Error(`PR approval does not accept ${outcome.action}`);
  }
  const reason = outcome.reason?.trim();
  if (outcome.action === 'reject' && !reason) throw new Error('A PR approval rejection reason is required.');
  const next = structuredClone(record);
  const round = next.rounds.find((candidate) => candidate.revision === outcome.revision
    && (outcome.decisionRound === undefined || candidate.round === outcome.decisionRound)
    && candidate.status === 'invalidated');
  if (!round) throw new Error(`No invalidated PR approval round exists for revision ${outcome.revision}`);
  if (round.decision) return next;
  round.decision = { ...outcome, ...(outcome.action === 'reject' ? { reason } : {}) };
  next.detail = `PR approval revision ${outcome.revision} was invalidated before ${outcome.actor}'s decision was applied`;
  return next;
}

export function rejectionHandoff(input: {
  target: VerificationTarget;
  round: number;
  revision: string;
  reason: string;
}): string {
  const reason = input.reason.trim();
  if (!reason) throw new Error('A PR approval rejection reason is required.');
  return [
    `The supervisor rejected reviewed PR #${input.target.number} at ${input.revision} in approval round ${input.round}.`,
    `Rejection reason: ${reason}`,
    `Correct the same branch/PR (${input.target.branch}) in the same Run. Do not create a replacement Task or PR.`,
    'After correction, CI and a fresh independent review must approve the new head before the supervisor is asked again.',
  ].join('\n').slice(0, 4_000);
}

export type PrApprovalMergeReadiness =
  | { status: 'merge-ready'; approvedRevision: string; approvedBy: string }
  | { status: 'stale'; approvedRevision: string; approvedBy: string; currentHeadSha: string; detail: string }
  | { status: 'not-approved'; detail: string };


export function invalidatePendingPrApprovalRound(
  record: PrApprovalLoopRecord,
  revision: string,
  currentHeadSha: string,
  now: Date,
): PrApprovalLoopRecord | null {
  const round = record.rounds.find((candidate) => candidate.revision === revision && candidate.status === 'awaiting-decision');
  if (!round) return null;
  const next = structuredClone(record);
  const pending = next.rounds.find((candidate) => candidate.round === round.round)!;
  pending.status = 'invalidated';
  pending.invalidatedAt = now.toISOString();
  pending.invalidationReason = `The PR head changed to ${currentHeadSha} before the supervisor decided`;
  next.status = 'stale';
  next.detail = `PR approval revision ${revision} was invalidated because the head changed to ${currentHeadSha} before a decision`;
  return next;
}

/** Withdraws pending and approved rounds; the PR cannot merge until a new round is approved. */
export function invalidatePrApproval(record: PrApprovalLoopRecord, reason: string, now: Date): PrApprovalLoopRecord {
  const next = structuredClone(record);
  for (const round of next.rounds) {
    if (round.status !== 'awaiting-decision' && round.status !== 'approved') continue;
    round.status = 'invalidated';
    round.invalidatedAt = now.toISOString();
    round.invalidationReason = reason;
  }
  return { ...next, status: 'stale', approvedRevision: null, approvedBy: null, detail: reason };
}

export async function resolvePrApprovalMergeReadiness(input: {
  validate: () => Promise<PrApprovalMergeReadiness>;
  renewApproval: () => Promise<{ status: 'approved' | 'rejected'; detail: string }>;
}): Promise<PrApprovalMergeReadiness | { status: 'rejected'; detail: string }> {
  for (;;) {
    const readiness = await input.validate();
    if (readiness.status !== 'stale') return readiness;
    const renewed = await input.renewApproval();
    if (renewed.status === 'rejected') return { status: 'rejected', detail: renewed.detail };
  }
}

export function assessPrApprovalMergeReadiness(record: PrApprovalLoopRecord, currentHeadSha: string): PrApprovalMergeReadiness {
  if (record.status === 'stale' && record.approvedRevision && record.approvedBy) {
    return {
      status: 'stale',
      approvedRevision: record.approvedRevision,
      approvedBy: record.approvedBy,
      currentHeadSha,
      detail: record.detail || `The approval for revision ${record.approvedRevision} was invalidated before merge.`,
    };
  }
  if (record.status !== 'approved' || !record.approvedRevision || !record.approvedBy) {
    return { status: 'not-approved', detail: 'The PR does not have a recorded supervisor approval.' };
  }
  if (record.approvedRevision !== currentHeadSha) {
    return {
      status: 'stale',
      approvedRevision: record.approvedRevision,
      approvedBy: record.approvedBy,
      currentHeadSha,
      detail: `The PR head changed from approved revision ${record.approvedRevision} to ${currentHeadSha} before merge.`,
    };
  }
  return { status: 'merge-ready', approvedRevision: record.approvedRevision, approvedBy: record.approvedBy };
}

export function invalidateApprovedRevision(
  record: PrApprovalLoopRecord,
  currentHeadSha: string,
  now: Date,
): PrApprovalLoopRecord {
  const readiness = assessPrApprovalMergeReadiness(record, currentHeadSha);
  if (readiness.status !== 'stale') return structuredClone(record);
  const next = structuredClone(record);
  const approvedRound = next.rounds.find((round) => round.revision === readiness.approvedRevision && round.status === 'approved');
  if (approvedRound) {
    approvedRound.status = 'invalidated';
    approvedRound.invalidatedAt = now.toISOString();
    approvedRound.invalidationReason = 'The PR head changed before merge; fresh review and approval are required';
  }
  next.status = 'stale';
  next.detail = readiness.detail;
  return next;
}
