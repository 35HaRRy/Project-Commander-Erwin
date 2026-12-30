import { combineModelPolicies, modelPolicyViolation, type ModelPolicy } from './provider-policy.js';
import { consentApplies, type ReviewConsentGrant } from './review-consent.js';

export const routingTiers = ['cheap', 'mid', 'top'] as const;
export type RoutingTier = (typeof routingTiers)[number];

export const routingEfforts = ['low', 'medium', 'high'] as const;
export type RoutingEffort = (typeof routingEfforts)[number];

export const routingRoles = [
  'planner',
  'implementer',
  'test-writer',
  'reviewer',
  'ops-triage',
  'retro',
] as const;
export type RoutingRole = (typeof routingRoles)[number];

export const routingBillingChoices = ['subscription', 'paid-api'] as const;
export type RoutingBillingChoice = (typeof routingBillingChoices)[number];

export const supportedAdapters = ['claude-code', 'codex', 'opencode'] as const;
export type SupportedAdapter = (typeof supportedAdapters)[number];

export const providerHealthStates = [
  'healthy',
  'outage',
  'connection-lost',
  'rate-limited',
] as const;
export type ProviderHealthState = (typeof providerHealthStates)[number];

export const escalationTriggers = [
  'ci-failure',
  'review-rejection',
  'provider-outage',
  'connection-lost',
] as const;
export type EscalationTrigger = (typeof escalationTriggers)[number];

export const DEFAULT_MAX_ESCALATION_ROUNDS = 3;

export type ModelEnablementRequirement =
  | 'unsupported-adapter'
  | 'terms-unverified'
  | 'pricing-unverified'
  | 'data-use-policy-unverified'
  | 'evaluation-required';

export type SkipReason =
  | 'model-not-enabled'
  | 'model-unverified'
  | 'model-unevaluated'
  | 'provider-not-permitted'
  | 'confidential-free-model-disallowed'
  | 'confidential-data-use-disallowed'
  | 'billing-choice-mismatch'
  | 'reviewer-independence-violated'
  | 'provider-outage'
  | 'connection-lost'
  | 'provider-rate-limited'
  | 'project-policy-missing'
  | 'candidate-excluded';

export type RoutingSelectionKind =
  | 'primary'
  | 'fallback'
  | 'tier-promotion'
  | 'effort-escalation'
  | 'tier-escalation';

export type HumanInterventionReason =
  | 'no-eligible-provider'
  | 'top-tier-exhausted'
  | 'loop-limit-reached';

export class ProviderRoutingInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderRoutingInputError';
  }
}

export interface RoutingModelRecord {
  modelKey: string;
  provider: string;
  model: string;
  tier: RoutingTier;
  rank: number;
  adapter: string;
  free: boolean;
  billingChoices: RoutingBillingChoice[];
  enabled: boolean;
  optional: boolean;
  adapterSupported: boolean;
  adapterVerifiedAt: string | null;
  termsVerified: boolean;
  termsReference: string | null;
  termsVerifiedAt: string | null;
  pricingVerified: boolean;
  inputPriceMicroUsdPerMillion: number | null;
  outputPriceMicroUsdPerMillion: number | null;
  pricingVerifiedAt: string | null;
  dataUsePolicyVerified: boolean;
  dataRetentionPolicy: string | null;
  trainsOnCustomerData: boolean;
  dataUseVerifiedAt: string | null;
  evaluationPassed: boolean;
  evaluationReference: string | null;
  evaluationScore: number | null;
  evaluatedAt: string | null;
}

export interface ModelEnablementCheck {
  eligible: boolean;
  missingRequirements: ModelEnablementRequirement[];
}

export interface ProviderHealthSnapshot {
  state: ProviderHealthState;
  reason?: string | null;
  updatedAt?: string | null;
}

export interface RoutingProjectPolicy {
  missing?: boolean;
  confidential?: boolean;
  permittedProviders?: readonly string[] | null;
}

export interface SkippedRoutingCandidate {
  modelKey: string;
  model: string;
  provider: string;
  tier: RoutingTier;
  reason: SkipReason;
  detail: string;
}

export interface ResolveStepRouteInput {
  catalog: readonly RoutingModelRecord[];
  role: RoutingRole;
  workType?: string | null;
  requestedTier?: RoutingTier;
  requestedEffort?: RoutingEffort;
  securitySensitive?: boolean;
  billingChoice?: RoutingBillingChoice | null;
  implementerActualProvider?: string | null;
  implementerModelKey?: string | null;
  /** Active Project consent. It relaxes provider separation only. */
  reviewConsent?: ReviewConsentGrant | null;
  project?: RoutingProjectPolicy | null;
  providerHealth?: Record<string, ProviderHealthSnapshot | undefined>;
  excludeProviders?: readonly string[];
  excludeModelKeys?: readonly string[];
}

export interface RoutedStepSelection {
  status: 'routed';
  requestedTier: RoutingTier;
  effectiveStartTier: RoutingTier;
  tier: RoutingTier;
  effort: RoutingEffort;
  modelKey: string;
  model: string;
  provider: string;
  adapter: string;
  selection: RoutingSelectionKind;
  promotedFromTier: RoutingTier | null;
  reviewConsentId?: string;
  skippedCandidates: SkippedRoutingCandidate[];
  reasons: string[];
}

