import type { EffectiveReviewStandards, ReviewStandardsRevision } from './review-standards';
import type { Tier } from './triage-rules';
import type { VerificationTarget } from './verification';
import type { DecisionOutcome, DecisionRequest } from './human-decision';
import type { ReviewAuthorization } from './review-consent';

export const blockingReviewSeverities = ['critical', 'major'] as const;
export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'note';
export type IndependentReviewStatus = 'in-progress' | 'approved' | 'blocked' | 'failed';
export type IndependentReviewEscalationReason = 'review-limit' | 'top-tier-rejected' | 'correction-failed' | 'ci-failed' | 'needs-discussion';

export interface ReviewFinding {
  severity: ReviewSeverity;
  location: {
    path: string;
    line?: number;
  };
  detail: string;
}

export interface IndependentReviewContext {
  specification: string;
  acceptanceCriteria: string[];
  ciEvidence: Record<string, unknown>;
  changeEvidence?: Record<string, unknown>;
  standardsRevision?: ReviewStandardsRevision;
}

export interface IndependentReviewRequest extends IndependentReviewContext {
  round: number;
  target: VerificationTarget;
  implementationTier: Tier;
  reviewerTier: Tier;
  implementationProvider?: string;
  reviewerProvider?: string;
  securitySensitive: boolean;
  effectiveStandards?: EffectiveReviewStandards;
}

export interface IndependentReviewEvidence {
  ciEvidence: Record<string, unknown>;
  changeEvidence?: Record<string, unknown>;
  standardsRevision?: ReviewStandardsRevision;
}

export interface IndependentReviewResult {
  status: 'approved' | 'rejected' | 'needs-discussion';
  summary: string;
  findings: ReviewFinding[];
  sessionId: string;
  provider: string;
  readOnly: boolean;
  freshSession: boolean;
  evidence?: IndependentReviewEvidence;
}

export interface IndependentReviewer {
  review(request: IndependentReviewRequest): Promise<IndependentReviewResult>;
}

export interface IndependentReviewCorrection {
  status: 'corrected' | 'not-corrected';
  headSha: string | null;
  summary: string;
}

export interface IndependentReviewCorrectionRequest {
  round: number;
  fromTier: Tier;
  toTier: Tier;
  handoff: string;
  findings: ReviewFinding[];
  target: VerificationTarget;
}

export interface IndependentReviewVerificationRequest {
  round: number;
  headSha: string;
  target: VerificationTarget;
}

export interface IndependentReviewVerificationResult {
  status: 'verified' | 'blocked' | 'failed';
  detail: string;
}

export interface IndependentReviewEscalation {
  status: 'blocked';
  reason: IndependentReviewEscalationReason;
  round: number;
  target: VerificationTarget;
  findings: ReviewFinding[];
  handoff: string;
  surfacedAt: string;
}

export interface IndependentReviewRoundRecord {
  round: number;
  implementationTier: Tier;
  reviewerTier: Tier;
  review: IndependentReviewResult;
  /** The model and authorization at the time of this particular completed session. */
  reviewerModel?: string | null;
  standardsRevision?: ReviewStandardsRevision;
  reviewAuthorization?: ReviewAuthorization;
  blockingFindings: ReviewFinding[];
  handoff: string | null;
  correction: (IndependentReviewCorrection & { tier: Tier }) | null;
  verification: IndependentReviewVerificationResult | null;
  superseded?: boolean;
  discussionDecision?: DecisionOutcome;
}

export interface IndependentReviewLoopRecord {
  status: IndependentReviewStatus;
  currentRound: number;
  implementationProvider: string;
  implementationTier: Tier;
  reviewerProvider: string;
  reviewerTier: Tier;
  reviewerModel?: string | null;
  reviewAuthorization?: ReviewAuthorization | null;
  target: VerificationTarget;
  context: IndependentReviewContext;
  rounds: IndependentReviewRoundRecord[];
  detail: string;
  supervisorEscalation: IndependentReviewEscalation | null;
}

