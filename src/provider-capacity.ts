import { readingFreshness, type ReadingFreshness } from './provider-capacity-runtime.js';
import { combineModelPolicies, modelPolicyViolation } from './provider-policy.js';

export const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60 * 1000;
export const WEEK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const INTERACTIVE_RESERVE_PERCENT = 20;
export const DEFAULT_PACE_BUFFER_PERCENT = 5;
export const MAX_PACE_BUFFER_PERCENT = 25;

export const capacitySources = ['provider-reading', 'token-estimate'] as const;
export type CapacitySource = (typeof capacitySources)[number];

export const capacityBillingChoices = ['subscription', 'paid-api'] as const;
export type CapacityBillingChoice = (typeof capacityBillingChoices)[number];

export const workPriorities = ['low', 'normal', 'high', 'critical'] as const;
export type WorkPriority = (typeof workPriorities)[number];

export const weeklyPaceDecisions = [
  'move-to-fallback',
  'postpone-low-priority',
  'continue-past-pace',
  'stop-all-new-work',
] as const;
export type WeeklyPaceDecision = (typeof weeklyPaceDecisions)[number];

export const paceStatuses = ['within-pace', 'awaiting-decision', 'decided'] as const;
export type PaceStatus = (typeof paceStatuses)[number];

export class ProviderCapacityInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderCapacityInputError';
  }
}

export interface ProviderCapacityPolicy {
  provider: string;
  billingChoice: CapacityBillingChoice;
  quotaSource: CapacitySource;
  lastReadingAt?: Date | null;
  reliableLocalUsage?: boolean;
  fiveHourLimitTokens: number;
  fiveHourUsedTokens: number;
  fiveHourWindowStartedAt: Date;
  fiveHourResetAt: Date;
  fiveHourFullUntil: Date | null;
  weeklyLimitTokens: number;
  weeklyUsedTokens: number;
  weekStartedAt: Date;
  weeklyResetAt: Date;
  weeklyFullUntil: Date | null;
  paceBufferPercent: number;
  paceStatus: PaceStatus;
  activePaceDecision: WeeklyPaceDecision | null;
}

export interface FallbackCandidate {
  provider: string;
  model: string;
  billingChoice: CapacityBillingChoice;
  free?: boolean;
  accountAlias?: string;
}

export type CapacityEvaluationStatus =
  | 'allowed'
  | 'limit-blocked'
  | 'paused-for-pace-decision'
  | 'fallback-required'
  | 'postponed-low-priority'
  | 'stopped-by-pace-decision';

export type CapacityLimitReason =
  | 'five-hour-window-full'
  | 'provider-limit-error'
  | 'interactive-reserve-reached'
  | 'weekly-pace-exceeded'
  | 'quota-reading-unavailable'
  | 'pace-decision-move-to-fallback'
  | 'pace-decision-postpone-low-priority'
  | 'pace-decision-stop-all-new-work';

export interface ProviderCapacityEvaluation {
  status: CapacityEvaluationStatus;
  reason?: CapacityLimitReason;
  resetAt?: Date;
  effectiveFiveHourUsedTokens: number;
  effectiveWeeklyUsedTokens: number;
  interactiveReserveTokens: number;
  agentWeeklyLimitTokens: number;
  allowedPaceTokens: number;
  fiveHourResetElapsed: boolean;
  weeklyResetElapsed: boolean;
  paceExceeded: boolean;
  reading: ReadingFreshness;
}

export interface FallbackRejection {
  provider: string;
  model: string;
  billingChoice: CapacityBillingChoice;
  reason:
    | 'same-as-primary'
    | 'billing-choice-mismatch'
    | 'project-policy-missing'
    | 'provider-not-permitted'
    | 'confidential-free-model-disallowed'
    | 'reviewer-independence-violated'
    | 'fallback-capacity-unavailable';
}

export interface FallbackSelectionResult {
  selected: FallbackCandidate | null;
  rejected: FallbackRejection[];
}

