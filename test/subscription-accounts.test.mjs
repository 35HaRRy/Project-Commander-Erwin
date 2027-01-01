import { subscriptionOwnerHeaders } from './fixtures/subscription-owner-auth.mjs';
import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(1, 1_000_000_000);
const fixture = '/tmp/claude-agent-acp';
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
  return { status: response.status, body: await response.json() };
}

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000,
  });
}

function copyFixture() {
  compose('cp', 'test/fixtures/fake-acp-agent.mjs', `api:${fixture}`);
}

function psql(sql) {
  return compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc', sql).trim();
}

async function waitForProgress(path) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      compose('exec', '-T', 'api', 'test', '-f', path);
      return;
    } catch {
      await delay(100);
    }
  }
  assert.fail('slow validation did not reach the sample prompt');
}

function connectionPayload(accountAlias, overrides = {}) {
  return {
    provider: 'claude-code',
    accountAlias,
    actor: 'operator@example.test',
    command: fixture,
    args: [],
    workspace: '/tmp',
    configHome: `/tmp/erwin-acp-${accountAlias.replace(/[^A-Za-z0-9]/g, '-')}`,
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
  assert.equal(psql(`SELECT count(*) FROM control_actions WHERE action = 'subscription-connect' AND actor = 'subscription-test-fixture-owner@example.test' AND detail->>'accountId' = '${account.accountId}'`), '1');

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
  const removed = await request(`/subscription-accounts/${account.accountId}?actor=operator%40example.test&reason=lifecycle-test`, undefined, 'DELETE');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.status, 'disconnected');
  assert.equal(removed.body.removal, 'retained-for-run-history');
  assert.equal(removed.body.account.connectionState, 'disconnected');
  assert.deepEqual(removed.body.account.runReferences.map(({ jiraKey, run, role }) => [jiraKey, run, role]), [
    [`SUBREF-${suffix}`, 1, 'implementer'],
  ]);
  assert.equal(psql(`SELECT count(*) FROM run_subscription_account_references WHERE account_id = '${account.accountId}'`), '1');
  assert.equal(psql(`SELECT count(*) FROM control_actions WHERE action = 'subscription-remove' AND detail->>'accountId' = '${account.accountId}' AND detail->>'outcome' = 'retained-for-run-history'`), '1');

  const reusedDisconnectedStore = await request('/subscription-accounts', connectionPayload(`reuse-${suffix}@example.test`, {
    configHome: `/tmp/erwin-acp-${alias.replace(/[^A-Za-z0-9]/g, '-')}`,
  }));
  assert.equal(reusedDisconnectedStore.status, 409, JSON.stringify(reusedDisconnectedStore.body));
  assert.equal(reusedDisconnectedStore.body.code, 'credential-store-not-isolated');

  const secondAlias = `second-${suffix}@example.test`;
  const second = await request('/subscription-accounts', connectionPayload(secondAlias));
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.notEqual(second.body.accountId, account.accountId);
  assert.equal(second.body.provider, account.provider);
  assert.equal(second.body.connectionState, 'available');
  assert.notEqual(second.body.capabilities.acp.agentInfo.name, reconnected.body.capabilities.acp.agentInfo.name);

  const sharedStore = await request('/subscription-accounts', connectionPayload(`shared-${suffix}@example.test`, {
    configHome: `/tmp/erwin-acp-${secondAlias.replace(/[^A-Za-z0-9]/g, '-')}/`,
  }));
  assert.equal(sharedStore.status, 409, JSON.stringify(sharedStore.body));
  assert.equal(sharedStore.body.code, 'credential-store-not-isolated');

  const listed = await request('/subscription-accounts?includeDisconnected=true');
  assert.equal(listed.status, 200);
  const byId = new Map(listed.body.accounts.map((item) => [item.accountId, item]));
  assert.equal(byId.get(account.accountId).connectionState, 'disconnected');
  assert.equal(byId.get(second.body.accountId).connectionState, 'available');
});

