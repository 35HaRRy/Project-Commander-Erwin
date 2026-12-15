import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(1, 1_000_000_000);
const fixture = '/tmp/fake-acp-agent.mjs';
const terms = {
  confirmed: true,
  confirmedAt: '2026-12-15T00:00:00.000Z',
  reference: 'Operator verified subscription automation terms for this account',
};

async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(baseUrl + path, {
    method,
    signal: AbortSignal.timeout(10_000),
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000,
  });
}

function copyFixture() {
  compose('cp', 'test/fixtures/fake-acp-agent.mjs', 'api:/tmp/fake-acp-agent.mjs');
}

function psql(sql) {
  return compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc', sql).trim();
}

function connectionPayload(accountAlias, overrides = {}) {
  return {
    provider: 'claude-code',
    accountAlias,
    command: 'node',
    args: [fixture],
    workspace: '/tmp',
    billing: {
      choice: 'subscription',
      subscriptionAutomation: terms,
    },
    ...overrides,
  };
}

function assertPublicAccount(account) {
  assert.equal(typeof account.accountId, 'string');
  assert.equal(typeof account.provider, 'string');
  assert.equal(typeof account.accountAlias, 'string');
  assert.equal(typeof account.connectionState, 'string');
  assert.ok(account.capabilities);
  assert.ok(account.validation);
  assert.ok(Array.isArray(account.runReferences));
  assert.equal('connectionConfig' in account, false);
  assert.equal('command' in account, false);
  assert.equal('args' in account, false);
  assert.equal('workspace' in account, false);
  const serialized = JSON.stringify(account);
  assert.doesNotMatch(serialized, /fake-acp-agent@fixture\.example|OPENAI_API_KEY|ANTHROPIC_API_KEY|fixture-openai-secret|fixture-anthropic-secret/);
}

test('connect, test, disconnect, reconnect, referenced removal and same-provider second account', async () => {
  copyFixture();
  const alias = `operator-${suffix}@example.test`;
  const created = await request('/subscription-accounts', connectionPayload(alias));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const account = created.body;
  assertPublicAccount(account);
  assert.equal(account.provider, 'claude-code');
  assert.equal(account.accountAlias, alias);
  assert.equal(account.connectionState, 'available');
  assert.equal(account.validation.status, 'available');
  assert.equal(account.capabilities.authentication.status, 'verified');
  assert.equal(account.capabilities.authentication.state, 'authenticated');
  assert.equal(account.capabilities.subscriptionAutomation.status, 'operator-attested');
  assert.equal(account.capabilities.quota.status, 'unsupported');
  assert.match(account.capabilities.quota.detail, /does not expose provider account quota/i);
  assert.equal(account.capabilities.sessionUsage.status, 'supported');
  assert.deepEqual(account.validation.unavailableReasons, []);
  assert.equal(psql(`SELECT count(*) FROM subscription_account_validations WHERE account_id = '${account.accountId}'`), '1');
  assert.equal(psql(`SELECT count(*) FROM subscription_account_validations WHERE account_id = '${account.accountId}' AND report ? 'log'`), '0');

  const tested = await request(`/subscription-accounts/${account.accountId}/test`, {});
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(tested.body.accountId, account.accountId);
  assert.equal(tested.body.connectionState, 'available');
  assert.notEqual(tested.body.validation.validationId, account.validation.validationId);

  const disconnected = await request(`/subscription-accounts/${account.accountId}/disconnect`, {
    actor: 'operator@example.test',
    reason: 'lifecycle test',
  });
  assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));
  assert.equal(disconnected.body.connectionState, 'disconnected');
  assert.ok(Number.isFinite(Date.parse(disconnected.body.disconnectedAt)));

  const testDisconnected = await request(`/subscription-accounts/${account.accountId}/test`, {});
  assert.equal(testDisconnected.status, 409);

  const reconnected = await request('/subscription-accounts', connectionPayload(alias));
  assert.equal(reconnected.status, 201, JSON.stringify(reconnected.body));
  assert.equal(reconnected.body.accountId, account.accountId);
  assert.equal(reconnected.body.connectionState, 'available');
  assert.equal(reconnected.body.disconnectedAt, null);

  psql(`INSERT INTO run_pinned_versions
    (jira_key, run, workflow_id, execution_id, rules_version, skills_version, prompts_version, routing_version, bundle_sha256, pinned_bundle)
    VALUES ('SUBREF-${suffix}', 1, 'lead/SUBREF-${suffix}/1', '00000000-0000-4000-8000-000000000001',
      'test-rules', 'test-skills', 'test-prompts', 'test-routing',
      '0000000000000000000000000000000000000000000000000000000000000000', '{}'::jsonb)`);
  psql(`INSERT INTO run_subscription_account_references (jira_key, run, role, account_id)
    VALUES ('SUBREF-${suffix}', 1, 'implementer', '${account.accountId}')`);
  const removed = await request(`/subscription-accounts/${account.accountId}`, undefined, 'DELETE');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.status, 'disconnected');
  assert.equal(removed.body.removal, 'retained-for-run-history');
  assert.equal(removed.body.account.connectionState, 'disconnected');
  assert.deepEqual(removed.body.account.runReferences.map(({ jiraKey, run, role }) => [jiraKey, run, role]), [
    [`SUBREF-${suffix}`, 1, 'implementer'],
  ]);
  assert.equal(psql(`SELECT count(*) FROM run_subscription_account_references WHERE account_id = '${account.accountId}'`), '1');

  const secondAlias = `second-${suffix}@example.test`;
  const second = await request('/subscription-accounts', connectionPayload(secondAlias));
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.notEqual(second.body.accountId, account.accountId);
  assert.equal(second.body.provider, account.provider);
  assert.equal(second.body.connectionState, 'available');

  const listed = await request('/subscription-accounts?includeDisconnected=true');
  assert.equal(listed.status, 200);
  const byId = new Map(listed.body.accounts.map((item) => [item.accountId, item]));
  assert.equal(byId.get(account.accountId).connectionState, 'disconnected');
  assert.equal(byId.get(second.body.accountId).connectionState, 'available');
});

