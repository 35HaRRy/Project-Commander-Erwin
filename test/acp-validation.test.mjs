import './fixtures/native-transport-preload.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../dist/validate-agent-connections.js', import.meta.url));
const terms = {
  confirmed: true,
  confirmedAt: '2026-12-15T00:00:00.000Z',
  reference: 'Operator verified subscription automation terms for this account',
};

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'erwin-acp-validation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function connection(provider, directory, overrides = {}) {
  const paid = provider === 'codex';
  return {
    id: `${provider}-main`,
    provider,
    accountAlias: `${provider}@example.test`,
    command: process.execPath,
    args: [fixture],
    workspace: directory,
    billing: paid
      ? { choice: 'paid-api', paidApiOptIn: true, paidApiOptInAt: '2026-12-15T00:00:00.000Z' }
      : { choice: 'subscription', subscriptionAutomation: terms },
    ...overrides,
  };
}

function validationEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENAI_API_KEY: 'fixture-openai-secret',
    ANTHROPIC_API_KEY: 'fixture-anthropic-secret',
    ...extra,
  };
}

async function validator() {
  return import('../dist/acp-validation.js');
}

test('validates Claude Code and Codex through the complete harmless ACP sample session', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const heartbeats = [];
  const report = await validateAgentConnections({
    connections: [connection('claude-code', directory), connection('codex', directory)],
  }, {
    env: validationEnv(),
    heartbeatIntervalMs: 2,
    onHeartbeat: (heartbeat) => heartbeats.push(heartbeat),
  });

  assert.equal(report.version, 1);
  assert.ok(Number.isFinite(Date.parse(report.validatedAt)));
  assert.equal(report.connections.length, 2);
  for (const result of report.connections) {
    assert.equal(result.status, 'available', JSON.stringify(result.unavailableReasons));
    assert.equal(result.capabilities.authentication.status, 'verified');
    assert.equal(result.capabilities.authentication.statusProbe, 'supported');
    assert.equal(result.capabilities.authentication.state, 'authenticated');
    assert.equal(result.capabilities.authentication.accountCount, 1);
    assert.equal(result.capabilities.quota.status, 'unsupported');
    assert.equal(result.capabilities.sessionUsage.status, 'supported');
    assert.equal(result.capabilities.acp.sessionClose, 'supported');
    assert.equal(result.sample.sessionCreated, true);
    assert.equal(result.sample.streaming, true);
    assert.equal(result.sample.permissionRequest, 'exercised');
    assert.equal(result.sample.permissionOutcome, 'reject_once');
    assert.equal(result.sample.cleanShutdown, true);
    assert.equal(result.sample.stopReason, 'end_turn');
    assert.equal(result.sample.usage.used, 128);
    assert.ok(result.sample.heartbeats > 0);
    assert.ok(result.log.some((entry) => entry.event === 'initialize'));
    assert.ok(result.log.some((entry) => entry.event === 'session-created'));
    assert.ok(result.log.some((entry) => entry.event === 'permission-request'));
    assert.ok(result.log.every((entry) => entry.validationId === result.validationId));
  }

  const claude = report.connections.find(({ provider }) => provider === 'claude-code');
  const codex = report.connections.find(({ provider }) => provider === 'codex');
  assert.equal(claude.capabilities.subscriptionAutomation.status, 'operator-attested');
  assert.equal(claude.billing.effectiveChoice, 'subscription');
  assert.equal(codex.capabilities.subscriptionAutomation.status, 'not-applicable');
  assert.equal(codex.billing.effectiveChoice, 'paid-api');
  assert.ok(heartbeats.length >= report.connections.length);
  assert.ok(heartbeats.some((heartbeat) => heartbeat.method === 'session/prompt' && heartbeat.phase === 'start'));
  assert.ok(heartbeats.some((heartbeat) => heartbeat.method === 'session/prompt' && heartbeat.phase === 'finish'));
  assert.ok(heartbeats.every((heartbeat) => heartbeat.connectionId && heartbeat.validationId && Number.isFinite(Date.parse(heartbeat.at))));

  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /fixture-openai-secret|fixture-anthropic-secret/);
  assert.doesNotMatch(serialized, /OPENAI_API_KEY|ANTHROPIC_API_KEY/);
  assert.doesNotMatch(serialized, /fake-acp-agent@fixture\.example/);
});