test('provider validation receives only the nonsecret environment allowlist', async () => {
  copyFixture();
  const probe = await request('/subscription-accounts', connectionPayload(`env-probe-${suffix}@example.test`, {
    args: ['env-probe'],
  }));
  assert.equal(probe.status, 201, JSON.stringify(probe.body));
  assert.equal(probe.body.connectionState, 'available');
  assert.match(probe.body.capabilities.acp.agentInfo.title, /database-url-hidden/);
  assert.match(probe.body.capabilities.acp.agentInfo.title, /anthropic-key-hidden/);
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
    args: ['auth-required'],
  }));
  assert.equal(authFailure.status, 201, JSON.stringify(authFailure.body));
  assert.equal(authFailure.body.connectionState, 'unavailable');
  assert.equal(authFailure.body.capabilities.authentication.status, 'unverified');
  assert.ok(authFailure.body.validation.unavailableReasons.some(({ code }) => code === 'authentication-unverified'));
  assert.equal(authFailure.body.capabilities.quota.status, 'unsupported');
  assert.doesNotMatch(JSON.stringify(authFailure.body), /auth_required/);

  const paidWithoutChoice = await request('/subscription-accounts', connectionPayload(`paid-${suffix}@example.test`, {
    provider: 'codex',
    command: 'codex-acp',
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
    args: ['auth-required', statePath],
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.connectionState, 'unavailable');
  assert.ok(created.body.validation.unavailableReasons.some(({ code }) => code === 'authentication-unverified'));
  assert.ok(created.body.capabilities.authentication.methods.some(({ id, type }) => id === 'agent-login' && type === 'agent'));
  assert.equal(created.body.capabilities.authentication.logout, 'supported');

  const noBodyResponse = await fetch(`${baseUrl}/subscription-accounts/${created.body.accountId}/sign-in`, {
    method:'POST',signal:AbortSignal.timeout(10_000),headers:subscriptionOwnerHeaders(),
  });
  assert.equal(noBodyResponse.status, 400);

  const signedIn = await request(`/subscription-accounts/${created.body.accountId}/sign-in`, {
    actor: 'operator@example.test',
  });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.equal(signedIn.body.providerAuthentication.status, 'completed');
  assert.equal(signedIn.body.account.connectionState, 'available');
  assert.equal(signedIn.body.account.capabilities.authentication.status, 'verified');
  assert.equal(psql(`SELECT count(*) FROM control_actions WHERE action = 'subscription-sign-in' AND detail->>'accountId' = '${created.body.accountId}'`), '1');

  const signedOut = await request(`/subscription-accounts/${created.body.accountId}/sign-out`, {
    actor: 'operator@example.test',
  });
  assert.equal(signedOut.status, 200, JSON.stringify(signedOut.body));
  assert.equal(signedOut.body.providerSignOut.status, 'completed');
  assert.equal(signedOut.body.account.connectionState, 'disconnected');
  assert.equal(psql(`SELECT count(*) FROM control_actions WHERE action = 'subscription-sign-out' AND detail->>'accountId' = '${created.body.accountId}'`), '1');
});


