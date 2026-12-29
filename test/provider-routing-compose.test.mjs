import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const baseUrl = process.env.ERWIN_API_URL ?? 'http://127.0.0.1:3000';

async function api(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // retry while restarting
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Timed out waiting for API health check after restart');
}

async function setHealth(provider, state, reason = null) {
  const res = await api(`/provider-routing/providers/${encodeURIComponent(provider)}/health`, {
    method: 'PUT',
    body: JSON.stringify({ state, reason, actor: 'compose-test' }),
  });
  assert.equal(res.status, 200);
  return res.body.health;
}

test('optional OpenCode and new models require adapter, terms, pricing, data-use verification, and evaluation before enablement', async () => {
  const suffix = randomInt(1000, 99999);
  const newModelKey = `opencode:test-route-${suffix}`;
  const deepseekKey = 'opencode:DeepSeek V4.1 Flash Free';

  try {
    // Seeded OpenCode optional route starts disabled and fails enablement with all 5 missing gates
    const blockedDeepseek = await api(
      `/provider-routing/models/${encodeURIComponent(deepseekKey)}/enable`,
      { method: 'POST', body: JSON.stringify({ actor: 'operator' }) },
    );
    assert.equal(blockedDeepseek.status, 422);
    assert.equal(blockedDeepseek.body.error, 'model-enablement-blocked');
    assert.deepEqual(blockedDeepseek.body.missingRequirements, [
      'unsupported-adapter',
      'terms-unverified',
      'pricing-unverified',
      'data-use-policy-unverified',
      'evaluation-required',
    ]);

    // Register a new optional OpenCode model
    const created = await api('/provider-routing/models', {
      method: 'POST',
      body: JSON.stringify({
        modelKey: newModelKey,
        provider: 'opencode',
        model: `test-route-${suffix}`,
        tier: 'cheap',
        rank: 5,
        adapter: 'opencode',
        free: true,
        billingChoices: ['subscription', 'paid-api'],
        actor: 'operator',
      }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.model.enabled, false);

    // Record verification (adapter, terms, pricing, data-use) but NOT evaluation yet
    const verified = await api(
      `/provider-routing/models/${encodeURIComponent(newModelKey)}/verification`,
      {
        method: 'POST',
        body: JSON.stringify({
          adapterSupported: true,
          termsVerified: true,
          termsReference: 'https://opencode.ai/terms/2026-12',
          pricingVerified: true,
          inputPriceMicroUsdPerMillion: 0,
          outputPriceMicroUsdPerMillion: 0,
          dataUsePolicyVerified: true,
          dataRetentionPolicy: 'zero-retention',
          trainsOnCustomerData: false,
          actor: 'operator',
        }),
      },
    );
    assert.equal(verified.status, 200);
    assert.deepEqual(verified.body.enablement.missingRequirements, ['evaluation-required']);

    // Enablement still blocked until evaluation passes
    const blockedNoEval = await api(
      `/provider-routing/models/${encodeURIComponent(newModelKey)}/enable`,
      { method: 'POST', body: JSON.stringify({ actor: 'operator' }) },
    );
    assert.equal(blockedNoEval.status, 422);
    assert.deepEqual(blockedNoEval.body.missingRequirements, ['evaluation-required']);

    // Record passing evaluation
    const evaluated = await api(
      `/provider-routing/models/${encodeURIComponent(newModelKey)}/evaluation`,
      {
        method: 'POST',
        body: JSON.stringify({
          passed: true,
          evaluationReference: `eval-opencode-${suffix}`,
          score: 0.89,
          actor: 'operator',
        }),
      },
    );
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.enablement.eligible, true);

    // Now enabling succeeds
    const enabled = await api(
      `/provider-routing/models/${encodeURIComponent(newModelKey)}/enable`,
      { method: 'POST', body: JSON.stringify({ actor: 'operator' }) },
    );
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.model.enabled, true);

    // Verify catalog lists it as enabled
    const list = await api('/provider-routing/models');
    assert.equal(list.status, 200);
    const listed = list.body.models.find((m) => m.modelKey === newModelKey);
    assert.equal(listed?.enabled, true);
  } finally {
    await api(`/provider-routing/models/${encodeURIComponent(newModelKey)}/disable`, {
      method: 'POST',
      body: JSON.stringify({ actor: 'compose-test' }),
    });
  }
});