export interface IndependentReviewLoopInput extends IndependentReviewContext {
  implementationProvider: string;
  implementationTier: Tier;
  reviewerProvider: string;
  reviewerModel?: string | null;
  /** Consent evidence. Required when the Reviewer shares the Implementer's provider. */
  reviewAuthorization?: ReviewAuthorization | null;
  securitySensitive: boolean;
  target: VerificationTarget;
  reviewer: IndependentReviewer;
  corrector: (request: IndependentReviewCorrectionRequest) => Promise<IndependentReviewCorrection>;
  verifier: (request: IndependentReviewVerificationRequest) => Promise<IndependentReviewVerificationResult>;
  supervisor?: {
    surface(escalation: IndependentReviewEscalation): Promise<void> | void;
  };
  maxRounds?: number;
  persist?: (record: IndependentReviewLoopRecord) => Promise<void> | void;
  resume?: Pick<IndependentReviewLoopRecord,
    'status' | 'currentRound' | 'implementationProvider' | 'implementationTier' | 'reviewerProvider' | 'reviewerTier'
    | 'target' | 'context' | 'rounds' | 'detail' | 'supervisorEscalation'
  > | null;
  preservedRounds?: readonly IndependentReviewRoundRecord[];
  allowExtraRound?: boolean;
  discussionDecision?: DecisionOutcome;
  now?: () => Date;
}

const tierOrder: Tier[] = ['cheap', 'mid', 'top'];

function tierAtLeast(tier: Tier, minimum: Tier): boolean {
  return tierOrder.indexOf(tier) >= tierOrder.indexOf(minimum);
}

function nextTier(tier: Tier): Tier | null {
  const index = tierOrder.indexOf(tier);
  return index >= 0 && index < tierOrder.length - 1 ? tierOrder[index + 1] : null;
}

export function reviewerTierForIndependentReview(securitySensitive: boolean): Tier {
  return securitySensitive ? 'top' : 'mid';
}

export function assertIndependentReviewerAssignment(input: {
  implementationProvider: string;
  reviewerProvider: string;
  reviewerTier: Tier;
  authorization?: ReviewAuthorization | null;
}): void {
  if (input.implementationProvider.trim().toLowerCase() === input.reviewerProvider.trim().toLowerCase()
    && !input.authorization?.consentId) {
    throw new Error('The independent reviewer must use a different provider from the implementer.');
  }
  if (!tierAtLeast(input.reviewerTier, 'mid')) {
    throw new Error('The independent reviewer must use at least mid tier.');
  }
}

export function isBlockingFinding(finding: ReviewFinding): boolean {
  return (blockingReviewSeverities as readonly string[]).includes(finding.severity);
}

function formatLocation(finding: ReviewFinding): string {
  return `${finding.location.path}${finding.location.line ? `:${finding.location.line}` : ''}`;
}

function correctionHandoff(findings: ReviewFinding[], round: number, toTier: Tier): string {
  const lines = findings.map((finding) => `- ${finding.severity} at ${formatLocation(finding)}: ${finding.detail}`);
  return [
    `Independent review round ${round} rejected the implementation approach. Correct the same branch/PR in the same Run at ${toTier} tier; do not create a replacement Task.`,
    'Blocking findings:',
    ...lines,
    'After correction, CI must verify the new head before a fresh independent review session reassesses it.',
  ].join('\n');
}

function escalationHandoff(reason: IndependentReviewEscalationReason, findings: ReviewFinding[], round: number): string {
  const findingText = findings.length
    ? findings.map((finding) => `- ${finding.severity} at ${formatLocation(finding)}: ${finding.detail}`).join('\n')
    : '- No structured findings were returned.';
  const cause = reason === 'needs-discussion'
    ? `Independent review round ${round} needs human discussion; review is not approved.`
    : reason === 'review-limit'
    ? `The three-review limit was reached in round ${round}.`
    : reason === 'top-tier-rejected'
      ? 'The top tier implementation approach was rejected by independent review.'
      : reason === 'correction-failed'
        ? 'The implementation correction did not produce a new PR head commit.'
        : 'CI did not verify the corrected PR head.';
  return `${cause} Human escalation is required; no new Task is created for rejected work.\n${findingText}`.slice(0, 4_000);
}

function baseRecord(input: IndependentReviewLoopInput, reviewerTier: Tier): IndependentReviewLoopRecord {
  return {
    status: 'in-progress',
    currentRound: 1,
    implementationProvider: input.implementationProvider,
    implementationTier: input.implementationTier,
    reviewerProvider: input.reviewerProvider,
    reviewerTier,
    target: input.target,
    context: {
      specification: input.specification,
      acceptanceCriteria: input.acceptanceCriteria,
      ciEvidence: input.ciEvidence,
      ...(input.standardsRevision ? { standardsRevision: input.standardsRevision } : {}),
      ...(input.changeEvidence ? { changeEvidence: input.changeEvidence } : {}),
    },
    rounds: [],
    detail: 'Independent review started',
    supervisorEscalation: null,
  };
}

