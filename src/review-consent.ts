import type { AgentProvider } from './acp-validation.js';
import type { ModelTier } from './agent-assignments.js';
import { modelPolicyViolation, type ModelPolicy } from './provider-policy.js';

export const reviewPolicyChangedSignalName = 'reviewPolicyChanged';

export type ReviewSeparation = 'different-provider' | 'different-model' | 'isolated-session';
export type ReviewHoldReason = 'no-second-provider' | 'provider-outage';
export type ReviewConsentKind = 'standing' | 'outage';

export interface ReviewConsentGrant {
  consentId: string;
  kind: ReviewConsentKind;
}

/** Evidence that lets a review run on the Implementer's own provider. */
export interface ReviewAuthorization {
  separation: ReviewSeparation;
  consentId: string | null;
}

export interface ReviewerCandidate {
  agent: AgentProvider;
  model: string;
  modelProvider: string;
  tier: ModelTier;
  rank: number;
  free: boolean;
  accountAlias: string;
  billingPermitted: boolean;
  paidApi: boolean;
  /** Connected, validated and able to select the model. */
  executable: boolean;
  /** Connected, but its account or provider is currently unavailable. */
  interrupted: boolean;
}

export interface ReviewerSelectionInput {
  implementer: { modelProvider: string; model: string; agent: AgentProvider; accountAlias: string | null };
  preferred: { agent: AgentProvider; model: string; accountAlias: string | null } | null;
  candidates: readonly ReviewerCandidate[];
  /** Null only for simulated Runs that make no model calls. */
  policy: ModelPolicy | null;
  minimumTier: 'mid' | 'top';
  consent: ReviewConsentGrant | null;
}

export type ReviewerSelection =
  | { status: 'selected'; candidate: ReviewerCandidate; authorization: ReviewAuthorization }
  | { status: 'held'; reason: ReviewHoldReason; continueAvailable: boolean };

const tierRank: Record<ModelTier, number> = { cheap: 0, mid: 1, top: 2 };

function same(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function consentApplies(consent: ReviewConsentGrant | null, reason: ReviewHoldReason): boolean {
  return consent !== null && (consent.kind === 'standing' || reason === 'provider-outage');
}

export function selectReviewer(input: ReviewerSelectionInput): ReviewerSelection {
  const { implementer, preferred, policy } = input;
  const isPreferred = (candidate: ReviewerCandidate) => preferred !== null
    && candidate.agent === preferred.agent
    && candidate.model === preferred.model
    && candidate.accountAlias === preferred.accountAlias;
  const usesRunAccount = (candidate: ReviewerCandidate) =>
    (candidate.agent === implementer.agent && candidate.accountAlias === implementer.accountAlias)
    || (preferred !== null && candidate.agent === preferred.agent && candidate.accountAlias === preferred.accountAlias);

  const permitted = input.candidates
    .filter((candidate) => tierRank[candidate.tier] >= tierRank[input.minimumTier]
      && candidate.billingPermitted
      // A substitute must not move the Run onto a paid API account it was not already using.
      && (!candidate.paidApi || usesRunAccount(candidate))
      && (policy === null || modelPolicyViolation(policy, {
        provider: candidate.modelProvider, model: candidate.model, free: candidate.free,
      }) === null))
    .sort((left, right) => Number(isPreferred(right)) - Number(isPreferred(left))
      || left.rank - right.rank
      || left.model.localeCompare(right.model)
      || left.accountAlias.localeCompare(right.accountAlias));

  const separate = permitted.filter((candidate) => !same(candidate.modelProvider, implementer.modelProvider));
  const usable = separate.find((candidate) => candidate.executable);
  if (usable) {
    return {
      status: 'selected',
      candidate: usable,
      authorization: { separation: 'different-provider', consentId: null },
    };
  }

  const reason: ReviewHoldReason = separate.some((candidate) => candidate.interrupted)
    ? 'provider-outage'
    : 'no-second-provider';
  const sameProvider = permitted.filter((candidate) => candidate.executable
    && same(candidate.modelProvider, implementer.modelProvider));
  const substitute = sameProvider.find((candidate) => !same(candidate.model, implementer.model)) ?? sameProvider[0];
  if (substitute && input.consent && consentApplies(input.consent, reason)) {
    return {
      status: 'selected',
      candidate: substitute,
      authorization: {
        separation: same(substitute.model, implementer.model) ? 'isolated-session' : 'different-model',
        consentId: input.consent.consentId,
      },
    };
  }
  return {
    status: 'held',
    reason,
    continueAvailable: substitute !== undefined,
  };
}
/** An operator restart must leave the current budgeted review step before consuming its directive. */
export class ReviewHoldRestart extends Error {
  constructor() {
    super('Operator requested restart while review was held');
  }
}

export async function waitForReviewHoldResume(
  pause: { waitWithinStep(): Promise<void>; isRestartRequested(): boolean } | undefined,
  interruptOnRestart: boolean,
): Promise<void> {
  await pause?.waitWithinStep();
  if (interruptOnRestart && pause?.isRestartRequested()) throw new ReviewHoldRestart();
}
