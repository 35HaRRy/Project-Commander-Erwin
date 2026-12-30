import assert from 'node:assert/strict';
import test from 'node:test';

import {
  defaultRoutingModelCatalog,
  minimumTierForRole,
  nextEffort,
  nextTier,
  planEscalation,
  ProviderRoutingInputError,
  resolveStepRoute,
  startingEffortForTier,
  tierForWorkType,
  validateModelEnablement,
} from '../dist/provider-routing.js';

function fullyVerifiedModel(overrides = {}) {
  const now = '2026-12-21T12:00:00.000Z';
  return {
    modelKey: 'opencode:DeepSeek V4.1 Flash Free',
    provider: 'opencode',
    model: 'DeepSeek V4.1 Flash Free',
    tier: 'cheap',
    rank: 1,
    adapter: 'opencode',
    free: true,
    billingChoices: ['subscription', 'paid-api'],
    enabled: true,
    optional: true,
    adapterSupported: true,
    adapterVerifiedAt: now,
    termsVerified: true,
    termsReference: 'https://opencode.ai/terms/2026-12',
    termsVerifiedAt: now,
    pricingVerified: true,
    inputPriceMicroUsdPerMillion: 0,
    outputPriceMicroUsdPerMillion: 0,
    pricingVerifiedAt: now,
    dataUsePolicyVerified: true,
    dataRetentionPolicy: 'zero-retention',
    trainsOnCustomerData: false,
    dataUseVerifiedAt: now,
    evaluationPassed: true,
    evaluationReference: 'eval-opencode-deepseek-2026-12-21',
    evaluationScore: 0.88,
    evaluatedAt: now,
    ...overrides,
  };
}

test('default catalog ships verified Stage 1 models enabled and optional models disabled', () => {
  const catalog = defaultRoutingModelCatalog();
  const haiku = catalog.find((entry) => entry.modelKey === 'anthropic:Haiku');
  const sonnet = catalog.find((entry) => entry.modelKey === 'anthropic:Sonnet');
  const opus = catalog.find((entry) => entry.modelKey === 'anthropic:Opus');
  const codex = catalog.find((entry) => entry.modelKey === 'openai:gpt-5.1-codex');
  const deepseek = catalog.find((entry) => entry.modelKey === 'opencode:DeepSeek V4.1 Flash Free');
  const tera = catalog.find((entry) => entry.modelKey === 'tera:Tera');
  const sol = catalog.find((entry) => entry.modelKey === 'sol:Sol');
  const astra = catalog.find((entry) => entry.modelKey === 'astra:Astra');

  assert.equal(haiku?.enabled, true);
  assert.equal(sonnet?.enabled, true);
  assert.equal(opus?.enabled, true);
  assert.equal(codex?.enabled, true);

  assert.equal(deepseek?.enabled, false);
  assert.equal(deepseek?.optional, true);
  assert.equal(deepseek?.free, true);
  assert.equal(tera?.enabled, false);
  assert.equal(sol?.enabled, false);
  assert.equal(astra?.enabled, false);

  for (const enabledModel of [haiku, sonnet, opus, codex]) {
    assert.deepEqual(validateModelEnablement(enabledModel), {
      eligible: true,
      missingRequirements: [],
    });
  }
});