test('records an unsupported optional authentication status probe without discarding session authentication', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'no-auth-status' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'available', JSON.stringify(result.unavailableReasons));
  assert.equal(result.capabilities.authentication.statusProbe, 'unsupported');
  assert.equal(result.capabilities.authentication.status, 'verified');
  assert.ok(result.log.some((entry) => entry.event === 'auth-status-unsupported'));
});

test('subscription automation terms must be explicitly verified before a subscription connection can be available', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const claude = connection('claude-code', directory, {
    billing: { choice: 'subscription' },
  });
  const report = await validateAgentConnections({ connections: [claude] }, { env: validationEnv() });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.capabilities.subscriptionAutomation.status, 'unverified');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'subscription-terms-unverified'));
  assert.equal(result.sample.initializationCompleted, false);
});

test('paid API access requires explicit opt-in and an available provider credential without logging it', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const missingOptIn = connection('codex', directory, {
    id: 'codex-no-opt-in',
    billing: { choice: 'paid-api' },
  });
  const missingCredential = connection('codex', directory, {
    id: 'codex-no-credential',
    billing: { choice: 'paid-api', paidApiOptIn: true, paidApiOptInAt: '2026-12-15T00:00:00.000Z' },
  });
  const report = await validateAgentConnections({ connections: [missingOptIn, missingCredential] }, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.equal(report.connections[0].status, 'unavailable');
  assert.ok(report.connections[0].unavailableReasons.some(({ code }) => code === 'paid-api-opt-in-required'));
  assert.equal(report.connections[1].status, 'unavailable');
  assert.ok(report.connections[1].unavailableReasons.some(({ code }) => code === 'paid-api-credential-missing'));
  assert.equal(report.connections.every(({ sample }) => sample.initializationCompleted === false), true);
});

test('reports a missing ACP adapter command as unavailable without mislabeling the failing stage', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory, { command: join(directory, 'missing-acp-agent'), args: [] })],
  }, { env: validationEnv() });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.unavailableReasons.map(({ code }) => code), ['agent-command-unavailable']);
  assert.equal(result.unavailableReasons.some(({ code }) => code === 'initialize-failed'), false);
  assert.ok(result.log.some((entry) => entry.event === 'error' && entry.correlation?.method === 'initialize'));
});

test('requires the sample session to exercise a permission request', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'no-permission' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.sample.permissionRequest, 'not-requested');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'permission-request-not-observed'));
});

test('records unsupported ACP close and quota capabilities as dated cases without blocking a usable connection', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'limited' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'available', JSON.stringify(result.unavailableReasons));
  assert.equal(result.capabilities.acp.sessionClose, 'unsupported');
  assert.equal(result.capabilities.quota.status, 'unsupported');
  assert.equal(result.capabilities.sessionUsage.status, 'unsupported');
  assert.deepEqual(result.unavailableReasons, []);
  assert.ok(Number.isFinite(Date.parse(result.capabilities.quota.checkedAt)));
  assert.equal(result.sample.streaming, true);
  assert.equal(result.sample.cleanShutdown, true);
});

test('does not treat a nonzero adapter exit as a clean shutdown', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'exit-error' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.sample.cleanShutdown, false);
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'clean-shutdown-failed'));
});

test('does not treat null ACP capability markers or terminal sign-in as supported', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'null-capabilities' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'available', JSON.stringify(result.unavailableReasons));
  assert.equal(result.capabilities.authentication.statusProbe, 'unsupported');
  assert.equal(result.capabilities.acp.sessionClose, 'unsupported');
  assert.deepEqual(result.capabilities.authentication.methods, []);
  assert.equal(result.sample.cleanShutdown, true);
});