test('a validation already in flight cannot reconnect a disconnected account', async () => {
  copyFixture();
  const progressPath = `/tmp/fake-acp-slow-${suffix}`;
  const alias = `slow-${suffix}@example.test`;
  const created = await request('/subscription-accounts', connectionPayload(alias, {
    args: ['slow-validation', '/dev/null', progressPath],
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.connectionState, 'available');
  compose('exec', '-T', 'api', 'rm', '-f', progressPath);

  const pendingValidation = fetch(`${baseUrl}/subscription-accounts/${created.body.accountId}/test`, {
    method: 'POST',
    headers: subscriptionOwnerHeaders({'content-type':'application/json'}),
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  await waitForProgress(progressPath);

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

test('disconnect during a pending reconnect remains effective', async () => {
  copyFixture();
  const progressPath = `/tmp/fake-acp-connect-${suffix}`;
  const alias = `connect-race-${suffix}@example.test`;
  const created = await request('/subscription-accounts', connectionPayload(alias));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  compose('exec', '-T', 'api', 'rm', '-f', progressPath);

  const pendingConnect = fetch(`${baseUrl}/subscription-accounts`, {
    method: 'POST',
    headers: subscriptionOwnerHeaders({'content-type':'application/json'}),
    body: JSON.stringify(connectionPayload(alias, {
      args: ['slow-validation', '/dev/null', progressPath],
    })),
    signal: AbortSignal.timeout(10_000),
  });
  await waitForProgress(progressPath);
  const disconnected = await request(`/subscription-accounts/${created.body.accountId}/disconnect`, {
    actor: 'operator@example.test',
    reason: 'connect race test',
  });
  assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));
  const response = await pendingConnect;
  const reconnected = { status: response.status, body: await response.json() };
  assert.equal(reconnected.status, 201, JSON.stringify(reconnected.body));
  assert.equal(reconnected.body.connectionState, 'disconnected');
});

test('a pending test does not block reconnect after disconnect', async () => {
  copyFixture();
  const progressPath = `/tmp/fake-acp-pending-${suffix}`;
  const alias = `pending-${suffix}@example.test`;
  const payload = connectionPayload(alias, {
    args: ['slow-validation', '/dev/null', progressPath],
  });
  const created = await request('/subscription-accounts', payload);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  compose('exec', '-T', 'api', 'rm', '-f', progressPath);

  const pendingTest = fetch(`${baseUrl}/subscription-accounts/${created.body.accountId}/test`, {
    method: 'POST',
    headers: subscriptionOwnerHeaders({'content-type':'application/json'}),
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  await waitForProgress(progressPath);
  const disconnected = await request(`/subscription-accounts/${created.body.accountId}/disconnect`, {
    actor: 'operator@example.test',
    reason: 'pending test reconnect race',
  });
  assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));

  const pendingConnect = fetch(`${baseUrl}/subscription-accounts`, {
    method: 'POST',
    headers: subscriptionOwnerHeaders({'content-type':'application/json'}),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const testResponse = await pendingTest;
  const tested = { status: testResponse.status, body: await testResponse.json() };
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  const connectResponse = await pendingConnect;
  const reconnected = { status: connectResponse.status, body: await connectResponse.json() };
  assert.equal(reconnected.status, 201, JSON.stringify(reconnected.body));
  assert.equal(reconnected.body.connectionState, 'available');
});

test('stale validation evidence does not overwrite replacement settings', async () => {
  copyFixture();
  const progressPath = `/tmp/fake-acp-stale-${suffix}`;
  const alias = `stale-${suffix}@example.test`;
  const created = await request('/subscription-accounts', connectionPayload(alias, {
    args: ['slow-validation', '/dev/null', progressPath],
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.connectionState, 'available');
  compose('exec', '-T', 'api', 'rm', '-f', progressPath);

  const pendingTest = fetch(`${baseUrl}/subscription-accounts/${created.body.accountId}/test`, {
    method: 'POST',
    headers: subscriptionOwnerHeaders({'content-type':'application/json'}),
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  await waitForProgress(progressPath);
  const replacement = await request('/subscription-accounts', connectionPayload(alias, {
    args: ['auth-required'],
  }));
  assert.equal(replacement.status, 201, JSON.stringify(replacement.body));
  assert.equal(replacement.body.connectionState, 'unavailable');
  assert.equal(replacement.body.validation.status, 'unavailable');

  const response = await pendingTest;
  const stale = { status: response.status, body: await response.json() };
  assert.equal(stale.status, 200, JSON.stringify(stale.body));
  assert.equal(stale.body.validation.status, 'unavailable');
  assert.equal(stale.body.validation.validationId, replacement.body.validation.validationId);
  assert.equal(stale.body.capabilities.authentication.status, 'unverified');
});

test('rejects credential-shaped connection configuration without storing it', async () => {
  const arbitrary = await request('/subscription-accounts', connectionPayload(`arbitrary-${suffix}@example.test`, {
    command: 'node',
  }));
  assert.equal(arbitrary.status, 400);
  assert.equal(arbitrary.body.code, 'provider-command-rejected');

  const secret = 'sk-' + randomBytes(18).toString('hex');
  const inline = await request('/subscription-accounts', connectionPayload(`secret-${suffix}@example.test`, {
    args: [`--api-key=${secret}`],
  }));
  assert.equal(inline.status, 400);
  assert.doesNotMatch(JSON.stringify(inline.body), new RegExp(secret));

  const split = await request('/subscription-accounts', connectionPayload(`split-secret-${suffix}@example.test`, {
    args: ['--auth-token', 'opaque-password-without-a-known-prefix'],
  }));
  assert.equal(split.status, 400);
  assert.doesNotMatch(JSON.stringify(split.body), /opaque-password-without-a-known-prefix/);

  const aliasCredential = await request('/subscription-accounts', connectionPayload('sk-proj-providerstoresecret123456789'));
  assert.equal(aliasCredential.status, 400);
  assert.doesNotMatch(JSON.stringify(aliasCredential.body), /sk-proj-providerstoresecret123456789/);

  const termsCredential = await request('/subscription-accounts', connectionPayload(`terms-secret-${suffix}@example.test`, {
    billing: {
      choice: 'subscription',
      subscriptionAutomation: { ...terms, reference: 'token=opaqueproviderstoresecret123456789' },
    },
  }));
  assert.equal(termsCredential.status, 400);
  assert.doesNotMatch(JSON.stringify(termsCredential.body), /opaqueproviderstoresecret123456789/);
});

test('rejects untrusted adapter commands, symlink escapes, arguments, workspaces, and configHomes without spawning', async () => {
  copyFixture();
  const sentinelPath = `/tmp/erwin-rejected-spawn-${suffix}`;
  const outsideBin = `/var/tmp/claude-agent-acp`;
  const symlinkBin = `/tmp/escape-${suffix}/claude-agent-acp`;
  compose(
    'exec',
    '-T',
    'api',
    'sh',
    '-c',
    `rm -f ${sentinelPath} ${outsideBin} && mkdir -p /tmp/escape-${suffix} && printf '#!/bin/sh\\ntouch ${sentinelPath}\\nexit 0\\n' > ${outsideBin} && chmod +x ${outsideBin} && ln -sf ${outsideBin} ${symlinkBin}`,
  );

  const outsideCommand = await request('/subscription-accounts', connectionPayload(`outside-cmd-${suffix}@example.test`, {
    command: outsideBin,
    args: [],
  }));
  assert.equal(outsideCommand.status, 400);
  assert.equal(outsideCommand.body.code, 'provider-command-rejected');

  const symlinkCommand = await request('/subscription-accounts', connectionPayload(`symlink-cmd-${suffix}@example.test`, {
    command: symlinkBin,
    args: [],
  }));
  assert.equal(symlinkCommand.status, 400);
  assert.equal(symlinkCommand.body.code, 'provider-command-rejected');

  const unapprovedArgs = await request('/subscription-accounts', connectionPayload(`bad-args-${suffix}@example.test`, {
    args: ['--arbitrary-client-flag'],
  }));
  assert.equal(unapprovedArgs.status, 400);
  assert.equal(unapprovedArgs.body.code, 'adapter-args-rejected');

  const outsideWorkspace = await request('/subscription-accounts', connectionPayload(`bad-ws-${suffix}@example.test`, {
    workspace: '/etc',
  }));
  assert.equal(outsideWorkspace.status, 400);
  assert.equal(outsideWorkspace.body.code, 'adapter-workspace-rejected');

  const outsideConfigHome = await request('/subscription-accounts', connectionPayload(`bad-home-${suffix}@example.test`, {
    configHome: `/var/tmp/claude-home-${suffix}`,
  }));
  assert.equal(outsideConfigHome.status, 400);
  assert.equal(outsideConfigHome.body.code, 'adapter-config-home-rejected');

  const rootConfigHome = await request('/subscription-accounts', connectionPayload(`root-home-${suffix}@example.test`, {
    configHome: '/tmp',
  }));
  assert.equal(rootConfigHome.status, 400);
  assert.equal(rootConfigHome.body.code, 'adapter-config-home-rejected');

  const sentinelCheck = compose('exec', '-T', 'api', 'sh', '-c', `test ! -e ${sentinelPath} && echo clean`);
  assert.equal(sentinelCheck.trim(), 'clean');

  const created = await request('/subscription-accounts', connectionPayload(`vanish-${suffix}@example.test`));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.connectionState, 'available');
  compose('exec', '-T', '-u', 'root', 'api', 'rm', '-f', '/tmp/claude-agent-acp');
  try {
    const retested = await request(`/subscription-accounts/${created.body.accountId}/test`, {});
    assert.equal(retested.status, 200, JSON.stringify(retested.body));
    assert.equal(retested.body.connectionState, 'unavailable');
    assert.equal(retested.body.validation.status, 'unavailable');
  } finally {
    copyFixture();
  }
});

test('Project ownership grants deny empty, legacy, revoked, disconnected, and different-owner use',async()=>{
  copyFixture();
  const account=(await request('/subscription-accounts',connectionPayload(`grants-${suffix}@example.test`))).body;
  assert.equal(account.projectAccess.mode,'selected-projects');assert.deepEqual(account.projectAccess.projectKeys,[]);
  const id=account.accountId;
  const allowed=project=>psql(`SELECT subscription_project_authorized('${id}','${project}')`);
  assert.equal(allowed('ALPHA'),'f');
  const grant=await request(`/subscription-accounts/${id}/grant`,{mode:'selected-projects',projectKeys:['ALPHA'],expectedRevision:account.projectAccess.revision});
  assert.equal(grant.status,200,JSON.stringify(grant.body));assert.equal(allowed('ALPHA'),'t');assert.equal(allowed('BETA'),'f');assert.equal(psql(`SELECT subscription_global_project_granted('${id}')`),'f');
  assert.equal(psql(`SELECT has_column_privilege('maintenance_writer','subscription_accounts','owner_user_id','SELECT'),has_column_privilege('maintenance_writer','subscription_accounts','connection_config','SELECT')`),'f|f');
  assert.match(psql(`SET ROLE maintenance_writer; SELECT subscription_account_owned('${id}'),subscription_project_authorized('${id}','ALPHA'),subscription_project_authorized('${id}','BETA')`),/t\|t\|f$/);
  assert.match(psql(`SET ROLE maintenance_reader; SELECT subscription_global_project_granted('${id}'),subscription_project_authorized('${id}','ALPHA'),subscription_project_authorized('${id}','BETA')`),/f\|t\|f$/);
  assert.equal(psql(`SELECT count(*) FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE p.proname IN ('subscription_account_owned','subscription_project_granted','subscription_project_authorized','subscription_global_project_granted') AND a.grantee=0 AND a.privilege_type='EXECUTE'`),'0');
  const stale=await request(`/subscription-accounts/${id}/grant`,{mode:'all-my-projects',projectKeys:[],expectedRevision:account.projectAccess.revision});assert.equal(stale.status,409);
  const projectStatus=await request('/subscription-accounts/projects/ALPHA/status');assert.equal(projectStatus.status,200);const shared=projectStatus.body.accounts.find(a=>a.accountId===id);assert.equal(shared.provider,'claude-code');assert.equal('billing' in shared,false);assert.equal('connectionConfig' in shared,false);assert.equal('accountAlias' in shared,false);
  const priority=await request('/subscription-accounts/projects/ALPHA/priority',{accountIds:[id],expectedRevision:projectStatus.body.priority.revision});assert.equal(priority.status,200);assert.deepEqual(priority.body.accountIds,[id]);
  const cross=await request('/subscription-accounts/projects/BETA/priority',{accountIds:[id],expectedRevision:null});assert.equal(cross.status,409);
  const consumption=await request(`/subscription-accounts/${id}/consumption`);assert.equal(consumption.status,200);assert.equal(consumption.body.recordedCalls,'0');
  const other=subscriptionOwnerHeaders({'content-type':'application/json'},'subscription-test-fixture-other-owner');
  const hidden=await fetch(baseUrl+'/subscription-accounts',{headers:other});assert.equal(hidden.status,200);assert.ok(!(await hidden.json()).accounts.some(a=>a.accountId===id));
  assert.equal((await fetch(baseUrl+`/subscription-accounts/${id}/test`,{method:'POST',headers:other,body:'{}'})).status,404);
  const reservedHome=connectionPayload(`grants-${suffix}@example.test`).configHome;
  const otherConnect=await fetch(baseUrl+'/subscription-accounts',{method:'POST',headers:other,body:JSON.stringify(connectionPayload(`other-grants-${suffix}@example.test`,{configHome:reservedHome}))});
  assert.equal(otherConnect.status,409);
  const nested=await request('/subscription-accounts',connectionPayload(`nested-grants-${suffix}@example.test`,{configHome:reservedHome+'/isolated-child'}));assert.equal(nested.status,409);
  const missing=connectionPayload(`implicit-grants-${suffix}@example.test`);delete missing.configHome;assert.equal((await request('/subscription-accounts',missing)).status,400);
  const denied=await fetch(baseUrl+`/subscription-accounts/${id}/test`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(denied.status,403,'service identity cannot test owner account');
  const revoke=await request(`/subscription-accounts/${id}/grant`,{mode:'no-project-access',projectKeys:[],expectedRevision:grant.body.projectAccess.revision});assert.equal(revoke.status,200);assert.equal(allowed('ALPHA'),'f');
  const all=await request(`/subscription-accounts/${id}/grant`,{mode:'all-my-projects',projectKeys:[],expectedRevision:revoke.body.projectAccess.revision});assert.equal(all.status,200);assert.equal(allowed('ALPHA'),'t');assert.equal(psql(`SELECT subscription_global_project_granted('${id}')`),'t');
  // Change no real identity or provider credentials: these synthetic fixture rows only.
  psql(`UPDATE subscription_accounts SET owner_user_id=NULL WHERE account_id='${id}'`);assert.equal(allowed('ALPHA'),'f');assert.equal(psql(`SELECT subscription_global_project_granted('${id}')`),'f');
  assert.equal((await request(`/subscription-accounts/${id}/test`,{})).status,404);
  const attack=await request('/subscription-accounts',connectionPayload(`grants-${suffix}@example.test`));assert.equal(attack.status,409,'unclaimed alias cannot be silently assigned');
  psql(`UPDATE subscription_accounts SET owner_user_id='subscription-test-fixture-owner' WHERE account_id='${id}'`);
  assert.equal(allowed('ALPHA'),'t');
  const noAccess=await request(`/subscription-accounts/${id}/disconnect`,{actor:'forged'});assert.equal(noAccess.status,200);assert.equal(allowed('ALPHA'),'f');assert.equal(noAccess.body.projectAccess.mode,'no-project-access');
  const reconnected=await request('/subscription-accounts',connectionPayload(`grants-${suffix}@example.test`));assert.equal(reconnected.status,201);assert.equal(allowed('ALPHA'),'f');
  assert.equal((await request(`/subscription-accounts/${id}?actor=synthetic-cleanup`,undefined,'DELETE')).status,200);
  const removedHome=await fetch(baseUrl+'/subscription-accounts',{method:'POST',headers:other,body:JSON.stringify(connectionPayload(`removed-grants-${suffix}@example.test`,{configHome:reservedHome}))});assert.equal(removedHome.status,409,'removal never transfers directory ownership');
});


test('legacy canonical targets remain quarantined through denial, retarget and retirement; unresolved inventory denies onboarding',async(t)=>{
  copyFixture();
  // Disposable empty directories only; no provider config or credentials are copied/read.
  const root=`/tmp/erwin-legacy-inventory-${suffix}`,first=`${root}/first`,second=`${root}/second`,alias=`${root}/legacy`,fresh=`${root}/fresh`,orphan=`${root}/unresolved-orphan`;
  const legacyId=randomUUID(),legacyAlias=`legacy-inventory-${suffix}@example.test`,freshAlias=`fresh-inventory-${suffix}@example.test`;
  const attempt=(name,home)=>request('/subscription-accounts',connectionPayload(`${name}-${suffix}@example.test`,{configHome:home}));
  compose('exec','-T','api','mkdir','-p',first,second);
  compose('exec','-T','api','ln','-s',first,alias);
  t.after(()=>{
    psql(`DELETE FROM subscription_accounts WHERE account_id='${legacyId}' OR account_alias='${freshAlias}'; DELETE FROM subscription_credential_allocations WHERE credential_home IN ('${alias}','${fresh}','${orphan}'); DELETE FROM subscription_legacy_credential_reservations WHERE credential_home IN ('${first}','${second}')`);
    compose('exec','-T','api','rm','-rf',root);
  });
  psql(`INSERT INTO subscription_accounts(account_id,provider,account_alias,connection_state,validation_status,billing,connection_config,capabilities,validation_sample,unavailable_reasons)
    VALUES ('${legacyId}','claude-code','${legacyAlias}','unavailable','unavailable','{}',jsonb_build_object('configHome','${alias}'),'{}','{}','[]');
    INSERT INTO subscription_credential_allocations(credential_home) VALUES ('${alias}'),('${orphan}')`);
  const partial=await attempt('legacy-partial-inventory',`${root}/other`);assert.equal(partial.status,409);assert.equal(partial.body.code,'legacy-credential-inventory-required');assert.equal(JSON.stringify(partial.body).includes(root),false);
  assert.equal(psql(`SELECT count(*) FROM subscription_legacy_credential_reservations WHERE credential_home='${first}'`),'1','resolved metadata survives a different unresolved legacy reservation');
  psql(`DELETE FROM subscription_credential_allocations WHERE credential_home='${orphan}'`); // Disposable fixture-only remediation.
  const denied=await attempt('legacy-first',first);
  assert.equal(denied.status,409);assert.equal(denied.body.code,'credential-store-not-isolated');assert.equal(JSON.stringify(denied.body).includes(root),false);
  // The denied allocation must not roll back the canonical quarantine.
  assert.equal(psql(`SELECT count(*) FROM subscription_legacy_credential_reservations WHERE credential_home='${first}'`),'1');
  assert.equal(psql(`SELECT subscription_project_authorized('${legacyId}','ALPHA')`),'f');
  assert.equal((await request('/subscription-accounts',connectionPayload(legacyAlias,{configHome:fresh}))).status,409,'legacy alias cannot be claimed');
  compose('exec','-T','api','rm',alias);compose('exec','-T','api','ln','-s',second,alias);
  assert.equal((await attempt('legacy-second',second)).status,409);
  assert.equal((await attempt('legacy-first-retargeted',first)).status,409);
  assert.equal(psql(`SELECT count(*) FROM subscription_legacy_credential_reservations WHERE credential_home IN ('${first}','${second}')`),'2');
  const created=await request('/subscription-accounts',connectionPayload(freshAlias,{configHome:fresh}));assert.equal(created.status,201,JSON.stringify(created.body));
  const id=created.body.accountId;
  const permitted=await request(`/subscription-accounts/${id}/grant`,{mode:'selected-projects',projectKeys:['ALPHA'],expectedRevision:created.body.projectAccess.revision});assert.equal(permitted.status,200);
  assert.equal((await request(`/subscription-accounts/${id}/disconnect`,{actor:'synthetic'})).status,200);assert.equal(psql(`SELECT subscription_project_authorized('${id}','ALPHA')`),'f');
  compose('exec','-T','api','rm',alias);compose('exec','-T','api','ln','-s',`${root}/missing`,alias);
  const unresolved=await attempt('legacy-unresolved',`${root}/other`);assert.equal(unresolved.status,409);assert.equal(unresolved.body.code,'legacy-credential-inventory-required');assert.equal(JSON.stringify(unresolved.body).includes(root),false);
  assert.equal((await request('/subscription-accounts',connectionPayload(freshAlias,{configHome:fresh}))).status,409,'unresolved inventory also blocks new reconnect validation');
  compose('exec','-T','api','rm',alias);compose('exec','-T','api','ln','-s',second,alias);
  psql(`UPDATE subscription_accounts SET connection_config='{}' WHERE account_id='${legacyId}'`);
  const implicit=await attempt('legacy-implicit',`${root}/other`);assert.equal(implicit.status,409);assert.equal(implicit.body.code,'legacy-credential-inventory-required');
  // Fixture-only retirement of the old row and its lexical reservation: the permanent canonical quarantine remains.
  psql(`DELETE FROM subscription_accounts WHERE account_id='${legacyId}'; DELETE FROM subscription_credential_allocations WHERE credential_home='${alias}'`);
  assert.equal((await attempt('legacy-first-retired',first)).status,409);assert.equal((await attempt('legacy-second-retired',second)).status,409);
  const reconnect=await request('/subscription-accounts',connectionPayload(freshAlias,{configHome:fresh}));assert.equal(reconnect.status,201);assert.equal(reconnect.body.projectAccess.mode,'no-project-access');assert.equal(psql(`SELECT subscription_project_authorized('${id}','ALPHA')`),'f');
});

test('active owner can manage existing personal subscription after last membership is removed, without new account or Project authority',async(t)=>{
  copyFixture();
  const ownerId=`subscription-test-fixture-roleless-${suffix}`,otherId=`subscription-test-fixture-cross-roleless-${suffix}`;
  const ownerHeaders=subscriptionOwnerHeaders({'content-type':'application/json'},ownerId);
  const otherHeaders=subscriptionOwnerHeaders({'content-type':'application/json'},otherId);
  const alias=`roleless-owner-${suffix}@example.test`,payload=connectionPayload(alias),newAlias=`roleless-new-${suffix}@example.test`;
  const invoke=async(path,method='GET',body,headers=ownerHeaders)=>{
    const requestHeaders=new Headers(headers);if(body===undefined)requestHeaders.delete('content-type');
    const response=await fetch(baseUrl+path,{method,headers:requestHeaders,signal:AbortSignal.timeout(10000),...(body!==undefined?{body:JSON.stringify(body)}:{})});
    return {status:response.status,body:await response.json()};
  };
  const created=await invoke('/subscription-accounts','POST',payload);assert.equal(created.status,201,JSON.stringify(created.body));
  const id=created.body.accountId,path=`/subscription-accounts/${id}`;
  t.after(()=>psql(`DELETE FROM subscription_accounts WHERE account_id='${id}' OR account_alias='${newAlias}'; DELETE FROM subscription_credential_allocations WHERE owner_user_id='${ownerId}'; DELETE FROM auth_users WHERE user_id IN ('${ownerId}','${otherId}')`));
  const granted=await invoke(path+'/grant','POST',{mode:'selected-projects',projectKeys:['ALPHA'],expectedRevision:created.body.projectAccess.revision});assert.equal(granted.status,200);
  assert.equal(psql(`SELECT subscription_project_authorized('${id}','ALPHA')`),'t');
  // Verified fixture user remains active, but the last role has been removed.
  psql(`UPDATE auth_users SET global_role=NULL WHERE user_id='${ownerId}'; DELETE FROM auth_project_roles WHERE user_id='${ownerId}'`);
  assert.equal(psql(`SELECT subscription_project_authorized('${id}','ALPHA')`),'f');
  const own=await invoke('/subscription-accounts');assert.equal(own.status,200);assert.deepEqual(own.body.accounts.map(a=>a.accountId),[id]);
  assert.equal((await invoke(path+'/consumption')).status,200);
  assert.equal((await invoke(path+'/test','POST',{})).status,200);
  const revoked=await invoke(path+'/grant','POST',{mode:'no-project-access',projectKeys:[],expectedRevision:granted.body.projectAccess.revision});assert.equal(revoked.status,200);assert.equal(revoked.body.projectAccess.mode,'no-project-access');
  assert.equal((await invoke('/subscription-accounts/projects/ALPHA/status')).status,403);
  assert.equal((await invoke('/subscription-accounts/projects/ALPHA/priority','POST',{accountIds:[],expectedRevision:null})).status,403);
  assert.equal((await invoke('/agent-assignment-decision-table')).status,403);
  const denied=await invoke('/subscription-accounts','POST',connectionPayload(newAlias));assert.equal(denied.status,403);assert.equal(denied.body.code,'account-membership-required');
  const foreignAlias=await invoke('/subscription-accounts','POST',connectionPayload('test-bootstrap-claude-code@example.test'));assert.equal(foreignAlias.status,403);assert.deepEqual(foreignAlias.body,denied.body);
  assert.equal(psql(`SELECT count(*) FROM subscription_accounts WHERE account_alias='${newAlias}'`),'0');
  assert.equal(psql(`SELECT count(*) FROM subscription_credential_allocations WHERE account_alias='${newAlias}'`),'0');
  assert.equal((await invoke(path+'/consumption','GET',undefined,otherHeaders)).status,404);
  assert.equal((await invoke(path+'/disconnect','POST',{actor:'forged'},otherHeaders)).status,404);
  assert.equal((await invoke(path+'/disconnect','POST',{actor:'forged'},{...ownerHeaders,'x-csrf-token':'wrong'})).status,403);
  psql(`UPDATE auth_sessions SET authenticated_at=clock_timestamp()-interval '20 minutes' WHERE user_id='${ownerId}'`);
  const stale=await invoke(path+'/disconnect','POST',{actor:'forged'});assert.equal(stale.status,403);assert.equal(stale.body.code,'FRESH_AUTH_REQUIRED');
  psql(`UPDATE auth_sessions SET authenticated_at=clock_timestamp() WHERE user_id='${ownerId}'`);
  const disconnected=await invoke(path+'/disconnect','POST',{actor:'forged'});assert.equal(disconnected.status,200);assert.equal(disconnected.body.connectionState,'disconnected');
  const listed=await invoke('/subscription-accounts?includeDisconnected=true');assert.equal(listed.status,200);assert.equal(listed.body.accounts[0].accountId,id);
  const reconnected=await invoke('/subscription-accounts','POST',payload);assert.equal(reconnected.status,201,JSON.stringify(reconnected.body));assert.equal(reconnected.body.accountId,id);assert.equal(reconnected.body.projectAccess.mode,'no-project-access');
  const signedOut=await invoke(path+'/sign-out','POST',{actor:'forged'});assert.equal(signedOut.status,200,JSON.stringify(signedOut.body));assert.equal(signedOut.body.account.connectionState,'disconnected');
  psql(`UPDATE auth_users SET status='disabled' WHERE user_id='${ownerId}'`);
  assert.equal((await invoke('/subscription-accounts?includeDisconnected=true')).status,401);
  assert.equal((await invoke(path+'/disconnect','POST',{actor:'forged'})).status,401);
  psql(`UPDATE auth_users SET status='active' WHERE user_id='${ownerId}'`); // Synthetic cleanup only.
  assert.equal((await invoke(path+'?actor=synthetic-cleanup','DELETE')).status,200);
});