export function validateNonNegativeTokens(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProviderCapacityInputError(`${field} must be a non-negative integer`);
  }
  return value;
}

export function validatePaceBufferPercent(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_PACE_BUFFER_PERCENT) {
    throw new ProviderCapacityInputError(
      `paceBufferPercent must be an integer between 0 and ${MAX_PACE_BUFFER_PERCENT}`,
    );
  }
  return value;
}

export function validateCapacityBillingChoice(value: string): CapacityBillingChoice {
  if (value === 'subscription' || value === 'paid-api') return value;
  throw new ProviderCapacityInputError(
    `billingChoice must be one of: ${capacityBillingChoices.join(', ')}`,
  );
}

export function validateCapacitySource(value: string | undefined): CapacitySource {
  if (value === undefined) return 'token-estimate';
  if (value === 'provider-reading' || value === 'token-estimate') return value;
  throw new ProviderCapacityInputError(
    `quotaSource must be one of: ${capacitySources.join(', ')}`,
  );
}

export function validateWorkPriority(value: string | undefined): WorkPriority {
  if (value === undefined) return 'normal';
  if (value === 'low' || value === 'normal' || value === 'high' || value === 'critical') return value;
  throw new ProviderCapacityInputError(
    `priority must be one of: ${workPriorities.join(', ')}`,
  );
}

export function validateWeeklyPaceDecision(value: string): WeeklyPaceDecision {
  if (
    value === 'move-to-fallback'
    || value === 'postpone-low-priority'
    || value === 'continue-past-pace'
    || value === 'stop-all-new-work'
  ) {
    return value;
  }
  throw new ProviderCapacityInputError(
    `decision must be one of: ${weeklyPaceDecisions.join(', ')}`,
  );
}

export function normalizeProviderName(provider: string): string {
  const trimmed = provider.trim().toLowerCase();
  if (!trimmed || trimmed.length > 100 || !/^[a-z0-9][a-z0-9:_-]*$/.test(trimmed)) {
    throw new ProviderCapacityInputError('provider must be a valid non-empty identifier');
  }
  return trimmed;
}

export function interactiveReserveTokens(weeklyLimitTokens: number): number {
  const validLimit = validateNonNegativeTokens(weeklyLimitTokens, 'weeklyLimitTokens');
  if (validLimit === 0) return 0;
  return Number((BigInt(validLimit) * BigInt(INTERACTIVE_RESERVE_PERCENT) + 99n) / 100n);
}

export function agentWeeklyLimitTokens(weeklyLimitTokens: number): number {
  const validLimit = validateNonNegativeTokens(weeklyLimitTokens, 'weeklyLimitTokens');
  return Math.max(0, validLimit - interactiveReserveTokens(validLimit));
}

export function elapsedWeekShare(weekStartedAt: Date, now: Date, weeklyResetAt?: Date): number {
  const durationMs = weeklyResetAt && weeklyResetAt.getTime() > weekStartedAt.getTime()
    ? weeklyResetAt.getTime() - weekStartedAt.getTime()
    : WEEK_WINDOW_MS;
  const elapsedMs = now.getTime() - weekStartedAt.getTime();
  return Math.max(0, Math.min(1, elapsedMs / durationMs));
}

export function allowedPaceTokens(
  weeklyLimitTokens: number,
  weekStartedAt: Date,
  now: Date,
  paceBufferPercent: number,
  weeklyResetAt?: Date,
): number {
  const validBuffer = validatePaceBufferPercent(paceBufferPercent);
  const agentLimit = agentWeeklyLimitTokens(weeklyLimitTokens);
  const share = Math.min(1, elapsedWeekShare(weekStartedAt, now, weeklyResetAt) + validBuffer / 100);
  return Math.floor(agentLimit * share);
}