export interface HumanInterventionSelection {
  status: 'human-intervention-required';
  reason: HumanInterventionReason;
  requestedTier: RoutingTier;
  skippedCandidates: SkippedRoutingCandidate[];
  reasons: string[];
}

export type StepRouteResult = RoutedStepSelection | HumanInterventionSelection;

export interface ActiveRoutingSessionSnapshot {
  sessionId: string;
  role: RoutingRole;
  tier: RoutingTier;
  effort: RoutingEffort;
  modelKey: string;
  model: string;
  provider: string;
  adapter: string;
  attemptNumber: number;
  round: number;
  securitySensitive?: boolean;
  billingChoice?: RoutingBillingChoice | null;
  implementerActualProvider?: string | null;
}

export interface SessionHandoffSummary {
  fromSessionId: string;
  trigger: EscalationTrigger;
  previousTier: RoutingTier;
  previousEffort: RoutingEffort;
  previousModelKey: string;
  previousModel: string;
  previousProvider: string;
  nextTier: RoutingTier;
  nextEffort: RoutingEffort;
  nextModelKey: string;
  nextModel: string;
  nextProvider: string;
  completedWork: string;
  failureContext: string;
  nextInstructions: string;
  createdAt: string;
}

export interface EscalationInput {
  implementerModelKey?: string | null;
  reviewConsent?: ReviewConsentGrant | null;
  catalog: readonly RoutingModelRecord[];
  trigger: EscalationTrigger;
  currentSession: ActiveRoutingSessionSnapshot;
  failureContext: string;
  completedWork?: string;
  nextInstructions?: string;
  maxRounds?: number;
  project?: RoutingProjectPolicy | null;
  providerHealth?: Record<string, ProviderHealthSnapshot | undefined>;
  now?: Date;
}

export interface EscalatedPlan {
  status: 'escalated';
  action: 'effort-escalation' | 'tier-escalation' | 'fallback-switch';
  handoffRequired: true;
  route: RoutedStepSelection;
  handoffSummary: SessionHandoffSummary;
}

export interface EscalationHumanInterventionPlan {
  status: 'human-intervention-required';
  reason: HumanInterventionReason;
  trigger: EscalationTrigger;
  fromSessionId: string;
  skippedCandidates: SkippedRoutingCandidate[];
  reasons: string[];
}

export type EscalationPlanResult = EscalatedPlan | EscalationHumanInterventionPlan;

const WORK_TYPE_TIERS: Record<string, RoutingTier> = {
  'intake-classification': 'cheap',
  'log-summary': 'cheap',
  'test-scaffolding': 'cheap',
  documentation: 'cheap',
  boilerplate: 'cheap',
  'standard-feature': 'mid',
  'test-writing': 'mid',
  refactoring: 'mid',
  'planning-architecture': 'top',
  'hard-bug': 'top',
  'security-sensitive-review': 'top',
};

const TIER_RANK: Record<RoutingTier, number> = {
  cheap: 0,
  mid: 1,
  top: 2,
};

const TIER_STARTING_EFFORT: Record<RoutingTier, RoutingEffort> = {
  cheap: 'low',
  mid: 'medium',
  top: 'high',
};

const SUPPORTED_ADAPTER_SET = new Set<string>(supportedAdapters);
const STAGE1_VERIFIED_AT = '2026-12-01T00:00:00.000Z';

export function normalizeProviderId(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (!normalized || normalized.length > 100 || !/^[a-z0-9][a-z0-9:_-]*$/.test(normalized)) {
    throw new ProviderRoutingInputError('provider must be a valid non-empty identifier');
  }
  return normalized;
}

export function validateRoutingTier(value: string): RoutingTier {
  if (value === 'cheap' || value === 'mid' || value === 'top') return value;
  throw new ProviderRoutingInputError(`tier must be one of: ${routingTiers.join(', ')}`);
}

export function validateRoutingEffort(value: string): RoutingEffort {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new ProviderRoutingInputError(`effort must be one of: ${routingEfforts.join(', ')}`);
}

export function validateRoutingRole(value: string): RoutingRole {
  if (
    value === 'planner'
    || value === 'implementer'
    || value === 'test-writer'
    || value === 'reviewer'
    || value === 'ops-triage'
    || value === 'retro'
  ) {
    return value;
  }
  throw new ProviderRoutingInputError(`role must be one of: ${routingRoles.join(', ')}`);
}

export function validateRoutingBillingChoice(value: string): RoutingBillingChoice {
  if (value === 'subscription' || value === 'paid-api') return value;
  throw new ProviderRoutingInputError(
    `billingChoice must be one of: ${routingBillingChoices.join(', ')}`,
  );
}

export function validateProviderHealthState(value: string): ProviderHealthState {
  if (
    value === 'healthy'
    || value === 'outage'
    || value === 'connection-lost'
    || value === 'rate-limited'
  ) {
    return value;
  }
  throw new ProviderRoutingInputError(
    `health state must be one of: ${providerHealthStates.join(', ')}`,
  );
}

export function validateEscalationTrigger(value: string): EscalationTrigger {
  if (
    value === 'ci-failure'
    || value === 'review-rejection'
    || value === 'provider-outage'
    || value === 'connection-lost'
  ) {
    return value;
  }
  throw new ProviderRoutingInputError(
    `trigger must be one of: ${escalationTriggers.join(', ')}`,
  );
}