test('validateModelEnablement blocks optional OpenCode and new models missing adapter, terms, pricing, data-use, or evaluation', () => {
  const catalog = defaultRoutingModelCatalog();
  const deepseek = catalog.find((entry) => entry.modelKey === 'opencode:DeepSeek V4.1 Flash Free');
  const initialCheck = validateModelEnablement(deepseek);
  assert.equal(initialCheck.eligible, false);
  assert.deepEqual(initialCheck.missingRequirements, [
    'unsupported-adapter',
    'terms-unverified',
    'pricing-unverified',
    'data-use-policy-unverified',
    'evaluation-required',
  ]);

  const missingEvalOnly = fullyVerifiedModel({
    evaluationPassed: false,
    evaluationReference: null,
    evaluatedAt: null,
  });
  assert.deepEqual(validateModelEnablement(missingEvalOnly), {
    eligible: false,
    missingRequirements: ['evaluation-required'],
  });

  const unsupportedAdapter = fullyVerifiedModel({
    adapter: 'unknown-cli',
    adapterSupported: true,
  });
  assert.deepEqual(validateModelEnablement(unsupportedAdapter), {
    eligible: false,
    missingRequirements: ['unsupported-adapter'],
  });

  assert.deepEqual(validateModelEnablement(fullyVerifiedModel()), {
    eligible: true,
    missingRequirements: [],
  });
});

test('tier, effort, and role minimum tier helpers follow ADR-0006 and brief §6.1', () => {
  assert.equal(tierForWorkType('documentation'), 'cheap');
  assert.equal(tierForWorkType('standard-feature'), 'mid');
  assert.equal(tierForWorkType('hard-bug'), 'top');
  assert.equal(tierForWorkType('unknown-work'), 'mid');

  assert.equal(startingEffortForTier('cheap'), 'low');
  assert.equal(startingEffortForTier('mid'), 'medium');
  assert.equal(startingEffortForTier('top'), 'high');

  assert.equal(nextEffort('low'), 'medium');
  assert.equal(nextEffort('medium'), 'high');
  assert.equal(nextEffort('high'), null);

  assert.equal(nextTier('cheap'), 'mid');
  assert.equal(nextTier('mid'), 'top');
  assert.equal(nextTier('top'), null);

  assert.equal(minimumTierForRole('implementer', false), 'cheap');
  assert.equal(minimumTierForRole('planner', false), 'mid');
  assert.equal(minimumTierForRole('reviewer', false), 'mid');
  assert.equal(minimumTierForRole('reviewer', true), 'top');
});