test('confidential work promotes past enabled free OpenCode models and preserves actual provider independence after switching', async () => {
  const suffix = randomInt(1000, 99999);
  const freeModelKey = `opencode:free-promo-${suffix}`;
  const jiraKey = `RTE-${suffix}`;

  try {
    // Register, verify, evaluate, and enable a free OpenCode cheap model
    await api('/provider-routing/models', {
      method: 'POST',
      body: JSON.stringify({
        modelKey: freeModelKey,
        provider: 'opencode',
        model: `free-promo-${suffix}`,
        tier: 'cheap',
        rank: 1,
        adapter: 'opencode',
        free: true,
        billingChoices: ['subscription', 'paid-api'],
      }),
    });
    await api(`/provider-routing/models/${encodeURIComponent(freeModelKey)}/verification`, {
      method: 'POST',
      body: JSON.stringify({
        adapterSupported: true,
        termsVerified: true,
        termsReference: 'https://opencode.ai/terms/2026-12',
        pricingVerified: true,
        inputPriceMicroUsdPerMillion: 0,
        outputPriceMicroUsdPerMillion: 0,
        dataUsePolicyVerified: true,
        dataRetentionPolicy: 'zero-retention',
        trainsOnCustomerData: false,
      }),
    });
    await api(`/provider-routing/models/${encodeURIComponent(freeModelKey)}/evaluation`, {
      method: 'POST',
      body: JSON.stringify({ passed: true, evaluationReference: `eval-${suffix}`, score: 0.87 }),
    });
    const enableRes = await api(
      `/provider-routing/models/${encodeURIComponent(freeModelKey)}/enable`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    assert.equal(enableRes.status, 200);

    // Put anthropic into outage
    await setHealth('anthropic', 'outage', '503 upstream outage');
    await setHealth('openai', 'healthy');
    await setHealth('opencode', 'healthy');

    // Non-confidential cheap work CAN use the enabled free OpenCode fallback
    const nonConfidential = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `PUB-${suffix}`,
        run: 1,
        stepNumber: 5,
        role: 'implementer',
        workType: 'documentation',
        project: {
          confidential: false,
          permittedProviders: ['anthropic', 'opencode', 'openai'],
        },
      }),
    });
    assert.equal(nonConfidential.status, 200);
    assert.equal(nonConfidential.body.status, 'routed');
    assert.equal(nonConfidential.body.session.provider, 'opencode');
    assert.equal(nonConfidential.body.session.tier, 'cheap');

    // Confidential cheap work MUST skip the free OpenCode model and promote past cheap tier to openai
    const confidential = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey,
        run: 1,
        stepNumber: 5,
        role: 'implementer',
        workType: 'documentation',
        billingChoice: 'subscription',
        project: {
          confidential: true,
          permittedProviders: ['anthropic', 'opencode', 'openai'],
        },
      }),
    });
    assert.equal(confidential.status, 200);
    assert.equal(confidential.body.status, 'routed');
    assert.equal(confidential.body.session.provider, 'openai');
    assert.equal(confidential.body.session.model, 'gpt-5.1-codex');
    assert.equal(confidential.body.session.selection, 'tier-promotion');
    assert.equal(confidential.body.session.promotedFromTier, 'cheap');
    assert.ok(
      confidential.body.session.skippedCandidates.some(
        (s) => s.modelKey === freeModelKey && s.reason === 'confidential-free-model-disallowed',
      ),
    );

    // Because implementer actually switched to openai on this Run, reviewer CANNOT use openai
    // While anthropic is still in outage, reviewer has no eligible independent provider -> human intervention
    const blockedReview = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey,
        run: 1,
        stepNumber: 7,
        role: 'reviewer',
        workType: 'standard-feature',
        project: {
          confidential: true,
          permittedProviders: ['anthropic', 'openai'],
        },
      }),
    });
    assert.equal(blockedReview.status, 200);
    assert.equal(blockedReview.body.status, 'human-intervention-required');
    assert.equal(blockedReview.body.intervention.reason, 'no-eligible-provider');
    assert.ok(
      blockedReview.body.intervention.skippedCandidates.some(
        (s) => s.provider === 'openai' && s.reason === 'reviewer-independence-violated',
      ),
    );

    // Once anthropic recovers, reviewer routes to anthropic (different provider from actual implementer openai)
    await setHealth('anthropic', 'healthy');
    const recoveredReview = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey,
        run: 1,
        stepNumber: 7,
        role: 'reviewer',
        workType: 'standard-feature',
        project: {
          confidential: true,
          permittedProviders: ['anthropic', 'openai'],
        },
      }),
    });
    assert.equal(recoveredReview.status, 200);
    assert.equal(recoveredReview.body.status, 'routed');
    assert.equal(recoveredReview.body.session.provider, 'anthropic');
    assert.equal(recoveredReview.body.session.implementerActualProvider, 'openai');
  } finally {
    await setHealth('anthropic', 'healthy');
    await setHealth('openai', 'healthy');
    await setHealth('opencode', 'healthy');
    await api(`/provider-routing/models/${encodeURIComponent(freeModelKey)}/disable`, {
      method: 'POST',
      body: JSON.stringify({ actor: 'compose-test' }),
    });
  }
});