export function defaultRoutingModelCatalog(): RoutingModelRecord[] {
  return [
    {
      modelKey: 'anthropic:Haiku',
      provider: 'anthropic',
      model: 'Haiku',
      tier: 'cheap',
      rank: 0,
      adapter: 'claude-code',
      free: false,
      billingChoices: ['subscription', 'paid-api'],
      enabled: true,
      optional: false,
      adapterSupported: true,
      adapterVerifiedAt: STAGE1_VERIFIED_AT,
      termsVerified: true,
      termsReference: 'anthropic-stage1-terms@2026-12',
      termsVerifiedAt: STAGE1_VERIFIED_AT,
      pricingVerified: true,
      inputPriceMicroUsdPerMillion: 1_000_000,
      outputPriceMicroUsdPerMillion: 5_000_000,
      pricingVerifiedAt: STAGE1_VERIFIED_AT,
      dataUsePolicyVerified: true,
      dataRetentionPolicy: 'commercial-zero-training',
      trainsOnCustomerData: false,
      dataUseVerifiedAt: STAGE1_VERIFIED_AT,
      evaluationPassed: true,
      evaluationReference: 'stage1-routing@1.0.0',
      evaluationScore: 0.85,
      evaluatedAt: STAGE1_VERIFIED_AT,
    },
    {
      modelKey: 'opencode:DeepSeek V4.1 Flash Free',
      provider: 'opencode',
      model: 'DeepSeek V4.1 Flash Free',
      tier: 'cheap',
      rank: 1,
      adapter: 'opencode',
      free: true,
      billingChoices: ['subscription', 'paid-api'],
      enabled: false,
      optional: true,
      adapterSupported: false,
      adapterVerifiedAt: null,
      termsVerified: false,
      termsReference: null,
      termsVerifiedAt: null,
      pricingVerified: false,
      inputPriceMicroUsdPerMillion: null,
      outputPriceMicroUsdPerMillion: null,
      pricingVerifiedAt: null,
      dataUsePolicyVerified: false,
      dataRetentionPolicy: null,
      trainsOnCustomerData: true,
      dataUseVerifiedAt: null,
      evaluationPassed: false,
      evaluationReference: null,
      evaluationScore: null,
      evaluatedAt: null,
    },
    {
      modelKey: 'tera:Tera',
      provider: 'tera',
      model: 'Tera',
      tier: 'cheap',
      rank: 2,
      adapter: 'opencode',
      free: false,
      billingChoices: ['paid-api'],
      enabled: false,
      optional: true,
      adapterSupported: false,
      adapterVerifiedAt: null,
      termsVerified: false,
      termsReference: null,
      termsVerifiedAt: null,
      pricingVerified: false,
      inputPriceMicroUsdPerMillion: null,
      outputPriceMicroUsdPerMillion: null,
      pricingVerifiedAt: null,
      dataUsePolicyVerified: false,
      dataRetentionPolicy: null,
      trainsOnCustomerData: false,
      dataUseVerifiedAt: null,
      evaluationPassed: false,
      evaluationReference: null,
      evaluationScore: null,
      evaluatedAt: null,
    },
    {
      modelKey: 'anthropic:Sonnet',
      provider: 'anthropic',
      model: 'Sonnet',
      tier: 'mid',
      rank: 0,
      adapter: 'claude-code',
      free: false,
      billingChoices: ['subscription', 'paid-api'],
      enabled: true,
      optional: false,
      adapterSupported: true,
      adapterVerifiedAt: STAGE1_VERIFIED_AT,
      termsVerified: true,
      termsReference: 'anthropic-stage1-terms@2026-12',
      termsVerifiedAt: STAGE1_VERIFIED_AT,
      pricingVerified: true,
      inputPriceMicroUsdPerMillion: 3_000_000,
      outputPriceMicroUsdPerMillion: 15_000_000,
      pricingVerifiedAt: STAGE1_VERIFIED_AT,
      dataUsePolicyVerified: true,
      dataRetentionPolicy: 'commercial-zero-training',
      trainsOnCustomerData: false,
      dataUseVerifiedAt: STAGE1_VERIFIED_AT,
      evaluationPassed: true,
      evaluationReference: 'stage1-routing@1.0.0',
      evaluationScore: 0.91,
      evaluatedAt: STAGE1_VERIFIED_AT,
    },
    {
      modelKey: 'sol:Sol',
      provider: 'sol',
      model: 'Sol',
      tier: 'mid',
      rank: 1,
      adapter: 'opencode',
      free: false,
      billingChoices: ['paid-api'],
      enabled: false,
      optional: true,
      adapterSupported: false,
      adapterVerifiedAt: null,
      termsVerified: false,
      termsReference: null,
      termsVerifiedAt: null,
      pricingVerified: false,
      inputPriceMicroUsdPerMillion: null,
      outputPriceMicroUsdPerMillion: null,
      pricingVerifiedAt: null,
      dataUsePolicyVerified: false,
      dataRetentionPolicy: null,
      trainsOnCustomerData: false,
      dataUseVerifiedAt: null,
      evaluationPassed: false,
      evaluationReference: null,
      evaluationScore: null,
      evaluatedAt: null,
    },
    {
      modelKey: 'anthropic:Opus',
      provider: 'anthropic',
      model: 'Opus',
      tier: 'top',
      rank: 0,
      adapter: 'claude-code',
      free: false,
      billingChoices: ['subscription', 'paid-api'],
      enabled: true,
      optional: false,
      adapterSupported: true,
      adapterVerifiedAt: STAGE1_VERIFIED_AT,
      termsVerified: true,
      termsReference: 'anthropic-stage1-terms@2026-12',
      termsVerifiedAt: STAGE1_VERIFIED_AT,
      pricingVerified: true,
      inputPriceMicroUsdPerMillion: 15_000_000,
      outputPriceMicroUsdPerMillion: 75_000_000,
      pricingVerifiedAt: STAGE1_VERIFIED_AT,
      dataUsePolicyVerified: true,
      dataRetentionPolicy: 'commercial-zero-training',
      trainsOnCustomerData: false,
      dataUseVerifiedAt: STAGE1_VERIFIED_AT,
      evaluationPassed: true,
      evaluationReference: 'stage1-routing@1.0.0',
      evaluationScore: 0.96,
      evaluatedAt: STAGE1_VERIFIED_AT,
    },
    {
      modelKey: 'openai:gpt-5.1-codex',
      provider: 'openai',
      model: 'gpt-5.1-codex',
      tier: 'top',
      rank: 1,
      adapter: 'codex',
      free: false,
      billingChoices: ['subscription', 'paid-api'],
      enabled: true,
      optional: false,
      adapterSupported: true,
      adapterVerifiedAt: STAGE1_VERIFIED_AT,
      termsVerified: true,
      termsReference: 'openai-stage1-terms@2026-12',
      termsVerifiedAt: STAGE1_VERIFIED_AT,
      pricingVerified: true,
      inputPriceMicroUsdPerMillion: 10_000_000,
      outputPriceMicroUsdPerMillion: 40_000_000,
      pricingVerifiedAt: STAGE1_VERIFIED_AT,
      dataUsePolicyVerified: true,
      dataRetentionPolicy: 'commercial-zero-training',
      trainsOnCustomerData: false,
      dataUseVerifiedAt: STAGE1_VERIFIED_AT,
      evaluationPassed: true,
      evaluationReference: 'stage-1-development Agents and Subscriptions default',
      evaluationScore: 0.94,
      evaluatedAt: STAGE1_VERIFIED_AT,
    },
    {
      modelKey: 'astra:Astra',
      provider: 'astra',
      model: 'Astra',
      tier: 'top',
      rank: 2,
      adapter: 'opencode',
      free: false,
      billingChoices: ['paid-api'],
      enabled: false,
      optional: true,
      adapterSupported: false,
      adapterVerifiedAt: null,
      termsVerified: false,
      termsReference: null,
      termsVerifiedAt: null,
      pricingVerified: false,
      inputPriceMicroUsdPerMillion: null,
      outputPriceMicroUsdPerMillion: null,
      pricingVerifiedAt: null,
      dataUsePolicyVerified: false,
      dataRetentionPolicy: null,
      trainsOnCustomerData: false,
      dataUseVerifiedAt: null,
      evaluationPassed: false,
      evaluationReference: null,
      evaluationScore: null,
      evaluatedAt: null,
    },
  ];
}