test('subscription validation fails closed when the active credential is or may be API billing', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const apiCredential = connection('claude-code', directory, { id: 'claude-api-credential' });
  const unknownCredential = connection('claude-code', directory, { id: 'claude-unknown-credential' });
  // The first fixture argument overrides the shared profile for just that connection.
  apiCredential.args = [fixture, 'api-account'];
  unknownCredential.args = [fixture, 'no-auth-status'];
  const report = await validateAgentConnections({
    connections: [apiCredential, unknownCredential],
  }, {
    env: validationEnv(),
    heartbeatIntervalMs: 2,
  });
  assert.equal(report.connections[0].status, 'unavailable');
  assert.ok(report.connections[0].unavailableReasons.some(({ code }) => code === 'subscription-billing-source-mismatch'));
  assert.equal(report.connections[1].status, 'unavailable');
  assert.ok(report.connections[1].unavailableReasons.some(({ code }) => code === 'subscription-billing-source-unverified'));
});

test('does not treat an incomplete sample turn as a completed validation prompt', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'max-tokens' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.sample.stopReason, 'max_tokens');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'sample-prompt-incomplete'));
});

test('does not treat an adapter that needed SIGTERM as a clean shutdown', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'ignore-stdin' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.sample.cleanShutdown, false);
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'clean-shutdown-failed'));
});

test('an adapter that exits before initialize does not crash validation of later connections', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const crashing = connection('codex', directory, { id: 'codex-crashing', args: [fixture, 'exit-immediately'] });
  const healthy = connection('codex', directory, { id: 'codex-healthy' });
  const report = await validateAgentConnections({
    connections: [crashing, healthy],
  }, {
    env: validationEnv(),
    heartbeatIntervalMs: 2,
  });
  assert.equal(report.connections[0].status, 'unavailable');
  assert.equal(report.connections[1].status, 'available', JSON.stringify(report.connections[1].unavailableReasons));
});

test('does not classify later errors mentioning spawn as adapter startup failures', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'spawn-error' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'sample-prompt-failed'));
  assert.equal(result.unavailableReasons.some(({ code }) => code === 'agent-command-unavailable'), false);
});

test('reports an auth_required session creation failure as authentication-unverified', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'auth-required' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'authentication-unverified'));
  assert.equal(result.unavailableReasons.some(({ code }) => code === 'session/new-failed'), false);
});

test('marks authentication unverified when the sample prompt fails because authentication expired', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'prompt-auth-error' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.capabilities.authentication.status, 'unverified');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'authentication-unverified'));
});

test('does not misreport model access denial as expired authentication', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'model-access-denied' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.capabilities.authentication.status, 'verified');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'agent-authorization-failed'));
  assert.equal(result.unavailableReasons.some(({ code }) => code === 'authentication-unverified'), false);
});

test('redacts credential values and credential-like fields from correlated ACP errors', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'secret-error' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'sample-prompt-failed'));
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /fixture-openai-secret/);
  assert.doesNotMatch(serialized, /sk-proj-providerstoresecret123456789/);
  assert.doesNotMatch(serialized, /opaqueproviderstoresecret123456789/);
  assert.match(serialized, /\[redacted\]/);
  assert.ok(result.log.some((entry) => entry.event === 'error' && entry.correlation?.method === 'session/prompt'));
});

test('provider child environments use an explicit nonsecret allowlist and isolated config homes', async () => {
  const { providerChildEnvironment } = await validator();
  const env = validationEnv({
    DATABASE_URL: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin',
    JIRA_WEBHOOK_SECRET: 'fixture-jira-secret',
    FAKE_ACP_PROFILE: 'full',
  });
  const subscription = providerChildEnvironment('claude-code', { choice: 'subscription' }, env, '/tmp/claude-account-one');
  assert.equal(subscription.PATH, process.env.PATH);
  assert.equal(subscription.FAKE_ACP_PROFILE, 'full');
  assert.equal(subscription.CLAUDE_CONFIG_DIR, '/tmp/claude-account-one');
  assert.equal('DATABASE_URL' in subscription, false);
  assert.equal('JIRA_WEBHOOK_SECRET' in subscription, false);
  assert.equal('ANTHROPIC_API_KEY' in subscription, false);

  const paid = providerChildEnvironment('codex', { choice: 'paid-api', paidApiOptIn: true }, env, '/tmp/codex-account-one');
  assert.equal(paid.OPENAI_API_KEY, 'fixture-openai-secret');
  assert.equal(paid.CODEX_HOME, '/tmp/codex-account-one');
  assert.equal('DATABASE_URL' in paid, false);
});