test('effort escalation, tier escalation, fresh-session handoff, human intervention, and persistence across API restart', async () => {
  const suffix = randomInt(1000, 99999);
  const jiraKey = `ESC-${suffix}`;

  try {
    await setHealth('anthropic', 'healthy');
    await setHealth('openai', 'healthy');

    // 1. Start implementer on mid tier (Sonnet, medium effort)
    const initial = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey,
        run: 1,
        stepNumber: 5,
        role: 'implementer',
        workType: 'standard-feature',
        project: {
          confidential: false,
          permittedProviders: ['anthropic', 'openai'],
        },
      }),
    });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.status, 'routed');
    const s1 = initial.body.session;
    assert.equal(s1.tier, 'mid');
    assert.equal(s1.effort, 'medium');
    assert.equal(s1.model, 'Sonnet');

    // 2. CI failure -> effort escalation on same model in a FRESH session with handoff summary
    const ciEscalated = await api(`/provider-routing/sessions/${s1.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'ci-failure',
        failureContext: 'Lint and edge-case test failed in CI',
        completedWork: 'Implemented core handler',
      }),
    });
    assert.equal(ciEscalated.status, 200);
    assert.equal(ciEscalated.body.status, 'escalated');
    assert.equal(ciEscalated.body.action, 'effort-escalation');
    assert.equal(ciEscalated.body.handoffRequired, true);
    assert.equal(ciEscalated.body.previousSession.status, 'handed-off');
    const s2 = ciEscalated.body.session;
    assert.notEqual(s2.sessionId, s1.sessionId);
    assert.equal(s2.previousSessionId, s1.sessionId);
    assert.equal(s2.model, 'Sonnet');
    assert.equal(s2.tier, 'mid');
    assert.equal(s2.effort, 'high');
    assert.equal(s2.handoffSummary.fromSessionId, s1.sessionId);
    assert.equal(s2.handoffSummary.trigger, 'ci-failure');

    // Re-escalating an already handed-off session is rejected with 409
    const dupEscalate = await api(`/provider-routing/sessions/${s1.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'ci-failure',
        failureContext: 'Duplicate escalation attempt',
      }),
    });
    assert.equal(dupEscalate.status, 409);

    // 3. Review rejection -> tier escalation to top tier (Opus, high effort) in a fresh session
    const tierEscalated = await api(`/provider-routing/sessions/${s2.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'review-rejection',
        failureContext: 'Independent reviewer rejected the state-machine approach',
        completedWork: 'Passed CI but needs redesign',
      }),
    });
    assert.equal(tierEscalated.status, 200);
    assert.equal(tierEscalated.body.status, 'escalated');
    assert.equal(tierEscalated.body.action, 'tier-escalation');
    const s3 = tierEscalated.body.session;
    assert.equal(s3.previousSessionId, s2.sessionId);
    assert.equal(s3.tier, 'top');
    assert.equal(s3.model, 'Opus');
    assert.equal(s3.effort, 'high');
    assert.equal(s3.handoffSummary.previousTier, 'mid');
    assert.equal(s3.handoffSummary.nextTier, 'top');

    // 4. Connection lost on anthropic -> fallback switch to openai in a fresh session
    const switched = await api(`/provider-routing/sessions/${s3.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'connection-lost',
        failureContext: 'Claude Code subscription connection dropped',
        completedWork: 'Updated architecture draft',
      }),
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.status, 'escalated');
    assert.equal(switched.body.action, 'fallback-switch');
    const s4 = switched.body.session;
    assert.equal(s4.provider, 'openai');
    assert.equal(s4.model, 'gpt-5.1-codex');
    assert.equal(s4.previousSessionId, s3.sessionId);

    // 5. Provider outage on openai while anthropic is connection-lost -> human intervention
    const humanNeeded = await api(`/provider-routing/sessions/${s4.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'provider-outage',
        failureContext: 'OpenAI 503 outage',
        completedWork: 'Finalizing PR changes',
      }),
    });
    assert.equal(humanNeeded.status, 200);
    assert.equal(humanNeeded.body.status, 'human-intervention-required');
    assert.equal(humanNeeded.body.previousSession.status, 'escalated-to-human');
    assert.equal(humanNeeded.body.intervention.reason, 'no-eligible-provider');

    // 6. Restart API container and verify full routing history & intervention persisted
    await execFileAsync('docker', ['compose', 'restart', 'api']);
    await waitForHealth();

    const state = await api(`/runs/${jiraKey}/1/provider-routing`);
    assert.equal(state.status, 200);
    assert.equal(state.body.sessions.length, 4);
    assert.equal(state.body.implementerActualProvider, 'openai');
    assert.equal(state.body.interventions.length, 1);
    assert.equal(state.body.interventions[0].reason, 'no-eligible-provider');

    const interventions = await api(`/provider-routing/interventions?jiraKey=${jiraKey}&run=1`);
    assert.equal(interventions.status, 200);
    assert.equal(interventions.body.interventions.length, 1);

    // Filtering interventions by run without jiraKey is rejected with 400
    const runOnlyFilter = await api('/provider-routing/interventions?run=1');
    assert.equal(runOnlyFilter.status, 400);

    // Registering a model whose derived provider:model key exceeds 200 chars is rejected with 400
    const longKeyRegister = await api('/provider-routing/models', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'p'.repeat(90),
        model: 'm'.repeat(120),
        tier: 'mid',
        adapter: 'opencode',
      }),
    });
    assert.equal(longKeyRegister.status, 400);

    // 7. Review rejection at top tier also escalates directly to human intervention (top-tier-exhausted)
    await setHealth('anthropic', 'healthy');
    await setHealth('openai', 'healthy');
    const topStart = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `TOP-${suffix}`,
        run: 1,
        stepNumber: 5,
        role: 'implementer',
        workType: 'hard-bug',
        project: {
          confidential: false,
          permittedProviders: ['anthropic', 'openai'],
        },
      }),
    });
    assert.equal(topStart.status, 200);
    assert.equal(topStart.body.session.tier, 'top');

    const topExhausted = await api(`/provider-routing/sessions/${topStart.body.session.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'review-rejection',
        failureContext: 'Top-tier approach still failed independent review',
      }),
    });
    assert.equal(topExhausted.status, 200);
    assert.equal(topExhausted.body.status, 'human-intervention-required');
    assert.equal(topExhausted.body.intervention.reason, 'top-tier-exhausted');

    // 8. Reviewer escalation re-reads latest Implementer actual provider after Implementer switches
    const indKey = `IND-${suffix}`;
    const implInitial = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: indKey,
        run: 1,
        stepNumber: 5,
        role: 'implementer',
        workType: 'feature',
        project: {
          confidential: false,
          permittedProviders: ['anthropic', 'openai'],
        },
      }),
    });
    assert.equal(implInitial.status, 200);
    assert.equal(implInitial.body.session.provider, 'anthropic');

    const revInitial = await api('/provider-routing/resolve', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: indKey,
        run: 1,
        stepNumber: 7,
        role: 'reviewer',
        workType: 'feature',
        project: {
          confidential: false,
          permittedProviders: ['anthropic', 'openai'],
        },
      }),
    });
    assert.equal(revInitial.status, 200);
    assert.equal(revInitial.body.session.provider, 'openai');

    // Implementer switches to openai after anthropic outage, then anthropic recovers
    const implSwitched = await api(`/provider-routing/sessions/${implInitial.body.session.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'provider-outage',
        failureContext: 'Anthropic 503 during implementer retry',
      }),
    });
    assert.equal(implSwitched.status, 200);
    assert.equal(implSwitched.body.session.provider, 'openai');
    await setHealth('anthropic', 'healthy');

    // Escalating the reviewer now must refresh implementerActualProvider to openai (not stale anthropic) and pick anthropic
    const revEscalated = await api(`/provider-routing/sessions/${revInitial.body.session.sessionId}/escalate`, {
      method: 'POST',
      body: JSON.stringify({
        trigger: 'connection-lost',
        failureContext: 'Reviewer OpenAI connection dropped after implementer switched to OpenAI',
      }),
    });
    assert.equal(revEscalated.status, 200);
    assert.equal(revEscalated.body.status, 'escalated');
    assert.equal(revEscalated.body.session.provider, 'anthropic');
    assert.equal(revEscalated.body.session.implementerActualProvider, 'openai');
  } finally {
    await setHealth('anthropic', 'healthy');
    await setHealth('openai', 'healthy');
  }
});