export function validateModelEnablement(model: RoutingModelRecord): ModelEnablementCheck {
  const missing: ModelEnablementRequirement[] = [];

  if (
    !SUPPORTED_ADAPTER_SET.has(model.adapter.trim().toLowerCase())
    || !model.adapterSupported
    || !model.adapterVerifiedAt
  ) {
    missing.push('unsupported-adapter');
  }
  if (!model.termsVerified || !model.termsReference?.trim() || !model.termsVerifiedAt) {
    missing.push('terms-unverified');
  }
  if (
    !model.pricingVerified
    || model.inputPriceMicroUsdPerMillion === null
    || model.inputPriceMicroUsdPerMillion < 0
    || model.outputPriceMicroUsdPerMillion === null
    || model.outputPriceMicroUsdPerMillion < 0
    || !model.pricingVerifiedAt
  ) {
    missing.push('pricing-unverified');
  }
  if (
    !model.dataUsePolicyVerified
    || !model.dataRetentionPolicy?.trim()
    || !model.dataUseVerifiedAt
  ) {
    missing.push('data-use-policy-unverified');
  }
  if (!model.evaluationPassed || !model.evaluationReference?.trim() || !model.evaluatedAt) {
    missing.push('evaluation-required');
  }

  return {
    eligible: missing.length === 0,
    missingRequirements: missing,
  };
}

export function tierForWorkType(workType?: string | null): RoutingTier {
  if (!workType) return 'mid';
  const normalized = workType.trim().toLowerCase();
  return WORK_TYPE_TIERS[normalized] ?? 'mid';
}

export function startingEffortForTier(tier: RoutingTier): RoutingEffort {
  return TIER_STARTING_EFFORT[validateRoutingTier(tier)];
}

export function nextEffort(effort: RoutingEffort): RoutingEffort | null {
  const valid = validateRoutingEffort(effort);
  if (valid === 'low') return 'medium';
  if (valid === 'medium') return 'high';
  return null;
}

export function nextTier(tier: RoutingTier): RoutingTier | null {
  const valid = validateRoutingTier(tier);
  if (valid === 'cheap') return 'mid';
  if (valid === 'mid') return 'top';
  return null;
}