export function evaluateProviderCapacity(input: {
  policy: ProviderCapacityPolicy;
  estimatedTokens: number;
  priority?: WorkPriority;
  now?: Date;
}): ProviderCapacityEvaluation {
  const now = input.now ?? new Date();
  const estimatedTokens = validateNonNegativeTokens(input.estimatedTokens, 'estimatedTokens');
  const priority = validateWorkPriority(input.priority);
  const { policy } = input;

  const fiveHourResetElapsed = now.getTime() >= policy.fiveHourResetAt.getTime();
  const weeklyResetElapsed = now.getTime() >= policy.weeklyResetAt.getTime();

  const effectiveFiveHourUsedTokens = fiveHourResetElapsed ? 0 : policy.fiveHourUsedTokens;
  const effectiveWeeklyUsedTokens = weeklyResetElapsed ? 0 : policy.weeklyUsedTokens;

  const activeFiveHourFullUntil = policy.fiveHourFullUntil && now.getTime() < policy.fiveHourFullUntil.getTime()
    ? policy.fiveHourFullUntil
    : null;
  const activeWeeklyFullUntil = policy.weeklyFullUntil && now.getTime() < policy.weeklyFullUntil.getTime()
    ? policy.weeklyFullUntil
    : null;

  const reserve = interactiveReserveTokens(policy.weeklyLimitTokens);
  const agentLimit = agentWeeklyLimitTokens(policy.weeklyLimitTokens);
  const paceAllowed = allowedPaceTokens(
    policy.weeklyLimitTokens,
    weeklyResetElapsed ? policy.weeklyResetAt : policy.weekStartedAt,
    now,
    policy.paceBufferPercent,
    weeklyResetElapsed ? new Date(policy.weeklyResetAt.getTime() + WEEK_WINDOW_MS) : policy.weeklyResetAt,
  );
  const paceExceeded = effectiveWeeklyUsedTokens + estimatedTokens > paceAllowed;

  const reading = readingFreshness(policy.lastReadingAt ?? null, now, policy.reliableLocalUsage ?? policy.quotaSource === 'token-estimate');
  const base = {
    reading,
    effectiveFiveHourUsedTokens,
    effectiveWeeklyUsedTokens,
    interactiveReserveTokens: reserve,
    agentWeeklyLimitTokens: agentLimit,
    allowedPaceTokens: paceAllowed,
    fiveHourResetElapsed,
    weeklyResetElapsed,
    paceExceeded,
  };

  // 0. Operator pace blocks/pauses take precedence so quota exhaustion cannot bypass them via fallback
  if (!weeklyResetElapsed && policy.paceStatus === 'awaiting-decision') {
    return {
      ...base,
      status: 'paused-for-pace-decision',
      reason: 'weekly-pace-exceeded',
      resetAt: policy.weeklyResetAt,
    };
  }
  if (!weeklyResetElapsed && policy.paceStatus === 'decided' && policy.activePaceDecision) {
    if (policy.activePaceDecision === 'stop-all-new-work') {
      return {
        ...base,
        status: 'stopped-by-pace-decision',
        reason: 'pace-decision-stop-all-new-work',
        resetAt: policy.weeklyResetAt,
      };
    }
    if (policy.activePaceDecision === 'postpone-low-priority' && priority === 'low') {
      return {
        ...base,
        status: 'postponed-low-priority',
        reason: 'pace-decision-postpone-low-priority',
        resetAt: policy.weeklyResetAt,
      };
    }
  }

  // 1. Five-hour window limit error or capacity exhaustion
  if (activeFiveHourFullUntil) {
    return {
      ...base,
      status: 'limit-blocked',
      reason: 'provider-limit-error',
      resetAt: activeFiveHourFullUntil,
    };
  }
  if (effectiveFiveHourUsedTokens + estimatedTokens > policy.fiveHourLimitTokens) {
    return {
      ...base,
      status: 'limit-blocked',
      reason: 'five-hour-window-full',
      resetAt: policy.fiveHourResetAt,
    };
  }

  // 2. Weekly provider limit error or 20% interactive reserve (never bypassed by pace decisions)
  if (activeWeeklyFullUntil) {
    return {
      ...base,
      status: 'limit-blocked',
      reason: 'provider-limit-error',
      resetAt: activeWeeklyFullUntil,
    };
  }
  if (effectiveWeeklyUsedTokens + estimatedTokens > agentLimit) {
    return {
      ...base,
      status: 'limit-blocked',
      reason: 'interactive-reserve-reached',
      resetAt: policy.weeklyResetAt,
    };
  }

  // A reset is not a provider reading. If local usage is not reliable, an old reading
  // cannot release the provider even when the counter rolled over.
  if (reading.state === 'unavailable') {
    return { ...base, status: 'limit-blocked', reason: 'quota-reading-unavailable' };
  }

  // 3. Remaining active pace decisions (move-to-fallback, postpone-low-priority for higher priorities, continue-past-pace)
  if (!weeklyResetElapsed && policy.paceStatus === 'decided' && policy.activePaceDecision) {
    switch (policy.activePaceDecision) {
      case 'move-to-fallback':
        return {
          ...base,
          status: 'fallback-required',
          reason: 'pace-decision-move-to-fallback',
          resetAt: policy.weeklyResetAt,
        };
      case 'postpone-low-priority':
      case 'continue-past-pace':
        return { ...base, status: 'allowed' };
    }
  }

  if (paceExceeded) {
    return {
      ...base,
      status: 'paused-for-pace-decision',
      reason: 'weekly-pace-exceeded',
      resetAt: policy.weeklyResetAt,
    };
  }

  return { ...base, status: 'allowed' };
}