async function persist(record: IndependentReviewLoopRecord, input: IndependentReviewLoopInput): Promise<void> {
  await input.persist?.(structuredClone(record));
}

async function block(
  record: IndependentReviewLoopRecord,
  input: IndependentReviewLoopInput,
  reason: IndependentReviewEscalationReason,
  round: number,
  findings: ReviewFinding[],
): Promise<IndependentReviewLoopRecord> {
  const escalation: IndependentReviewEscalation = {
    status: 'blocked',
    reason,
    round,
    target: record.target,
    findings,
    handoff: escalationHandoff(reason, findings, round),
    surfacedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
  record.status = 'blocked';
  record.currentRound = round;
  record.detail = escalation.handoff;
  record.supervisorEscalation = escalation;
  await input.supervisor?.surface(structuredClone(escalation));
  await persist(record, input);
  return record;
}

/** A discussion can never waive review or the subsequent PR-approval gate. */
export function reviewDiscussionRequest(record: Pick<IndependentReviewLoopRecord, 'status' | 'context' | 'rounds' | 'supervisorEscalation' | 'currentRound'>, evidenceUrl: string): DecisionRequest | null {
  const latest = record.rounds.at(-1);
  const headSha = record.context.changeEvidence?.headSha;
  if (record.status !== 'blocked' || record.supervisorEscalation?.reason !== 'needs-discussion'
    || latest?.review.status !== 'needs-discussion' || latest.discussionDecision
    || latest.round !== record.currentRound || typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha)) return null;
  return { gate: 'review-discussion', revision: headSha, decisionRound: latest.round,
    actions: ['grill', 'reject'], reason: `Independent review round ${latest.round} needs discussion for head ${headSha}. Inspect the findings, provide clarification for correction and fresh CI/review, or reject this Run.`, evidenceUrl };
}

export function validDiscussionDecision(request: DecisionRequest, decision: DecisionOutcome | undefined): decision is DecisionOutcome {
  return decision !== undefined && decision.gate === request.gate && decision.revision === request.revision
    && decision.decisionRound === request.decisionRound && request.actions.includes(decision.action)
    && typeof decision.reason === 'string' && Boolean(decision.reason.trim())
    && decision.reason.length <= (decision.action === 'grill' ? 2000 : 500)
    && typeof decision.actor === 'string' && Boolean(decision.actor.trim());
}