test('config homes are canonical absolute paths without parent traversal', async () => {
  const { parseAgentConnectionValidationConfig } = await validator();
  const directory = '/tmp/erwin-config-home-parse';
  const parsed = parseAgentConnectionValidationConfig({
    connections: [connection('claude-code', directory, { configHome: '/tmp//credential-store/' })],
  });
  assert.equal(parsed.connections[0]?.configHome, '/tmp/credential-store');
  assert.throws(() => parseAgentConnectionValidationConfig({
    connections: [connection('claude-code', directory, { configHome: 'relative/store' })],
  }), /must be an absolute path/);
  assert.throws(() => parseAgentConnectionValidationConfig({
    connections: [connection('claude-code', directory, { configHome: '/tmp/link/../other-store' })],
  }), /must not contain parent traversal/);
});

test('CLI validates a configuration, atomically records dated results and exits nonzero when unavailable', async (t) => {
  const directory = workspace(t);
  const configPath = join(directory, 'connections.json');
  const recordPath = join(directory, 'agent-validation.json');
  writeFileSync(configPath, JSON.stringify({
    connections: [connection('claude-code', directory), connection('codex', directory)],
  }));
  const run = spawnSync(process.execPath, ['--import', fileURLToPath(new URL('./fixtures/native-transport-preload.mjs', import.meta.url)), cli, configPath, recordPath], {
    encoding: 'utf8',
    env: validationEnv({ ACP_HEARTBEAT_INTERVAL_MS: '5', ERWIN_NATIVE_FIXTURE_HARNESS: 'isolated-ci' }),
  });
  assert.equal(run.stderr, '');
  assert.equal(run.status, 0, run.stdout);
  const output = JSON.parse(run.stdout);
  assert.equal(output.record.connections.every(({ status }) => status === 'available'), true);
  assert.deepEqual(JSON.parse(readFileSync(recordPath, 'utf8')), output.record);
  assert.doesNotMatch(readFileSync(recordPath, 'utf8'), /fixture-openai-secret|fixture-anthropic-secret/);

  writeFileSync(configPath, JSON.stringify({
    connections: [connection('claude-code', directory, { billing: { choice: 'subscription' } })],
  }));
  const blocked = spawnSync(process.execPath, ['--import', fileURLToPath(new URL('./fixtures/native-transport-preload.mjs', import.meta.url)), cli, configPath, recordPath], {
    encoding: 'utf8',
    env: validationEnv({ ERWIN_NATIVE_FIXTURE_HARNESS: 'isolated-ci' }),
  });
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).record.connections[0].status, 'unavailable');
});

test('CLI refuses a settings path that aliases the validation record', async (t) => {
  const directory = workspace(t);
  const recordPath = join(directory, 'agent-validation.json');
  const configPath = join(directory, 'connections.json');
  const original = JSON.stringify({ connections: [connection('codex', directory)] });
  writeFileSync(recordPath, original);
  symlinkSync(recordPath, configPath);
  const run = spawnSync(process.execPath, ['--import', fileURLToPath(new URL('./fixtures/native-transport-preload.mjs', import.meta.url)), cli, configPath, recordPath], {
    encoding: 'utf8',
    env: validationEnv({ ERWIN_NATIVE_FIXTURE_HARNESS: 'isolated-ci' }),
  });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /different files/);
  assert.equal(readFileSync(recordPath, 'utf8'), original);
});