export function selectPermittedFallback(input: {
  primaryProvider: string;
  requestedBillingChoice: CapacityBillingChoice;
  candidates: readonly FallbackCandidate[];
  permittedProviders?: readonly string[];
  confidential?: boolean;
  role?: 'planner' | 'implementer' | 'reviewer';
  implementerProvider?: string;
  isCandidateAvailable?: (candidate: FallbackCandidate) => boolean;
}): FallbackSelectionResult {
  const primary = normalizeProviderName(input.primaryProvider);
  const requestedBilling = validateCapacityBillingChoice(input.requestedBillingChoice);
  const policy = combineModelPolicies([{ confidential: input.confidential, permittedProviders: input.permittedProviders }]);
  const implementer = input.implementerProvider?.trim().toLowerCase();
  const rejected: FallbackRejection[] = [];

  for (const candidate of input.candidates) {
    const provider = normalizeProviderName(candidate.provider);
    if (provider === primary) {
      rejected.push({
        provider,
        model: candidate.model,
        billingChoice: candidate.billingChoice,
        reason: 'same-as-primary',
      });
      continue;
    }
    if (candidate.billingChoice !== requestedBilling) {
      rejected.push({
        provider,
        model: candidate.model,
        billingChoice: candidate.billingChoice,
        reason: 'billing-choice-mismatch',
      });
      continue;
    }
    const violation = modelPolicyViolation(policy, { provider, model: candidate.model, free: candidate.free === true });
    if (violation) {
      rejected.push({
        provider,
        model: candidate.model,
        billingChoice: candidate.billingChoice,
        reason: violation.code === 'confidential-free-model' ? 'confidential-free-model-disallowed' : violation.code,
      });
      continue;
    }
    if (input.role === 'reviewer' && implementer && provider === implementer) {
      rejected.push({
        provider,
        model: candidate.model,
        billingChoice: candidate.billingChoice,
        reason: 'reviewer-independence-violated',
      });
      continue;
    }
    if (input.isCandidateAvailable && !input.isCandidateAvailable(candidate)) {
      rejected.push({
        provider,
        model: candidate.model,
        billingChoice: candidate.billingChoice,
        reason: 'fallback-capacity-unavailable',
      });
      continue;
    }
    return {
      selected: { ...candidate, provider },
      rejected,
    };
  }

  return { selected: null, rejected };
}