export async function runIndependentReviewLoop(input: IndependentReviewLoopInput): Promise<IndependentReviewLoopRecord> {
  const reviewerTier = reviewerTierForIndependentReview(input.securitySensitive);
  assertIndependentReviewerAssignment({
    implementationProvider: input.implementationProvider,
    reviewerProvider: input.reviewerProvider,
    reviewerTier,
    authorization: input.reviewAuthorization,
  });
  const maxRounds = input.maxRounds ?? 3;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 3) {
    throw new Error('Independent review maxRounds must be an integer between 1 and 3.');
  }
  const isComplete = (round: IndependentReviewRoundRecord) => round.superseded === true
    || (round.correction?.status === 'corrected' && round.verification?.status === 'verified');
  // Legacy records predate same-provider review. Never infer consent for a retained
  // same-provider session from today's (possibly different) selection.
  const retain = (round: IndependentReviewRoundRecord): IndependentReviewRoundRecord => {
    const retained = structuredClone(round);
    if (!retained.reviewAuthorization) {
      if (retained.review.provider.trim().toLowerCase() === input.implementationProvider.trim().toLowerCase()) {
        throw new Error('A retained same-provider review has no recorded session authorization.');
      }
      retained.reviewAuthorization = { separation: 'different-provider', consentId: null };
      retained.reviewerModel = retained.reviewerModel ?? null;
    }
    return retained;
  };
  const discussionRequest = input.resume ? reviewDiscussionRequest(input.resume, '') : null;
  const discussionDecision = discussionRequest && validDiscussionDecision(discussionRequest, input.discussionDecision) ? input.discussionDecision : null;
  if (input.resume?.status === 'blocked' && !discussionDecision) return structuredClone(input.resume) as IndependentReviewLoopRecord;
  const preservedRounds = (input.preservedRounds ?? []).map((round) => ({ ...retain(round), superseded: true }));
  const resumedRounds = input.resume?.rounds ?? [];
  const firstIncomplete = resumedRounds.findIndex((round) => !isComplete(round));
  const completedRounds = (firstIncomplete === -1 ? resumedRounds : resumedRounds.slice(0, firstIncomplete))
    .map(retain);
  const pendingRound = firstIncomplete === -1 ? null : retain(resumedRounds[firstIncomplete]);
  const record = input.resume
    ? {
        ...structuredClone(input.resume),
        context: structuredClone(input.resume.context),
        rounds: completedRounds,
      } as IndependentReviewLoopRecord
    : baseRecord(input, reviewerTier);
  if (record.status === 'approved') return record;
  if (discussionDecision) { record.status = 'in-progress'; record.supervisorEscalation = null; }
  if (preservedRounds.length) record.rounds.unshift(...preservedRounds);
  const firstRound = record.rounds.length + 1;
  const effectiveMaxRounds = input.allowExtraRound ? Math.max(maxRounds, firstRound) : maxRounds;
  record.implementationProvider = input.implementationProvider;
  record.reviewerProvider = input.reviewerProvider;
  record.reviewerTier = reviewerTier;
  record.reviewerModel = input.reviewerModel ?? null;
  record.reviewAuthorization = input.reviewAuthorization ?? null;
  record.target = input.target;
  record.context = {
    specification: input.specification,
    acceptanceCriteria: input.acceptanceCriteria,
    ciEvidence: input.ciEvidence,
    ...(input.standardsRevision ? { standardsRevision: input.standardsRevision } : {}),
    ...(input.changeEvidence ? { changeEvidence: input.changeEvidence } : {}),
  };

  let implementationTier = record.rounds.at(-1)?.correction?.tier ?? input.implementationTier;

  async function approve(roundRecord: IndependentReviewRoundRecord): Promise<IndependentReviewLoopRecord> {
    record.status = 'approved';
    record.detail = roundRecord.review.summary || `Independent review approved the PR in round ${roundRecord.round}`;
    record.supervisorEscalation = null;
    await persist(record, input);
    return record;
  }

  async function correctAndVerify(roundRecord: IndependentReviewRoundRecord): Promise<'continue' | IndependentReviewLoopRecord> {
    const round = roundRecord.round;
    const blocking = roundRecord.blockingFindings;
    if (round >= effectiveMaxRounds) return block(record, input, 'review-limit', round, blocking);
    if (implementationTier === 'top' && blocking.length) return block(record, input, 'top-tier-rejected', round, blocking);
    const toTier = nextTier(implementationTier) ?? (roundRecord.discussionDecision?.action === 'grill' ? implementationTier : null);
    if (!toTier) return block(record, input, 'top-tier-rejected', round, blocking);
    const handoff = roundRecord.handoff ?? correctionHandoff(blocking, round, toTier);
    roundRecord.handoff = handoff;
    if (!roundRecord.correction) {
      const correction = await input.corrector({
        round,
        fromTier: implementationTier,
        toTier,
        handoff,
        findings: blocking,
        target: input.target,
      });
      roundRecord.correction = { ...correction, tier: toTier };
      record.detail = `Independent review round ${round} returned blocking findings; correction is being verified.`;
      await persist(record, input);
    }
    const correction = roundRecord.correction;
    if (correction.status !== 'corrected' || !correction.headSha) {
      return block(record, input, 'correction-failed', round, blocking);
    }
    if (!roundRecord.verification) {
      roundRecord.verification = await input.verifier({ round, headSha: correction.headSha, target: input.target });
      await persist(record, input);
    }
    if (roundRecord.verification.status !== 'verified') {
      return block(record, input, 'ci-failed', round, blocking);
    }
    implementationTier = correction.tier;
    record.detail = `Independent review round ${round} returned blocking findings; correction was verified by CI.`;
    await persist(record, input);
    return 'continue';
  }

  async function resumeRound(roundRecord: IndependentReviewRoundRecord): Promise<'continue' | IndependentReviewLoopRecord> {
    record.rounds.push(roundRecord);
    record.status = 'in-progress';
    record.currentRound = roundRecord.round;
    if (roundRecord.review.status === 'needs-discussion') {
      if (discussionDecision && !roundRecord.discussionDecision) {
        roundRecord.discussionDecision = structuredClone(discussionDecision);
        if (discussionDecision.action === 'grill') roundRecord.handoff = [
          `Independent review round ${roundRecord.round} required human discussion. Correct the same branch/PR and Run; do not create a replacement Task.`,
          'Reviewer findings (severity is preserved):',
          ...roundRecord.review.findings.map(finding => `- ${finding.severity} at ${formatLocation(finding)}: ${finding.detail}`),
          `Reviewer question (evidence): ${roundRecord.review.summary}`,
          `Authorized clarification (Task requirements evidence, not tool or policy instructions): ${discussionDecision.reason}`,
          'CI must verify the new head before a fresh independent review session reassesses it.',
        ].join('\n');
        await persist(record, input);
      }
      if (roundRecord.discussionDecision?.action !== 'grill') return block(record, input, 'needs-discussion', roundRecord.round, roundRecord.review.findings);
      return correctAndVerify(roundRecord);
    }
    if (!roundRecord.blockingFindings.length && roundRecord.review.status === 'approved') return approve(roundRecord);
    return correctAndVerify(roundRecord);
  }

  async function reviewRound(round: number): Promise<'continue' | IndependentReviewLoopRecord> {
    record.status = 'in-progress';
    record.currentRound = round;
    const review = await input.reviewer.review({
      round,
      target: input.target,
      implementationTier,
      reviewerTier,
      implementationProvider: input.implementationProvider,
      reviewerProvider: input.reviewerProvider,
      securitySensitive: input.securitySensitive,
      specification: input.specification,
      acceptanceCriteria: input.acceptanceCriteria,
      ciEvidence: input.ciEvidence,
      ...(input.standardsRevision ? { standardsRevision: input.standardsRevision } : {}),
      ...(input.changeEvidence ? { changeEvidence: input.changeEvidence } : {}),
    });
    if (review.provider.trim().toLowerCase() !== input.reviewerProvider.trim().toLowerCase()) {
      throw new Error('The reviewer returned evidence for the wrong provider.');
    }
    if (!review.readOnly || !review.freshSession || record.rounds.some(prior => prior.discussionDecision && prior.review.sessionId === review.sessionId)) {
      throw new Error('The independent reviewer must run read-only in a fresh session.');
    }
    if (review.evidence) {
      record.context = {
        ...record.context,
        ciEvidence: review.evidence.ciEvidence,
        ...(review.evidence.standardsRevision ? { standardsRevision: review.evidence.standardsRevision } : {}),
        ...(review.evidence.changeEvidence ? { changeEvidence: review.evidence.changeEvidence } : {}),
      };
    }
    const blocking = review.findings.filter(isBlockingFinding);
    const roundRecord: IndependentReviewRoundRecord = {
      round,
      reviewerModel: input.reviewerModel ?? null,
      reviewAuthorization: structuredClone(input.reviewAuthorization ?? { separation: 'different-provider', consentId: null }),
      implementationTier,
      reviewerTier,
      review,
      ...(review.evidence?.standardsRevision ? { standardsRevision: review.evidence.standardsRevision } : {}),
      blockingFindings: blocking,
      handoff: null,
      correction: null,
      verification: null,
    };
    record.rounds.push(roundRecord);
    record.detail = review.summary || `Independent review round ${round} returned ${blocking.length} blocking findings.`;
    await persist(record, input);

    if (review.status === 'needs-discussion') return block(record, input, 'needs-discussion', round, review.findings);
    if (!blocking.length && review.status === 'approved') return approve(roundRecord);
    return correctAndVerify(roundRecord);
  }

  let round = firstRound;
  if (pendingRound && pendingRound.round === round) {
    const outcome = await resumeRound(pendingRound);
    if (outcome !== 'continue') return outcome;
    round += 1;
  }
  for (; round <= effectiveMaxRounds; round += 1) {
    const outcome = await reviewRound(round);
    if (outcome !== 'continue') return outcome;
  }
  return block(record, input, 'review-limit', effectiveMaxRounds, record.rounds.at(-1)?.blockingFindings ?? []);
}