export function minimumTierForRole(role: RoutingRole, securitySensitive = false): RoutingTier {
  const validRole = validateRoutingRole(role);
  if (validRole === 'reviewer') {
    return securitySensitive ? 'top' : 'mid';
  }
  if (validRole === 'planner') {
    return 'mid';
  }
  return 'cheap';
}

function higherTier(a: RoutingTier, b: RoutingTier): RoutingTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

function evaluateCandidateEligibility(
  candidate: RoutingModelRecord,
  context: {
    role: RoutingRole;
    policy: ModelPolicy;
    billingChoice: RoutingBillingChoice | null;
    implementerActualProvider: string | null;
    sameProviderReviewPermitted?: boolean;
    providerHealth: Record<string, ProviderHealthSnapshot | undefined>;
    excludedProviders: Set<string>;
    excludedModelKeys: Set<string>;
  },
): { ok: true } | { ok: false; reason: SkipReason; detail: string } {
  if (context.excludedModelKeys.has(candidate.modelKey) || context.excludedProviders.has(candidate.provider)) {
    return {
      ok: false,
      reason: 'candidate-excluded',
      detail: `Candidate '${candidate.modelKey}' was explicitly excluded for this retry.`,
    };
  }

  if (!candidate.enabled) {
    return {
      ok: false,
      reason: 'model-not-enabled',
      detail: `Model '${candidate.model}' (${candidate.provider}) is not enabled.`,
    };
  }

  const enablement = validateModelEnablement(candidate);
  if (!enablement.eligible) {
    const onlyEval = enablement.missingRequirements.length === 1
      && enablement.missingRequirements[0] === 'evaluation-required';
    return {
      ok: false,
      reason: onlyEval ? 'model-unevaluated' : 'model-unverified',
      detail: `Model '${candidate.model}' is missing required gates: ${enablement.missingRequirements.join(', ')}.`,
    };
  }

  const violation = modelPolicyViolation(context.policy, candidate);
  if (violation) {
    return {
      ok: false,
      reason: violation.code === 'confidential-free-model' ? 'confidential-free-model-disallowed' : violation.code,
      detail: violation.detail,
    };
  }

  if (context.policy.confidential && candidate.trainsOnCustomerData) {
    return {
      ok: false,
      reason: 'confidential-data-use-disallowed',
      detail: `Model '${candidate.model}' (${candidate.provider}) trains on customer data and is disallowed for confidential projects.`,
    };
  }

  if (context.billingChoice && !candidate.billingChoices.includes(context.billingChoice)) {
    return {
      ok: false,
      reason: 'billing-choice-mismatch',
      detail: `Model '${candidate.model}' (${candidate.provider}) does not support '${context.billingChoice}' billing.`,
    };
  }

  if (
    context.role === 'reviewer'
    && context.implementerActualProvider
    && candidate.provider === context.implementerActualProvider
    && !context.sameProviderReviewPermitted
  ) {
    return {
      ok: false,
      reason: 'reviewer-independence-violated',
      detail: `Reviewer cannot use '${candidate.provider}' because the Implementer actually executed on '${context.implementerActualProvider}'.`,
    };
  }

  const health = context.providerHealth[candidate.provider];
  if (health && health.state !== 'healthy') {
    const reason: SkipReason = health.state === 'outage'
      ? 'provider-outage'
      : health.state === 'connection-lost'
        ? 'connection-lost'
        : 'provider-rate-limited';
    return {
      ok: false,
      reason,
      detail: `Provider '${candidate.provider}' is unavailable (${health.state}${health.reason ? `: ${health.reason}` : ''}).`,
    };
  }

  return { ok: true };
}

const interruptionReasons: readonly SkipReason[] = ['provider-outage', 'connection-lost', 'provider-rate-limited'];

export function resolveStepRoute(input: ResolveStepRouteInput): StepRouteResult {
  const separate = resolveCandidates(input, false);
  if (separate.status === 'routed' || !input.reviewConsent || input.role !== 'reviewer') return separate;
  const implementerProvider = input.implementerActualProvider && normalizeProviderId(input.implementerActualProvider);
  const interrupted = separate.skippedCandidates.some((skipped) =>
    interruptionReasons.includes(skipped.reason) && normalizeProviderId(skipped.provider) !== implementerProvider);
  if (!consentApplies(input.reviewConsent, interrupted ? 'provider-outage' : 'no-second-provider')) return separate;
  const otherModel = input.implementerModelKey
    ? resolveCandidates({ ...input, excludeModelKeys: [...(input.excludeModelKeys ?? []), input.implementerModelKey] }, true)
    : null;
  const consented = otherModel?.status === 'routed' ? otherModel : resolveCandidates(input, true);
  if (consented.status !== 'routed') return consented;
  return {
    ...consented,
    reviewConsentId: input.reviewConsent.consentId,
    reasons: [...consented.reasons, 'No separate provider is available. Project review consent permits a same-provider session.'],
  };
}

