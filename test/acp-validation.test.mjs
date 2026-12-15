import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    assert.equal(result.capabilities.quota.status, 'supported');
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
  assert.equal(claude.capabilities.subscriptionAutomation.status, 'verified');
  assert.equal(claude.billing.effectiveChoice, 'subscription');
  assert.equal(codex.capabilities.subscriptionAutomation.status, 'not-applicable');
  assert.equal(codex.billing.effectiveChoice, 'paid-api');
  assert.ok(heartbeats.length >= report.connections.length);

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
  assert.equal(result.sample.processStarted, false);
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
  assert.equal(report.connections.every(({ sample }) => sample.processStarted === false), true);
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

test('records unsupported ACP close and quota capabilities as dated unavailable cases', async (t) => {
  const directory = workspace(t);
  const { validateAgentConnections } = await validator();
  const report = await validateAgentConnections({
    connections: [connection('codex', directory)],
  }, {
    env: validationEnv({ FAKE_ACP_PROFILE: 'limited' }),
    heartbeatIntervalMs: 2,
  });
  const [result] = report.connections;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.capabilities.acp.sessionClose, 'unsupported');
  assert.equal(result.capabilities.quota.status, 'unsupported');
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'quota-capability-unsupported'));
  assert.ok(result.unavailableReasons.some(({ code }) => code === 'session-close-unsupported'));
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
  assert.match(serialized, /\[redacted\]/);
  assert.ok(result.log.some((entry) => entry.event === 'error' && entry.correlation?.method === 'session/prompt'));
});

test('CLI validates a configuration, atomically records dated results and exits nonzero when unavailable', async (t) => {
  const directory = workspace(t);
  const configPath = join(directory, 'connections.json');
  const recordPath = join(directory, 'agent-validation.json');
  writeFileSync(configPath, JSON.stringify({
    connections: [connection('claude-code', directory), connection('codex', directory)],
  }));
  const run = spawnSync(process.execPath, [cli, configPath, recordPath], {
    encoding: 'utf8',
    env: validationEnv({ ACP_HEARTBEAT_INTERVAL_MS: '5' }),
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
  const blocked = spawnSync(process.execPath, [cli, configPath, recordPath], {
    encoding: 'utf8',
    env: validationEnv(),
  });
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).record.connections[0].status, 'unavailable');
});