test('reports unsupported plan terms, authentication failure, quota visibility and paid API opt-in requirement', async () => {
  copyFixture();

  const noTerms = await request('/subscription-accounts', connectionPayload(`terms-${suffix}@example.test`, {
    billing: { choice: 'subscription' },
  }));
  assert.equal(noTerms.status, 201, JSON.stringify(noTerms.body));
  assert.equal(noTerms.body.connectionState, 'unavailable');
  assert.equal(noTerms.body.capabilities.subscriptionAutomation.status, 'unverified');
  assert.match(noTerms.body.capabilities.subscriptionAutomation.detail, /terms/i);
  assert.ok(noTerms.body.validation.unavailableReasons.some(({ code }) => code === 'subscription-terms-unverified'));
  assert.equal(noTerms.body.capabilities.quota.status, 'unsupported');

  const authFailure = await request('/subscription-accounts', connectionPayload(`auth-${suffix}@example.test`, {
    args: [fixture, 'auth-required'],
  }));
  assert.equal(authFailure.status, 201, JSON.stringify(authFailure.body));
  assert.equal(authFailure.body.connectionState, 'unavailable');
  assert.equal(authFailure.body.capabilities.authentication.status, 'unverified');
  assert.ok(authFailure.body.validation.unavailableReasons.some(({ code }) => code === 'authentication-unverified'));
  assert.equal(authFailure.body.capabilities.quota.status, 'unsupported');
  assert.doesNotMatch(JSON.stringify(authFailure.body), /auth_required/);

  const paidWithoutChoice = await request('/subscription-accounts', connectionPayload(`paid-${suffix}@example.test`, {
    provider: 'codex',
    billing: { choice: 'paid-api' },
  }));
  assert.equal(paidWithoutChoice.status, 201, JSON.stringify(paidWithoutChoice.body));
  assert.equal(paidWithoutChoice.body.connectionState, 'unavailable');
  assert.equal(paidWithoutChoice.body.billing.choice, 'paid-api');
  assert.equal(paidWithoutChoice.body.billing.paidApiOptIn, false);
  assert.ok(paidWithoutChoice.body.validation.unavailableReasons.some(({ code }) => code === 'paid-api-opt-in-required'));
});

test('provider-managed sign-in and sign-out revalidate and disconnect the linked account', async () => {
  copyFixture();
  const statePath = `/tmp/fake-acp-auth-${suffix}`;
  const alias = `signin-${suffix}@example.test`;
  const created = await request('/subscription-accounts', connectionPayload(alias, {
    args: [fixture, 'auth-required', statePath],
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.connectionState, 'unavailable');
  assert.ok(created.body.validation.unavailableReasons.some(({ code }) => code === 'authentication-unverified'));
  assert.ok(created.body.capabilities.authentication.methods.some(({ id, type }) => id === 'agent-login' && type === 'agent'));
  assert.equal(created.body.capabilities.authentication.logout, 'supported');

  const noBodyResponse = await fetch(`${baseUrl}/subscription-accounts/${created.body.accountId}/sign-in`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
  });
  const signedIn = { status: noBodyResponse.status, body: await noBodyResponse.json() };
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.equal(signedIn.body.providerAuthentication.status, 'completed');
  assert.equal(signedIn.body.account.connectionState, 'available');
  assert.equal(signedIn.body.account.capabilities.authentication.status, 'verified');

  const signedOut = await request(`/subscription-accounts/${created.body.accountId}/sign-out`, {
    actor: 'operator@example.test',
  });
  assert.equal(signedOut.status, 200, JSON.stringify(signedOut.body));
  assert.equal(signedOut.body.providerSignOut.status, 'completed');
  assert.equal(signedOut.body.account.connectionState, 'disconnected');
});


test('a validation already in flight cannot reconnect a disconnected account', async () => {
  copyFixture();
  const progressPath = `/tmp/fake-acp-slow-${suffix}`;
  const alias = `slow-${suffix}@example.test`;
  const created = await request('/subscription-accounts', connectionPayload(alias, {
    args: [fixture, 'slow-validation', '/dev/null', progressPath],
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.connectionState, 'available');
  compose('exec', '-T', 'api', 'rm', '-f', progressPath);

  const pendingValidation = fetch(`${baseUrl}/subscription-accounts/${created.body.accountId}/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  let promptStarted = false;
  for (let attempt = 0; attempt < 50 && !promptStarted; attempt += 1) {
    try {
      compose('exec', '-T', 'api', 'test', '-f', progressPath);
      promptStarted = true;
    } catch {
      await delay(100);
    }
  }
  assert.equal(promptStarted, true, 'slow validation did not reach the sample prompt');

  const disconnected = await request(`/subscription-accounts/${created.body.accountId}/disconnect`, {
    actor: 'operator@example.test',
    reason: 'race test',
  });
  assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));
  const response = await pendingValidation;
  const tested = { status: response.status, body: await response.json() };
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(tested.body.connectionState, 'disconnected');
  assert.equal(tested.body.validation.status, 'available');
});

test('rejects credential-shaped connection configuration without storing it', async () => {
  const secret = 'sk-testsecret123456789';
  const response = await request('/subscription-accounts', connectionPayload(`secret-${suffix}@example.test`, {
    args: [fixture, `--api-key=${secret}`],
  }));
  assert.equal(response.status, 400);
  assert.doesNotMatch(JSON.stringify(response.body), new RegExp(secret));
});