function resolveCandidates(input: ResolveStepRouteInput, sameProviderReviewPermitted: boolean): StepRouteResult {
  const role = validateRoutingRole(input.role);
  const requestedTier = input.requestedTier
    ? validateRoutingTier(input.requestedTier)
    : tierForWorkType(input.workType);
  const minRoleTier = minimumTierForRole(role, input.securitySensitive === true);
  const effectiveStartTier = higherTier(requestedTier, minRoleTier);
  const billingChoice = input.billingChoice
    ? validateRoutingBillingChoice(input.billingChoice)
    : null;
  const policy = combineModelPolicies([input.project]);
  const implementerActualProvider = input.implementerActualProvider
    ? normalizeProviderId(input.implementerActualProvider)
    : null;
  const excludedProviders = new Set((input.excludeProviders ?? []).map((p) => normalizeProviderId(p)));
  const excludedModelKeys = new Set(input.excludeModelKeys ?? []);
  const providerHealth: Record<string, ProviderHealthSnapshot | undefined> = {};
  for (const [provider, snapshot] of Object.entries(input.providerHealth ?? {})) {
    if (snapshot) {
      providerHealth[normalizeProviderId(provider)] = {
        ...snapshot,
        state: validateProviderHealthState(snapshot.state),
      };
    }
  }

  const skippedCandidates: SkippedRoutingCandidate[] = [];
  const reasons: string[] = [];

  if (effectiveStartTier !== requestedTier) {
    reasons.push(
      `Role '${role}'${input.securitySensitive ? ' (security-sensitive)' : ''} requires at least '${effectiveStartTier}' tier (raised from '${requestedTier}').`,
    );
  }

  const startIndex = TIER_RANK[effectiveStartTier];
  for (let tierIdx = startIndex; tierIdx < routingTiers.length; tierIdx++) {
    const currentTier = routingTiers[tierIdx];
    const candidates = [...input.catalog]
      .filter((entry) => entry.tier === currentTier)
      .sort((a, b) => a.rank - b.rank || a.modelKey.localeCompare(b.modelKey));

    for (const [candidateIdx, candidate] of candidates.entries()) {
      const check = evaluateCandidateEligibility(candidate, {
        role,
        policy,
        billingChoice,
        implementerActualProvider,
        sameProviderReviewPermitted,
        providerHealth,
        excludedProviders,
        excludedModelKeys,
      });
      if (!check.ok) {
        skippedCandidates.push({
          modelKey: candidate.modelKey,
          model: candidate.model,
          provider: candidate.provider,
          tier: candidate.tier,
          reason: check.reason,
          detail: check.detail,
        });
        continue;
      }

      const promoted = currentTier !== effectiveStartTier;
      const selection: RoutingSelectionKind = promoted
        ? 'tier-promotion'
        : candidateIdx === 0 && candidate.rank === 0
          ? 'primary'
          : 'fallback';
      const tierStartingEffort = startingEffortForTier(currentTier);
      const requestedEffort = input.requestedEffort
        ? validateRoutingEffort(input.requestedEffort)
        : null;
      const effort = requestedEffort
        ? (promoted && routingEfforts.indexOf(tierStartingEffort) > routingEfforts.indexOf(requestedEffort)
          ? tierStartingEffort
          : requestedEffort)
        : tierStartingEffort;

      if (promoted) {
        const confidentialFreeSkipped = policy.confidential
          && skippedCandidates.some((s) => s.reason === 'confidential-free-model-disallowed');
        reasons.push(
          confidentialFreeSkipped
            ? `Promoted confidential '${effectiveStartTier}'-tier work past ineligible free model(s) to '${currentTier}' tier (${candidate.model} on ${candidate.provider}).`
            : `No eligible model available in '${effectiveStartTier}' tier; promoted to '${currentTier}' tier (${candidate.model} on ${candidate.provider}).`,
        );
      } else if (selection === 'fallback') {
        reasons.push(
          `Selected permitted fallback '${candidate.model}' (${candidate.provider}) in '${currentTier}' tier with '${effort}' effort.`,
        );
      } else {
        reasons.push(
          `Selected primary model '${candidate.model}' (${candidate.provider}) in '${currentTier}' tier with '${effort}' effort.`,
        );
      }

      return {
        status: 'routed',
        requestedTier,
        effectiveStartTier,
        tier: currentTier,
        effort,
        modelKey: candidate.modelKey,
        model: candidate.model,
        provider: candidate.provider,
        adapter: candidate.adapter,
        selection,
        promotedFromTier: promoted ? effectiveStartTier : null,
        skippedCandidates,
        reasons,
      };
    }
  }

  reasons.push(
    `No eligible provider/model found at or above '${effectiveStartTier}' tier for role '${role}'; human intervention is required.`,
  );
  return {
    status: 'human-intervention-required',
    reason: 'no-eligible-provider',
    requestedTier,
    skippedCandidates,
    reasons,
  };
}

function buildHandoffSummary(
  current: ActiveRoutingSessionSnapshot,
  trigger: EscalationTrigger,
  route: RoutedStepSelection,
  completedWork: string,
  failureContext: string,
  nextInstructions: string,
  now: Date,
): SessionHandoffSummary {
  return {
    fromSessionId: current.sessionId,
    trigger,
    previousTier: current.tier,
    previousEffort: current.effort,
    previousModelKey: current.modelKey,
    previousModel: current.model,
    previousProvider: current.provider,
    nextTier: route.tier,
    nextEffort: route.effort,
    nextModelKey: route.modelKey,
    nextModel: route.model,
    nextProvider: route.provider,
    completedWork,
    failureContext,
    nextInstructions,
    createdAt: now.toISOString(),
  };
}