test('resolveStepRoute routes to permitted fallback on provider outage and skips unverified optional models', () => {
  const catalog = defaultRoutingModelCatalog();
  const result = resolveStepRoute({
    catalog,
    role: 'implementer',
    workType: 'standard-feature',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'outage', reason: '503 upstream outage' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(result.status, 'routed');
  assert.equal(result.provider, 'openai');
  assert.equal(result.model, 'gpt-5.1-codex');
  assert.equal(result.tier, 'top');
  assert.equal(result.selection, 'tier-promotion');
  assert.ok(result.skippedCandidates.some((s) => s.provider === 'anthropic' && s.reason === 'provider-outage'));
  assert.ok(result.skippedCandidates.some((s) => s.provider === 'sol' && s.reason === 'model-not-enabled'));
});

test('resolveStepRoute promotes confidential cheap work past enabled free OpenCode models', () => {
  const catalog = defaultRoutingModelCatalog().map((entry) =>
    entry.modelKey === 'opencode:DeepSeek V4.1 Flash Free' ? fullyVerifiedModel() : entry,
  );
  // Add a verified paid mid fallback on openai so promotion lands on mid tier
  catalog.push(fullyVerifiedModel({
    modelKey: 'openai:gpt-5.1-codex-mini',
    provider: 'openai',
    model: 'gpt-5.1-codex-mini',
    tier: 'mid',
    rank: 2,
    adapter: 'codex',
    free: false,
  }));

  const result = resolveStepRoute({
    catalog,
    role: 'implementer',
    workType: 'documentation',
    project: {
      confidential: true,
      permittedProviders: ['anthropic', 'opencode', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'outage', reason: '503' },
      opencode: { state: 'healthy' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(result.status, 'routed');
  assert.equal(result.requestedTier, 'cheap');
  assert.equal(result.tier, 'mid');
  assert.equal(result.provider, 'openai');
  assert.equal(result.model, 'gpt-5.1-codex-mini');
  assert.equal(result.selection, 'tier-promotion');
  assert.equal(result.promotedFromTier, 'cheap');
  assert.ok(
    result.skippedCandidates.some(
      (s) => s.model === 'DeepSeek V4.1 Flash Free' && s.reason === 'confidential-free-model-disallowed',
    ),
  );
});

test('resolveStepRoute preserves actual provider independence for reviewer after implementer switched providers', () => {
  const catalog = defaultRoutingModelCatalog();

  // Suppose implementer fell back to openai; reviewer must NOT route to openai even if anthropic is out
  const blocked = resolveStepRoute({
    catalog,
    role: 'reviewer',
    workType: 'standard-feature',
    implementerActualProvider: 'openai',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'connection-lost', reason: 'account disconnected' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(blocked.status, 'human-intervention-required');
  assert.equal(blocked.reason, 'no-eligible-provider');
  assert.ok(
    blocked.skippedCandidates.some(
      (s) => s.provider === 'openai' && s.reason === 'reviewer-independence-violated',
    ),
  );
  assert.ok(
    blocked.skippedCandidates.some(
      (s) => s.provider === 'anthropic' && s.reason === 'connection-lost',
    ),
  );

  // When anthropic is healthy and implementer actually ran on openai, reviewer selects anthropic
  const allowed = resolveStepRoute({
    catalog,
    role: 'reviewer',
    workType: 'standard-feature',
    implementerActualProvider: 'openai',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'healthy' },
      openai: { state: 'healthy' },
    },
  });
  assert.equal(allowed.status, 'routed');
  assert.equal(allowed.provider, 'anthropic');
  assert.equal(allowed.tier, 'mid');
});

test('resolveStepRoute preserves billing choice and rejects unpermitted providers', () => {
  const catalog = defaultRoutingModelCatalog();
  catalog.push(fullyVerifiedModel({
    modelKey: 'openai:gpt-5.1-api-only',
    provider: 'openai',
    model: 'gpt-5.1-api-only',
    tier: 'mid',
    rank: 1,
    adapter: 'codex',
    free: false,
    billingChoices: ['paid-api'],
  }));

  const result = resolveStepRoute({
    catalog,
    role: 'implementer',
    requestedTier: 'mid',
    billingChoice: 'subscription',
    project: {
      confidential: false,
      permittedProviders: ['openai'],
    },
    providerHealth: {
      openai: { state: 'healthy' },
    },
  });

  assert.equal(result.status, 'routed');
  assert.equal(result.model, 'gpt-5.1-codex');
  assert.ok(
    result.skippedCandidates.some(
      (s) => s.model === 'gpt-5.1-api-only' && s.reason === 'billing-choice-mismatch',
    ),
  );
  assert.ok(
    result.skippedCandidates.some(
      (s) => s.provider === 'anthropic' && s.reason === 'provider-not-permitted',
    ),
  );
});

test('planEscalation escalates effort on CI failure in a fresh session with handoff summary', () => {
  const catalog = defaultRoutingModelCatalog();
  const plan = planEscalation({
    catalog,
    trigger: 'ci-failure',
    currentSession: {
      sessionId: 'sess-1',
      role: 'implementer',
      tier: 'mid',
      effort: 'medium',
      modelKey: 'anthropic:Sonnet',
      model: 'Sonnet',
      provider: 'anthropic',
      adapter: 'claude-code',
      attemptNumber: 1,
      round: 1,
    },
    failureContext: 'Unit test assertion failed on edge case',
    completedWork: 'Implemented parser and initial tests',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'healthy' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(plan.status, 'escalated');
  assert.equal(plan.action, 'effort-escalation');
  assert.equal(plan.handoffRequired, true);
  assert.equal(plan.route.model, 'Sonnet');
  assert.equal(plan.route.provider, 'anthropic');
  assert.equal(plan.route.tier, 'mid');
  assert.equal(plan.route.effort, 'high');
  assert.equal(plan.handoffSummary.fromSessionId, 'sess-1');
  assert.equal(plan.handoffSummary.trigger, 'ci-failure');
  assert.equal(plan.handoffSummary.previousEffort, 'medium');
  assert.equal(plan.handoffSummary.failureContext, 'Unit test assertion failed on edge case');
  assert.equal(plan.handoffSummary.completedWork, 'Implemented parser and initial tests');
});

test('planEscalation escalates Tier on review rejection and requires human intervention when top tier fails', () => {
  const catalog = defaultRoutingModelCatalog();
  const tierUp = planEscalation({
    catalog,
    trigger: 'review-rejection',
    currentSession: {
      sessionId: 'sess-2',
      role: 'implementer',
      tier: 'mid',
      effort: 'medium',
      modelKey: 'anthropic:Sonnet',
      model: 'Sonnet',
      provider: 'anthropic',
      adapter: 'claude-code',
      attemptNumber: 1,
      round: 1,
    },
    failureContext: 'Reviewer rejected architecture approach',
    completedWork: 'Draft PR #10',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'healthy' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(tierUp.status, 'escalated');
  assert.equal(tierUp.action, 'tier-escalation');
  assert.equal(tierUp.handoffRequired, true);
  assert.equal(tierUp.route.tier, 'top');
  assert.equal(tierUp.route.model, 'Opus');
  assert.equal(tierUp.route.effort, 'high');
  assert.equal(tierUp.handoffSummary.previousTier, 'mid');

  const catalogWithoutMid = catalog.map((entry) =>
    entry.tier === 'mid' ? { ...entry, enabled: false } : entry,
  );
  const cheapToTopPromotion = planEscalation({
    catalog: catalogWithoutMid,
    trigger: 'review-rejection',
    currentSession: {
      sessionId: 'sess-2b',
      role: 'implementer',
      tier: 'cheap',
      effort: 'low',
      modelKey: 'anthropic:Haiku',
      model: 'Haiku',
      provider: 'anthropic',
      adapter: 'claude-code',
      attemptNumber: 1,
      round: 1,
    },
    failureContext: 'Reviewer rejected cheap-tier approach while mid tier is unavailable',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'healthy' },
      openai: { state: 'healthy' },
    },
  });
  assert.equal(cheapToTopPromotion.status, 'escalated');
  assert.equal(cheapToTopPromotion.route.tier, 'top');
  assert.equal(cheapToTopPromotion.route.effort, 'high');

  const topFailed = planEscalation({
    catalog,
    trigger: 'review-rejection',
    currentSession: {
      sessionId: 'sess-3',
      role: 'implementer',
      tier: 'top',
      effort: 'high',
      modelKey: 'anthropic:Opus',
      model: 'Opus',
      provider: 'anthropic',
      adapter: 'claude-code',
      attemptNumber: 2,
      round: 2,
    },
    failureContext: 'Top tier approach also rejected by reviewer',
    completedWork: 'Revised PR #10',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'healthy' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(topFailed.status, 'human-intervention-required');
  assert.equal(topFailed.reason, 'top-tier-exhausted');
});

test('planEscalation switches to eligible fallback on outage or lost connection and escalates to human when none exists', () => {
  const catalog = defaultRoutingModelCatalog();
  const switched = planEscalation({
    catalog,
    trigger: 'provider-outage',
    currentSession: {
      sessionId: 'sess-4',
      role: 'implementer',
      tier: 'top',
      effort: 'high',
      modelKey: 'anthropic:Opus',
      model: 'Opus',
      provider: 'anthropic',
      adapter: 'claude-code',
      attemptNumber: 1,
      round: 1,
    },
    failureContext: 'Anthropic 503 outage during implementation',
    completedWork: 'Created migration file',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'outage', reason: '503' },
      openai: { state: 'healthy' },
    },
  });

  assert.equal(switched.status, 'escalated');
  assert.equal(switched.action, 'fallback-switch');
  assert.equal(switched.handoffRequired, true);
  assert.equal(switched.route.provider, 'openai');
  assert.equal(switched.route.model, 'gpt-5.1-codex');
  assert.equal(switched.route.effort, 'high');

  const noOption = planEscalation({
    catalog,
    trigger: 'connection-lost',
    currentSession: {
      sessionId: 'sess-5',
      role: 'implementer',
      tier: 'top',
      effort: 'high',
      modelKey: 'openai:gpt-5.1-codex',
      model: 'gpt-5.1-codex',
      provider: 'openai',
      adapter: 'codex',
      attemptNumber: 2,
      round: 2,
    },
    failureContext: 'Lost connection to OpenAI subscription',
    completedWork: 'Halfway through tests',
    project: {
      confidential: false,
      permittedProviders: ['anthropic', 'openai'],
    },
    providerHealth: {
      anthropic: { state: 'outage', reason: '503' },
      openai: { state: 'connection-lost', reason: 'token revoked' },
    },
  });

  assert.equal(noOption.status, 'human-intervention-required');
  assert.equal(noOption.reason, 'no-eligible-provider');
});

test('resolveStepRoute rejects invalid inputs with ProviderRoutingInputError', () => {
  assert.throws(
    () =>
      resolveStepRoute({
        catalog: defaultRoutingModelCatalog(),
        role: 'invalid-role',
        project: { confidential: false },
        providerHealth: {},
      }),
    ProviderRoutingInputError,
  );

  assert.throws(
    () =>
      planEscalation({
        catalog: defaultRoutingModelCatalog(),
        trigger: 'ci-failure',
        currentSession: {
          sessionId: 'sess-cap',
          role: 'implementer',
          tier: 'mid',
          effort: 'medium',
          modelKey: 'anthropic:Sonnet',
          model: 'Sonnet',
          provider: 'anthropic',
          adapter: 'claude-code',
          attemptNumber: 1,
          round: 3,
        },
        failureContext: 'Still failing CI after 3 rounds',
        maxRounds: 4,
      }),
    ProviderRoutingInputError,
  );
});

test('routing fails closed without a policy or with empty permissions', () => {
  for (const [project, reason] of [
    [undefined, 'project-policy-missing'],
    [{ confidential: false }, 'project-policy-missing'],
    [{ confidential: false, permittedProviders: [] }, 'provider-not-permitted'],
  ]) {
    const result = resolveStepRoute({ catalog: defaultRoutingModelCatalog(), role: 'implementer', requestedTier: 'mid', project });
    assert.equal(result.status, 'human-intervention-required');
    assert.ok(result.skippedCandidates.some((candidate) => candidate.reason === reason), reason);
  }
});

test('review consent routes to another model on the same provider without relaxing policy', () => {
  const base = {
    catalog: defaultRoutingModelCatalog(),
    role: 'reviewer',
    requestedTier: 'mid',
    implementerActualProvider: 'anthropic',
    implementerModelKey: 'anthropic:Sonnet',
    project: { confidential: true, permittedProviders: ['anthropic'] },
  };
  const standing = { consentId: 'consent-1', kind: 'standing' };
  assert.equal(resolveStepRoute(base).status, 'human-intervention-required');

  const consented = resolveStepRoute({ ...base, reviewConsent: standing });
  assert.equal(consented.modelKey, 'anthropic:Opus');
  assert.equal(consented.reviewConsentId, 'consent-1');

  const restored = resolveStepRoute({ ...base, reviewConsent: standing, project: { confidential: true, permittedProviders: ['anthropic', 'openai'] } });
  assert.equal(restored.provider, 'openai');
  assert.equal(restored.reviewConsentId, undefined);

  assert.equal(resolveStepRoute({ ...base, reviewConsent: { consentId: 'consent-2', kind: 'outage' } }).status, 'human-intervention-required');
  assert.equal(resolveStepRoute({ ...base, reviewConsent: standing, project: { permittedProviders: [] } }).status, 'human-intervention-required');
});
