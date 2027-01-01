import assert from 'node:assert/strict';
import { test } from 'node:test';

const policy = { missing: false, confidential: false, permittedProviders: ['anthropic', 'openai'] };
const implementer = { modelProvider: 'anthropic', model: 'Sonnet', agent: 'claude-code', accountAlias: 'claude' };
const codex = {
  agent: 'codex', model: 'gpt-5.1-codex', modelProvider: 'openai', tier: 'top', rank: 1, free: false,
  accountAlias: 'codex', billingPermitted: true, paidApi: false, executable: true, interrupted: false,
};
const opus = { ...codex, agent: 'claude-code', model: 'Opus', modelProvider: 'anthropic', accountAlias: 'claude' };
const sonnet = { ...opus, model: 'Sonnet', tier: 'mid', rank: 2 };
const standing = { consentId: 'c-standing', kind: 'standing' };
const outage = { consentId: 'c-outage', kind: 'outage' };

async function select(overrides) {
  const { selectReviewer } = await import('../dist/review-consent.js');
  return selectReviewer({
    implementer, preferred: codex, candidates: [codex, opus, sonnet], policy, minimumTier: 'mid', consent: null, ...overrides,
  });
}

test('another provider wins even while consent is active', async () => {
  const result = await select({ consent: standing });
  assert.equal(result.candidate.modelProvider, 'openai');
  assert.deepEqual(result.authorization, { separation: 'different-provider', consentId: null });
});

test('a Run without a second provider is held until consent exists', async () => {
  const held = await select({ candidates: [opus, sonnet] });
  assert.deepEqual(held, { status: 'held', reason: 'no-second-provider', continueAvailable: true });

  const consented = await select({ candidates: [opus, sonnet], consent: standing });
  assert.equal(consented.candidate.model, 'Opus');
  assert.deepEqual(consented.authorization, { separation: 'different-model', consentId: 'c-standing' });
});

test('the same model is used only when no other model on the provider is eligible', async () => {
  const result = await select({ candidates: [sonnet], consent: standing });
  assert.equal(result.candidate.model, 'Sonnet');
  assert.equal(result.authorization.separation, 'isolated-session');
});

test('outage consent covers the interruption and not a missing provider', async () => {
  const down = { ...codex, executable: false, interrupted: true };
  const held = await select({ candidates: [down, opus] });
  assert.equal(held.reason, 'provider-outage');
  assert.equal((await select({ candidates: [down, opus], consent: outage })).status, 'selected');
  assert.equal((await select({ candidates: [opus], consent: outage })).status, 'held');
});

test('consent never bypasses the allowlist, confidentiality, billing or reviewer tier', async () => {
  const consented = { consent: standing };
  const refused = [
    { candidates: [opus], policy: { ...policy, permittedProviders: ['openai'] } },
    { candidates: [opus], policy: { ...policy, permittedProviders: [] } },
    { candidates: [opus], policy: { missing: true, confidential: true, permittedProviders: [] } },
    { candidates: [{ ...opus, free: true }], policy: { ...policy, confidential: true } },
    { candidates: [{ ...opus, billingPermitted: false }] },
    { candidates: [{ ...opus, paidApi: true, accountAlias: 'other' }] },
    { candidates: [sonnet], minimumTier: 'top' },
  ];
  for (const overrides of refused) {
    const result = await select({ ...consented, ...overrides });
    assert.equal(result.status, 'held', JSON.stringify(overrides));
    assert.equal(result.continueAvailable, false);
  }
});

test('policy sources combine to the strictest result and fail closed', async () => {
  const { combineModelPolicies, modelPolicyViolation } = await import('../dist/provider-policy.js');
  assert.deepEqual(combineModelPolicies([
    { confidential: false, permittedProviders: ['Anthropic', 'openai'] },
    { confidential: true, permittedProviders: ['anthropic'] },
  ]), { missing: false, confidential: true, permittedProviders: ['anthropic'] });
  assert.equal(combineModelPolicies([]).missing, true);
  assert.equal(combineModelPolicies([{ confidential: false }]).missing, true);
  assert.equal(combineModelPolicies([{ missing: true, confidential: true, permittedProviders: [] }, policy]).missing, true);
  assert.equal(combineModelPolicies([{ permittedProviders: ['openai'] }]).confidential, true);

  const call = { provider: 'openai', model: 'm', free: false };
  assert.equal(modelPolicyViolation(policy, call), null);
  assert.equal(modelPolicyViolation(combineModelPolicies([]), call).code, 'project-policy-missing');
  assert.equal(modelPolicyViolation({ ...policy, permittedProviders: [] }, call).code, 'provider-not-permitted');
  assert.equal(modelPolicyViolation({ ...policy, confidential: true }, { ...call, free: true }).code, 'confidential-free-model');
});

test('project separation with older held Runs explains the cancel and restart path without granting consent', async () => {
  const { describeReviewConsent } = await import('../dist/dashboard-agents-contract.js');
  const state = {
    projectKey: 'PILOT', policyMissing: false,
    reviewer: { status: 'selected', agent: 'codex', model: 'gpt-5.1-codex', separation: 'different-provider' },
    holds: [{ jiraKey: 'PILOT-7', run: 1 }], activeConsent: null, history: [],
  };
  const copy = describeReviewConsent(state);
  assert.match(copy.body, /pinned policy cannot be widened/);
  assert.match(copy.body, /cancel it and start a new Run/);
  assert.doesNotMatch(describeReviewConsent({ ...state, holds: [] }).body, /cancel it/);
});

test('granted interrupted account discovery retains outage classification but not executable access',async()=>{
  const {readReviewerCandidates}=await import('../dist/review-consent-store.js');
  const available={authentication:{status:'verified'},acp:{protocolVersion:1,modelSelection:'verified',availableModels:[{value:'Opus'}]}};
  const sample={sessionCreated:true,modelSelectionVerified:true};
  const rows=[
    {agent:'claude-code',model:'Opus',model_provider:'anthropic',tier:'top',default_rank:1,account_id:'a',account_alias:'claude',connection_state:'available',validation_status:'available',billing:{choice:'subscription'},capabilities:available,validation_sample:sample,health:'healthy'},
    {agent:'codex',model:'gpt-5.1-codex',model_provider:'openai',tier:'top',default_rank:1,account_id:'b',account_alias:'codex',connection_state:'unavailable',validation_status:'available',billing:{choice:'subscription'},capabilities:{},validation_sample:sample,health:'healthy'},
  ];
  const db={query:async(sql,params)=>{
    assert.deepEqual(params,['ALPHA']);
    assert.match(sql,/subscription_project_granted\(account\.account_id,\$1\)/);
    assert.match(sql,/account\.connection_state <> 'disconnected'/);
    return {rows};
  }};
  const candidates=await readReviewerCandidates(db,'ALPHA');
  const interrupted=candidates.find(candidate=>candidate.accountAlias==='codex');
  assert.equal(interrupted.interrupted,true);assert.equal(interrupted.executable,false);
  const held=await select({candidates});assert.equal(held.reason,'provider-outage');
  const continued=await select({candidates,consent:outage});assert.equal(continued.status,'selected');assert.equal(continued.candidate.modelProvider,'anthropic');
});
