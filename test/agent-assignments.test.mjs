import { subscriptionOwnerHeaders } from './fixtures/subscription-owner-auth.mjs';
import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const githubStubUrl = process.env.GITHUB_STUB_URL ?? 'http://127.0.0.1:3100';
const suffix = randomInt(100_000, 999_999_999);
const fixtures = {
  'claude-code': '/tmp/claude-agent-acp',
  codex: '/tmp/codex-acp',
};
const projectKey = `Z${suffix}`;
const fixtureAliasPattern = 'erwin-assignment-test-%';
const projectPolicy = { confidential: false, permittedProviders: ['anthropic', 'openai'] };
const actor = 'operator@example.test';
const approver = 'erwin-owner';
const terms = {
  confirmed: true,
  confirmedAt: '2026-12-15T00:00:00.000Z',
  reference: 'Operator verified subscription automation terms for this account',
};

async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(baseUrl + path, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: path.startsWith('/subscription-accounts') ? subscriptionOwnerHeaders(body!==undefined?{'content-type':'application/json'}:{}) : (body!==undefined?{'content-type':'application/json'}:{}),
    ...(body !== undefined && {body: JSON.stringify(body)}),
  });
  const result={status:response.status,body:await response.json()};
  if(path==='/subscription-accounts' && result.status===201){
    const grant=await request(`/subscription-accounts/${result.body.accountId}/grant`,{mode:'all-my-projects',projectKeys:[],expectedRevision:result.body.projectAccess.revision});
    assert.equal(grant.status,200);
  }
  return result;
}

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000,
  });
}

function psql(sql) {
  return compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc', sql).trim();
}

function copyFixture() {
  for (const target of Object.values(fixtures)) {
    compose('cp', 'test/fixtures/fake-acp-agent.mjs', `api:${target}`);
  }
}

function connectionPayload(provider, accountAlias, args = []) {
  return {
    provider,
    accountAlias,
    actor,
    command: fixtures[provider],
    args,
    workspace: '/tmp',
    configHome: `/tmp/erwin-assignments-${suffix}-${accountAlias.replace(/[^A-Za-z0-9]/g, '-')}`,
    billing: {
      choice: 'subscription',
      subscriptionAutomation: terms,
    },
  };
}