export function planEscalation(input: EscalationInput): EscalationPlanResult {
  const trigger = validateEscalationTrigger(input.trigger);
  const current = input.currentSession;
  validateRoutingRole(current.role);
  validateRoutingTier(current.tier);
  validateRoutingEffort(current.effort);

  const now = input.now ?? new Date();
  const maxRounds = input.maxRounds ?? DEFAULT_MAX_ESCALATION_ROUNDS;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > DEFAULT_MAX_ESCALATION_ROUNDS) {
    throw new ProviderRoutingInputError(
      `maxRounds must be an integer between 1 and ${DEFAULT_MAX_ESCALATION_ROUNDS}`,
    );
  }
  const completedWork = (input.completedWork ?? '').trim() || 'Prior session state captured before handoff.';
  const failureContext = input.failureContext.trim();
  if (!failureContext) {
    throw new ProviderRoutingInputError('failureContext must be a non-empty string');
  }

  const effectiveHealth: Record<string, ProviderHealthSnapshot | undefined> = {
    ...(input.providerHealth ?? {}),
  };

  if (trigger === 'provider-outage' || trigger === 'connection-lost') {
    const failedProvider = normalizeProviderId(current.provider);
    if (!effectiveHealth[failedProvider] || effectiveHealth[failedProvider]?.state === 'healthy') {
      effectiveHealth[failedProvider] = {
        state: trigger === 'provider-outage' ? 'outage' : 'connection-lost',
        reason: failureContext,
        updatedAt: now.toISOString(),
      };
    }

    const fallbackRoute = resolveStepRoute({
      catalog: input.catalog,
      role: current.role,
      requestedTier: current.tier,
      requestedEffort: current.effort,
      securitySensitive: current.securitySensitive,
      billingChoice: current.billingChoice,
      implementerActualProvider: current.implementerActualProvider,
      implementerModelKey: input.implementerModelKey,
      reviewConsent: input.reviewConsent,
      project: input.project,
      providerHealth: effectiveHealth,
    });

    if (fallbackRoute.status !== 'routed') {
      return {
        status: 'human-intervention-required',
        reason: 'no-eligible-provider',
        trigger,
        fromSessionId: current.sessionId,
        skippedCandidates: fallbackRoute.skippedCandidates,
        reasons: [
          `Provider '${current.provider}' failed with '${trigger}' and no eligible fallback option exists.`,
          ...fallbackRoute.reasons,
        ],
      };
    }

    const nextInstructions = input.nextInstructions?.trim()
      || `Continue from handoff on fallback ${fallbackRoute.model} (${fallbackRoute.provider}) after ${trigger}.`;
    return {
      status: 'escalated',
      action: 'fallback-switch',
      handoffRequired: true,
      route: fallbackRoute,
      handoffSummary: buildHandoffSummary(
        current,
        trigger,
        fallbackRoute,
        completedWork,
        failureContext,
        nextInstructions,
        now,
      ),
    };
  }

  if (current.round >= maxRounds) {
    return {
      status: 'human-intervention-required',
      reason: 'loop-limit-reached',
      trigger,
      fromSessionId: current.sessionId,
      skippedCandidates: [],
      reasons: [
        `Reached maximum retry loop limit (${maxRounds} rounds) on '${trigger}'; escalating to human intervention.`,
      ],
    };
  }

  if (trigger === 'ci-failure') {
    const elevatedEffort = nextEffort(current.effort);
    if (elevatedEffort) {
      const sameModel = input.catalog.find((entry) => entry.modelKey === current.modelKey);
      const sameModelCheck = sameModel
        ? evaluateCandidateEligibility(sameModel, {
          role: current.role,
          policy: combineModelPolicies([input.project]),
          billingChoice: current.billingChoice ?? null,
          implementerActualProvider: current.implementerActualProvider
            ? normalizeProviderId(current.implementerActualProvider)
            : null,
          providerHealth: effectiveHealth,
          excludedProviders: new Set(),
          excludedModelKeys: new Set(),
        })
        : { ok: false as const, reason: 'model-not-enabled' as const, detail: 'Current model no longer in catalog.' };

      if (sameModel && sameModelCheck.ok) {
        const route: RoutedStepSelection = {
          status: 'routed',
          requestedTier: current.tier,
          effectiveStartTier: current.tier,
          tier: current.tier,
          effort: elevatedEffort,
          modelKey: sameModel.modelKey,
          model: sameModel.model,
          provider: sameModel.provider,
          adapter: sameModel.adapter,
          selection: 'effort-escalation',
          promotedFromTier: null,
          skippedCandidates: [],
          reasons: [
            `CI failure escalated effort from '${current.effort}' to '${elevatedEffort}' on '${sameModel.model}' (${sameModel.provider}) in a fresh session.`,
          ],
        };
        const nextInstructions = input.nextInstructions?.trim()
          || `Address CI failure with '${elevatedEffort}' effort in a fresh session using the same model '${sameModel.model}'.`;
        return {
          status: 'escalated',
          action: 'effort-escalation',
          handoffRequired: true,
          route,
          handoffSummary: buildHandoffSummary(
            current,
            trigger,
            route,
            completedWork,
            failureContext,
            nextInstructions,
            now,
          ),
        };
      }

      const fallbackRoute = resolveStepRoute({
        catalog: input.catalog,
        role: current.role,
        requestedTier: current.tier,
        requestedEffort: elevatedEffort,
        securitySensitive: current.securitySensitive,
        billingChoice: current.billingChoice,
        implementerActualProvider: current.implementerActualProvider,
        implementerModelKey: input.implementerModelKey,
        reviewConsent: input.reviewConsent,
        project: input.project,
        providerHealth: effectiveHealth,
      });

      const sameModelFailureDetail = sameModelCheck.ok
        ? 'Current model no longer in catalog.'
        : sameModelCheck.detail;

      if (fallbackRoute.status !== 'routed') {
        return {
          status: 'human-intervention-required',
          reason: 'no-eligible-provider',
          trigger,
          fromSessionId: current.sessionId,
          skippedCandidates: fallbackRoute.skippedCandidates,
          reasons: [
            `CI failure could not keep '${current.model}' (${sameModelFailureDetail}) and no eligible fallback exists.`,
            ...fallbackRoute.reasons,
          ],
        };
      }

      const nextInstructions = input.nextInstructions?.trim()
        || `Address CI failure on fallback '${fallbackRoute.model}' (${fallbackRoute.provider}) at '${elevatedEffort}' effort.`;
      return {
        status: 'escalated',
        action: 'fallback-switch',
        handoffRequired: true,
        route: fallbackRoute,
        handoffSummary: buildHandoffSummary(
          current,
          trigger,
          fallbackRoute,
          completedWork,
          failureContext,
          nextInstructions,
          now,
        ),
      };
    }

    // Effort already at 'high': escalate tier if possible, otherwise human intervention
    const elevatedTier = nextTier(current.tier);
    if (!elevatedTier) {
      return {
        status: 'human-intervention-required',
        reason: 'top-tier-exhausted',
        trigger,
        fromSessionId: current.sessionId,
        skippedCandidates: [],
        reasons: [
          `CI failure at '${current.tier}' tier with maximum '${current.effort}' effort; escalating to human intervention.`,
        ],
      };
    }

    const tierRoute = resolveStepRoute({
      catalog: input.catalog,
      role: current.role,
      requestedTier: elevatedTier,
      requestedEffort: startingEffortForTier(elevatedTier),
      securitySensitive: current.securitySensitive,
      billingChoice: current.billingChoice,
      implementerActualProvider: current.implementerActualProvider,
      implementerModelKey: input.implementerModelKey,
      reviewConsent: input.reviewConsent,
      project: input.project,
      providerHealth: effectiveHealth,
    });
    if (tierRoute.status !== 'routed') {
      return {
        status: 'human-intervention-required',
        reason: 'no-eligible-provider',
        trigger,
        fromSessionId: current.sessionId,
        skippedCandidates: tierRoute.skippedCandidates,
        reasons: tierRoute.reasons,
      };
    }

    const escalatedRoute: RoutedStepSelection = {
      ...tierRoute,
      selection: 'tier-escalation',
      promotedFromTier: current.tier,
    };
    const nextInstructions = input.nextInstructions?.trim()
      || `Effort exhausted on '${current.tier}'; continue on '${elevatedTier}' tier (${escalatedRoute.model}) in a fresh session.`;
    return {
      status: 'escalated',
      action: 'tier-escalation',
      handoffRequired: true,
      route: escalatedRoute,
      handoffSummary: buildHandoffSummary(
        current,
        trigger,
        escalatedRoute,
        completedWork,
        failureContext,
        nextInstructions,
        now,
      ),
    };
  }

  // trigger === 'review-rejection'
  const elevatedTier = nextTier(current.tier);
  if (!elevatedTier) {
    return {
      status: 'human-intervention-required',
      reason: 'top-tier-exhausted',
      trigger,
      fromSessionId: current.sessionId,
      skippedCandidates: [],
      reasons: [
        `Review rejected approach at '${current.tier}' tier; no higher tier exists, escalating to human intervention.`,
      ],
    };
  }

  const tierRoute = resolveStepRoute({
    catalog: input.catalog,
    role: current.role,
    requestedTier: elevatedTier,
    requestedEffort: startingEffortForTier(elevatedTier),
    securitySensitive: current.securitySensitive,
    billingChoice: current.billingChoice,
    implementerActualProvider: current.implementerActualProvider,
    implementerModelKey: input.implementerModelKey,
    reviewConsent: input.reviewConsent,
    project: input.project,
    providerHealth: effectiveHealth,
  });

  if (tierRoute.status !== 'routed') {
    return {
      status: 'human-intervention-required',
      reason: 'no-eligible-provider',
      trigger,
      fromSessionId: current.sessionId,
      skippedCandidates: tierRoute.skippedCandidates,
      reasons: [
        `Review rejection requires '${elevatedTier}' tier, but no eligible model/provider is available.`,
        ...tierRoute.reasons,
      ],
    };
  }

  const escalatedRoute: RoutedStepSelection = {
    ...tierRoute,
    selection: 'tier-escalation',
    promotedFromTier: current.tier,
  };
  const nextInstructions = input.nextInstructions?.trim()
    || `Re-evaluate rejected approach on '${elevatedTier}' tier (${escalatedRoute.model} on ${escalatedRoute.provider}) in a fresh session.`;
  return {
    status: 'escalated',
    action: 'tier-escalation',
    handoffRequired: true,
    route: escalatedRoute,
    handoffSummary: buildHandoffSummary(
      current,
      trigger,
      escalatedRoute,
      completedWork,
      failureContext,
      nextInstructions,
      now,
    ),
  };
}