function pullRequest(number) {
  return {
    url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${number}`,
    number,
  };
}

function assignment(agent, model, accountAlias) {
  return { agent, model, accountAlias };
}

function fixtureAlias(name) {
  return `erwin-assignment-test-${name}-${suffix}@example.test`;
}

function issueCodes(result) {
  return result.body.validation.issues.map((issue) => issue.code);
}

async function waitForPins(jiraKey, run) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await request(`/runs/${jiraKey}/${run}/agent-assignments`);
    if (result.status === 200) return result;
    await delay(100);
  }
  return request(`/runs/${jiraKey}/${run}/agent-assignments`);
}

async function publishApprovalArtifact(change, pr) {
  assert.equal(typeof change.approvalArtifact?.path, 'string');
  assert.equal(typeof change.approvalArtifact?.content, 'string');
  const response = await fetch(`${githubStubUrl}/fixture/pulls/${pr.number}/files`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      path: change.approvalArtifact.path,
      content: change.approvalArtifact.content,
    }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 204);
}

async function activate(change, pr) {
  await publishApprovalArtifact(change, pr);
  return request(`/agent-assignment-changes/${change.versionId}/activate`, {
    actor,
    approvedBy: approver,
    approvedAt: '2026-12-15T12:00:00.000Z',
    pullRequest: pr,
  });
}

test('agent assignment defaults, validation, PR activation, inheritance and run pinning', async (t) => {
  copyFixture();
  const foreignAccounts = Number(psql(`SELECT count(*) FROM subscription_accounts WHERE account_alias NOT LIKE '${fixtureAliasPattern}' AND account_alias NOT LIKE 'test-bootstrap-%'`));
  const foreignActiveGlobal = Number(psql(`SELECT count(*) FROM agent_assignment_versions WHERE scope_type = 'global' AND status = 'active' AND assignments::text NOT LIKE '%erwin-assignment-test-%'`));
  if (foreignAccounts > 0 || foreignActiveGlobal > 0) {
    t.skip('requires an isolated assignment test database; refusing to alter operator subscription accounts');
    return;
  }
  t.after(() => {
    psql(`UPDATE agent_assignment_versions SET status = 'superseded', superseded_at = clock_timestamp() WHERE assignments::text LIKE '%erwin-assignment-test-%' AND status <> 'superseded'`);
    psql(`UPDATE subscription_accounts SET validation_status = 'unavailable' WHERE account_alias LIKE '${fixtureAliasPattern}'`);
    psql("UPDATE subscription_accounts SET validation_status = 'available' WHERE account_alias LIKE 'test-bootstrap-%'");
    execFileSync(process.execPath, ['test/fixtures/bootstrap-test-accounts.mjs'], { stdio: 'inherit' });
  });
  psql(`UPDATE subscription_accounts SET validation_status = 'unavailable' WHERE account_alias LIKE '${fixtureAliasPattern}' OR account_alias LIKE 'test-bootstrap-%'`);
  psql(`UPDATE agent_assignment_versions SET status = 'superseded', superseded_at = clock_timestamp() WHERE assignments::text LIKE '%erwin-assignment-test-%' AND status <> 'superseded'`);
  const claudeAlias = fixtureAlias('claude');
  const codexAlias = fixtureAlias('codex');

  const initial = await request(`/agent-assignments/effective?projectKey=${projectKey}`);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  assert.equal(initial.body.assignments.planner.agent, 'claude-code');
  assert.equal(initial.body.assignments.planner.model, 'Opus');
  assert.equal(initial.body.assignments.planner.source, 'default');
  assert.equal(initial.body.assignments.implementer.agent, 'claude-code');
  assert.equal(initial.body.assignments.implementer.model, 'Sonnet');
  assert.equal(initial.body.assignments.reviewer.agent, 'codex');
  assert.equal(initial.body.assignments.reviewer.model, 'gpt-5.1-codex');
  assert.equal(initial.body.assignments.reviewer.source, 'default');
  assert.ok(issueCodes(initial).includes('account-missing'));

  const initialDecisionTable = await request('/agent-assignment-decision-table');
  assert.equal(initialDecisionTable.status, 200, JSON.stringify(initialDecisionTable.body));
  assert.equal(initialDecisionTable.body.setupRequired, true);
  assert.equal(initialDecisionTable.body.setup.action, 'connect-subscription-accounts');
  assert.equal(initialDecisionTable.body.assignments.length, 0);
  assert.ok(initialDecisionTable.body.catalog.some((row) => row.decisionKey === 'planner-claude-opus'));
  assert.equal(initialDecisionTable.body.catalog.some((row) => row.decisionKey === 'implementer-codex-gpt-5-1'), false);
  assert.equal(initialDecisionTable.body.catalog.some((row) => row.role === 'reviewer' && row.agent !== 'codex'), false);

  const setupBlockedRunKey = `AGTSETUP-${suffix}`;
  const setupBlockedRun = await request('/simulated-runs', {
    jiraKey: setupBlockedRunKey,
    run: 1,
    task: {
      title: 'A Run cannot start before subscription setup',
      description: 'The assignment decision table has no executable connected accounts yet.',
      acceptanceCriteria: ['Dispatch is rejected before a workflow starts'],
    },
  });
  assert.equal(setupBlockedRun.status, 422, JSON.stringify(setupBlockedRun.body));
  assert.ok(setupBlockedRun.body.validation.issues.some((issue) => issue.code === 'account-missing'));
  assert.equal((await request(`/runs/${setupBlockedRunKey}/1/agent-assignments`)).status, 404);

  const models = await request('/agent-assignment-models');
  assert.equal(models.status, 200);
  assert.equal(models.body.models.find((model) => model.model === 'gpt-5.1-codex')?.evaluated, true);
  assert.equal(models.body.models.find((model) => model.model === 'DeepSeek V4.1 Flash Free')?.evaluated, false);

  const claude = await request('/subscription-accounts', connectionPayload('claude-code', claudeAlias));
  assert.equal(claude.status, 201, JSON.stringify(claude.body));
  assert.equal(claude.body.connectionState, 'available');
  const codex = await request('/subscription-accounts', connectionPayload('codex', codexAlias));
  assert.equal(codex.status, 201, JSON.stringify(codex.body));
  assert.equal(codex.body.connectionState, 'available');

  const connectedDecisionTable = await request('/agent-assignment-decision-table');
  assert.equal(connectedDecisionTable.status, 200);
  assert.equal(connectedDecisionTable.body.setupRequired, false, JSON.stringify(connectedDecisionTable.body));
  assert.ok(connectedDecisionTable.body.assignments.some((row) => row.role === 'planner'
    && row.agent === 'claude-code' && row.model === 'Opus' && row.accountAlias === claudeAlias));
  assert.ok(connectedDecisionTable.body.assignments.some((row) => row.role === 'reviewer'
    && row.agent === 'codex' && row.model === 'gpt-5.1-codex' && row.accountAlias === codexAlias));

  const connectedDefaults = await request(`/agent-assignments/effective?projectKey=${projectKey}`);
  assert.equal(connectedDefaults.status, 200);
  assert.equal(connectedDefaults.body.validation.status, 'valid', JSON.stringify(connectedDefaults.body.validation));
  assert.equal(connectedDefaults.body.assignments.planner.accountAlias, claudeAlias);
  assert.equal(connectedDefaults.body.assignments.implementer.accountAlias, claudeAlias);
  assert.equal(connectedDefaults.body.assignments.reviewer.accountAlias, codexAlias);

  const restrictedAlias = fixtureAlias('restricted');
  const restrictedAccount = await request('/subscription-accounts', connectionPayload('claude-code', restrictedAlias, ['restricted-models']));
  assert.equal(restrictedAccount.status, 201, JSON.stringify(restrictedAccount.body));
  assert.equal(restrictedAccount.body.connectionState, 'available');
  const shapedDecisionTable = await request('/agent-assignment-decision-table');
  assert.equal(shapedDecisionTable.status, 200);
  assert.ok(shapedDecisionTable.body.assignments.some((row) => row.accountAlias === restrictedAlias
    && row.role === 'implementer' && row.model === 'Sonnet'));
  assert.equal(shapedDecisionTable.body.assignments.some((row) => row.accountAlias === restrictedAlias
    && row.model === 'Opus'), false);
  assert.equal(shapedDecisionTable.body.assignments.some((row) => row.accountAlias === restrictedAlias
    && row.model === 'Haiku'), false);

  const globalPr = pullRequest(26_000 + (suffix % 1_000));
  const globalAssignments = {
    planner: assignment('claude-code', 'Opus', claudeAlias),
    implementer: assignment('claude-code', 'Sonnet', claudeAlias),
    reviewer: assignment('codex', 'gpt-5.1-codex', codexAlias),
  };
  const createdGlobal = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'global',
    assignments: globalAssignments,
    pullRequest: globalPr,
    summary: 'Seed Stage 1 role assignments',
  });
  assert.equal(createdGlobal.status, 201, JSON.stringify(createdGlobal.body));
  assert.equal(createdGlobal.body.status, 'pending-approval');
  assert.equal(createdGlobal.body.pullRequest.url, globalPr.url);
  assert.equal(JSON.stringify(createdGlobal.body).includes(claude.body.accountId), false);
  assert.equal(JSON.stringify(createdGlobal.body).includes(codex.body.accountId), false);

  const mismatchedPullRequest = await activate(createdGlobal.body, pullRequest(globalPr.number + 1));
  assert.equal(mismatchedPullRequest.status, 409);
  assert.equal(mismatchedPullRequest.body.code, 'pull-request-mismatch');

  const missingApproval = await request(`/agent-assignment-changes/${createdGlobal.body.versionId}/activate`, {
    actor,
    pullRequest: globalPr,
  });
  assert.equal(missingApproval.status, 400);

  await publishApprovalArtifact(createdGlobal.body, globalPr);
  const wrongApprover = await request(`/agent-assignment-changes/${createdGlobal.body.versionId}/activate`, {
    actor,
    approvedBy: 'not-the-reviewer',
    approvedAt: '2026-12-15T12:00:00.000Z',
    pullRequest: globalPr,
  });
  assert.equal(wrongApprover.status, 422, JSON.stringify(wrongApprover.body));
  assert.equal(wrongApprover.body.code, 'pull-request-approval-not-found');

  const activatedGlobal = await activate(createdGlobal.body, globalPr);
  assert.equal(activatedGlobal.status, 200, JSON.stringify(activatedGlobal.body));
  assert.equal(activatedGlobal.body.status, 'active');
  assert.equal(activatedGlobal.body.approval.approvedBy, approver);
  assert.equal(activatedGlobal.body.approval.pullRequest.url, globalPr.url);
  assert.equal(activatedGlobal.body.approval.pullRequest.verification.reviewerLogin, approver);
  assert.equal(activatedGlobal.body.approval.pullRequest.verification.headSha, `fixture-head-${globalPr.number}`);

  psql(`UPDATE subscription_accounts SET validation_status = 'unavailable' WHERE account_alias = '${claudeAlias}'`);
  const invalidActiveRetry = await activate(createdGlobal.body, globalPr);
  assert.equal(invalidActiveRetry.status, 422, JSON.stringify(invalidActiveRetry.body));
  assert.ok(invalidActiveRetry.body.validation.issues.some((issue) => issue.code === 'account-unavailable'));
  psql(`UPDATE subscription_accounts SET validation_status = 'available' WHERE account_alias = '${claudeAlias}'`);

  const effectiveGlobal = await request(`/agent-assignments/effective?projectKey=${projectKey}`);
  assert.equal(effectiveGlobal.status, 200);
  assert.equal(effectiveGlobal.body.validation.status, 'valid', JSON.stringify(effectiveGlobal.body.validation));
  assert.equal(effectiveGlobal.body.assignments.planner.source, 'global');
  assert.equal(effectiveGlobal.body.assignments.implementer.sourceVersionId, createdGlobal.body.versionId);
  assert.equal(effectiveGlobal.body.assignments.implementer.accountAlias, claudeAlias);
  assert.equal(effectiveGlobal.body.assignments.reviewer.accountAlias, codexAlias);

  const sameProviderReviewer = await request('/agent-assignments/preview', {
    projectKey,
    overrides: {
      reviewer: assignment('claude-code', 'Sonnet', claudeAlias),
    },
  });
  assert.equal(sameProviderReviewer.status, 200, JSON.stringify(sameProviderReviewer.body));
  assert.ok(issueCodes(sameProviderReviewer).includes('reviewer-provider-not-independent'));

  const fallbackReviewer = await request('/agent-assignments/preview', {
    projectKey,
    implementerActualProvider: 'anthropic',
    overrides: {
      reviewer: assignment('claude-code', 'Sonnet', claudeAlias),
    },
  });
  assert.equal(fallbackReviewer.status, 200);
  assert.ok(issueCodes(fallbackReviewer).includes('reviewer-provider-not-independent'));

  const restricted = await request('/agent-assignments/preview', {
    projectKey,
    project: { confidential: true, permittedProviders: ['anthropic'] },
    overrides: {
      planner: assignment('claude-code', 'Haiku', claudeAlias),
      implementer: assignment('claude-code', 'DeepSeek V4.1 Flash Free', claudeAlias),
    },
  });
  assert.equal(restricted.status, 200, JSON.stringify(restricted.body));
  const restrictedCodes = issueCodes(restricted);
  assert.ok(restrictedCodes.includes('provider-not-permitted'));
  assert.ok(restrictedCodes.includes('confidential-free-model'));
  assert.ok(restrictedCodes.includes('role-tier-not-permitted'));

  const unevaluated = await request('/agent-assignments/preview', {
    projectKey,
    overrides: {
      implementer: assignment('claude-code', 'Unevaluated Model', claudeAlias),
    },
  });
  assert.equal(unevaluated.status, 200);
  assert.ok(issueCodes(unevaluated).includes('model-not-evaluated'));

  const unverifiedAlias = fixtureAlias('unverified');
  const unverified = await request('/subscription-accounts', {
    ...connectionPayload('claude-code', unverifiedAlias),
    billing: { choice: 'subscription' },
  });
  assert.equal(unverified.status, 201, JSON.stringify(unverified.body));
  assert.equal(unverified.body.connectionState, 'unavailable');
  const unsupported = await request('/agent-assignments/preview', {
    projectKey,
    overrides: {
      implementer: assignment('claude-code', 'Sonnet', unverifiedAlias),
    },
  });
  assert.equal(unsupported.status, 200);
  assert.ok(issueCodes(unsupported).includes('account-unavailable'));

  const outsideDecisionTable = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'global',
    assignments: {
      ...globalAssignments,
      reviewer: assignment('claude-code', 'Haiku', claudeAlias),
    },
    pullRequest: pullRequest(26_400 + (suffix % 1_000)),
    summary: 'Reject an assignment absent from the executable decision table',
  });
  assert.equal(outsideDecisionTable.status, 422, JSON.stringify(outsideDecisionTable.body));
  assert.ok(outsideDecisionTable.body.validation.issues.some((issue) => issue.code === 'assignment-not-in-decision-table'));

  const invalidPr = pullRequest(26_500 + (suffix % 1_000));
  const invalidReviewerChange = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'global',
    assignments: {
      ...globalAssignments,
      reviewer: assignment('claude-code', 'Sonnet', claudeAlias),
    },
    pullRequest: invalidPr,
    summary: 'Invalid same-provider reviewer check',
  });
  assert.equal(invalidReviewerChange.status, 422, JSON.stringify(invalidReviewerChange.body));
  assert.ok(invalidReviewerChange.body.validation.issues.some((issue) => issue.code === 'reviewer-provider-not-independent'));

  const restrictedProjectPr = pullRequest(26_800 + (suffix % 1_000));
  const restrictedProjectChange = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'project',
    projectKey,
    project: { confidential: false, permittedProviders: ['anthropic'] },
    assignments: {
      reviewer: assignment('codex', 'gpt-5.1-codex', codexAlias),
    },
    pullRequest: restrictedProjectPr,
    summary: 'Invalid project provider allowlist check',
  });
  assert.equal(restrictedProjectChange.status, 422, JSON.stringify(restrictedProjectChange.body));
  assert.ok(restrictedProjectChange.body.validation.issues.some((issue) => issue.code === 'provider-not-permitted'));

  const projectPr = pullRequest(27_000 + (suffix % 1_000));
  const projectOverride = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'project',
    projectKey,
    project: projectPolicy,
    assignments: {
      implementer: assignment('claude-code', 'Opus', claudeAlias),
      reviewer: assignment('codex', 'gpt-5.1-codex', codexAlias),
    },
    pullRequest: projectPr,
    summary: 'Use project-specific implementation and review agents',
  });
  assert.equal(projectOverride.status, 201, JSON.stringify(projectOverride.body));
  const activatedProject = await activate(projectOverride.body, projectPr);
  assert.equal(activatedProject.status, 200, JSON.stringify(activatedProject.body));

  const projectEffective = await request(`/agent-assignments/effective?projectKey=${projectKey}`);
  assert.equal(projectEffective.status, 200);
  assert.equal(projectEffective.body.assignments.implementer.source, 'project');
  assert.equal(projectEffective.body.assignments.implementer.sourceVersionId, projectOverride.body.versionId);
  assert.equal(projectEffective.body.assignments.implementer.agent, 'claude-code');
  assert.equal(projectEffective.body.assignments.implementer.model, 'Opus');
  assert.equal(projectEffective.body.assignments.planner.source, 'global');
  assert.equal(projectEffective.body.assignments.reviewer.source, 'project');

  const firstRunKey = `${projectKey}-${suffix}`;
  const firstRun = await request('/simulated-runs', {
    jiraKey: firstRunKey,
    run: 1,
    task: {
      title: 'Prepare a synthetic assignment pinning check',
      description: 'Verify that approved project assignments pin to a new Run.',
      acceptanceCriteria: ['The Run keeps its pinned assignment after routing changes'],
      workType: 'standard-feature',
      affectedPaths: ['src/feature.ts'],
      project: { confidential: false, permittedProviders: ['anthropic', 'openai'] },
    },
    plan: { subtasks: [{ id: 's1', files: ['src/feature.ts'] }] },
  });
  assert.equal(firstRun.status, 202, JSON.stringify(firstRun.body));
  const firstPins = await waitForPins(firstRunKey, 1);
  assert.equal(firstPins.status, 200, JSON.stringify(firstPins.body));
  assert.equal(firstPins.body.assignments.implementer.agent, 'claude-code');
  assert.equal(firstPins.body.assignments.implementer.model, 'Opus');
  assert.equal(firstPins.body.assignments.implementer.source, 'project');
  assert.equal(firstPins.body.assignments.implementer.accountAlias, claudeAlias);
  for (const role of ['planner', 'implementer', 'reviewer']) assert.equal(firstPins.body.assignments[role].roleContractVersion, '1.0.0');
  assert.equal(psql(`SELECT count(*) FROM run_subscription_account_references WHERE jira_key = '${firstRunKey}' AND run = 1`), '3');

  const projectRoutingPr = pullRequest(27_800 + (suffix % 1_000));
  const projectRoutingChange = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'project',
    projectKey,
    project: projectPolicy,
    assignments: {
      implementer: assignment('claude-code', 'Haiku', claudeAlias),
    },
    pullRequest: projectRoutingPr,
    summary: 'Return review to inheritance and use a cheaper implementation model',
  });
  assert.equal(projectRoutingChange.status, 201, JSON.stringify(projectRoutingChange.body));
  const activatedProjectRouting = await activate(projectRoutingChange.body, projectRoutingPr);
  assert.equal(activatedProjectRouting.status, 200, JSON.stringify(activatedProjectRouting.body));
  const projectRoutingEffective = await request(`/agent-assignments/effective?projectKey=${projectKey}`);
  assert.equal(projectRoutingEffective.body.assignments.reviewer.source, 'global');

  const inheritPr = pullRequest(28_000 + (suffix % 1_000));
  const inheritOverride = await request('/agent-assignment-changes', {
    actor,
    scopeType: 'project',
    projectKey,
    project: projectPolicy,
    assignments: { implementer: null },
    pullRequest: inheritPr,
    summary: 'Return the project to global inheritance',
  });
  assert.equal(inheritOverride.status, 201, JSON.stringify(inheritOverride.body));
  const activatedInherit = await activate(inheritOverride.body, inheritPr);
  assert.equal(activatedInherit.status, 200, JSON.stringify(activatedInherit.body));

  const inherited = await request(`/agent-assignments/effective?projectKey=${projectKey}`);
  assert.equal(inherited.status, 200);
  assert.equal(inherited.body.assignments.implementer.source, 'global');
  assert.equal(inherited.body.assignments.implementer.model, 'Sonnet');

  const secondRun = await request('/simulated-runs', {
    jiraKey: firstRunKey,
    run: 2,
    task: {
      title: 'Prepare a second synthetic assignment pinning check',
      description: 'Verify that only new Runs receive the newly active assignment.',
      acceptanceCriteria: ['The first Run keeps its pinned assignment'],
      workType: 'standard-feature',
      affectedPaths: ['src/feature.ts'],
      project: { confidential: false, permittedProviders: ['anthropic', 'openai'] },
    },
    plan: { subtasks: [{ id: 's1', files: ['src/feature.ts'] }] },
  });
  assert.equal(secondRun.status, 202, JSON.stringify(secondRun.body));
  const firstPinsAfter = await waitForPins(firstRunKey, 1);
  assert.equal(firstPinsAfter.status, 200);
  assert.equal(firstPinsAfter.body.assignments.implementer.model, 'Opus');
  assert.equal(firstPinsAfter.body.assignments.implementer.source, 'project');
  assert.equal(firstPinsAfter.body.assignments.implementer.roleContractVersion, '1.0.0');
  const secondPins = await waitForPins(firstRunKey, 2);
  assert.equal(secondPins.status, 200, JSON.stringify(secondPins.body));
  assert.equal(secondPins.body.assignments.implementer.model, 'Sonnet');
  assert.equal(secondPins.body.assignments.implementer.source, 'global');
  assert.equal(secondPins.body.assignments.implementer.sourceVersionId, createdGlobal.body.versionId);
  assert.equal(secondPins.body.assignments.implementer.roleContractVersion, '1.0.0');

  const changes = await request(`/agent-assignment-changes?projectKey=${projectKey}`);
  assert.equal(changes.status, 200);
  assert.ok(changes.body.changes.some((change) => change.status === 'active' && change.pullRequest.url === inheritPr.url));
});
