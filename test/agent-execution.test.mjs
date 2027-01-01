import './fixtures/native-transport-preload.mjs';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));

function executablePinRow(overrides = {}) {
  return {
    role: 'planner',
    agent: 'claude-code',
    model: 'Opus',
    account_alias: 'planner@example.test',
    model_provider: 'anthropic',
    account_id: crypto.randomUUID(),
    provider: 'claude-code',
    connection_state: 'available',
    validation_status: 'available',
    billing: { choice: 'subscription' },
    connection_config: {
      command: '/opt/claude-agent-acp',
      args: ['--profile', 'planner'],
      configHome: '/srv/erwin/claude-home',
    },
    capabilities: {
      authentication: { status: 'verified' },
      acp: {
        protocolVersion: 1,
        modelSelection: 'verified',
        availableModels: [{ value: 'Opus', name: 'Opus' }],
      },
    },
    validation_sample: { sessionCreated: true, modelSelectionVerified: true },
    decision_key: 'planner-claude-opus',
    tier: 'top',
    execution: { protocol: 'acp', modelConfigId: 'model' },
    ...overrides,
  };
}

function poolReturning(rows, policy = { policy_missing: false, confidential: true, permitted_providers: ['anthropic', 'openai'] }) {
  return {
    async query(sql) {
      if (sql.includes('run_policy_pins')) return { rows: policy ? [policy] : [], rowCount: policy ? 1 : 0 };
      if (sql.includes('project_lifecycle')) return { rows: [], rowCount: 0 };
      return { rows, rowCount: rows.length };
    },
  };
}

async function createTrustedAdapterSandbox() {
  const root = await mkdtemp(join(tmpdir(), 'erwin-agent-exec-'));
  const binDir = join(root, 'bin');
  const configRoot = join(root, 'config');
  await mkdir(binDir, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  const command = join(binDir, 'claude-agent-acp');
  await writeFile(command, '#!/bin/sh\nexit 0\n');
  await chmod(command, 0o755);
  const configHome = join(configRoot, 'claude-home');
  return {
    binDir,
    configRoot,
    command,
    configHome,
    env: {
      PC_ERWIN_ALLOWED_ADAPTER_DIRS: binDir,
      PC_ERWIN_ALLOWED_CONFIG_HOMES: configRoot,
      PC_ERWIN_ALLOWED_ADAPTER_ARGS: '--profile,planner',
    },
  };
}

test('pinned execution resolves the account adapter, model and isolated credential-store environment', async () => {
  const { resolvePinnedAgentExecution } = await import('../dist/agent-execution.js');
  const box = await createTrustedAdapterSandbox();
  const execution = await resolvePinnedAgentExecution(
    poolReturning([executablePinRow({
      connection_config: {
        command: box.command,
        args: ['--profile', 'planner'],
        configHome: box.configHome,
      },
    })]),
    { jiraKey: 'PILOT-20', run: 1 },
    'planner',
    {
      ...box.env,
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'must-not-leak-for-subscription',
      DATABASE_URL: 'must-not-leak',
    },
  );

  assert.equal(execution.command, box.command);
  assert.deepEqual(execution.args, ['--profile', 'planner']);
  assert.equal(execution.model, 'Opus');
  assert.equal(execution.tier, 'top');
  assert.equal(execution.modelConfigId, 'model');
  assert.equal(execution.accountAlias, 'planner@example.test');
  assert.equal(execution.env.PATH, '/usr/bin');
  assert.equal(execution.env.CLAUDE_CONFIG_DIR, box.configHome);
  assert.equal(execution.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(execution.env.DATABASE_URL, undefined);

  const bareResolved = await resolvePinnedAgentExecution(
    poolReturning([executablePinRow({
      connection_config: {
        args: [],
        configHome: box.configHome,
      },
    })]),
    { jiraKey: 'PILOT-20', run: 1 },
    'planner',
    {
      ...box.env,
      PATH: '/usr/bin',
    },
  );
  assert.equal(bareResolved.command, box.command);
});

test('pinned execution maps a Claude family assignment to the account canonical model id', async () => {
  const { resolvePinnedAgentExecution } = await import('../dist/agent-execution.js');
  const box = await createTrustedAdapterSandbox();
  const execution = await resolvePinnedAgentExecution(
    poolReturning([executablePinRow({
      connection_config: {
        command: box.command,
        args: ['--profile', 'planner'],
        configHome: box.configHome,
      },
      capabilities: {
        authentication: { status: 'verified' },
        acp: {
          protocolVersion: 1,
          modelSelection: 'verified',
          availableModels: [{ value: 'claude-opus-4-6', name: 'Opus 4.6' }],
        },
      },
    })]),
    { jiraKey: 'PILOT-20', run: 1 },
    'planner',
    box.env,
  );
  assert.equal(execution.model, 'claude-opus-4-6');
});

test('pinned execution rejects untrusted adapter commands, arguments, and credential directories', async () => {
  const { resolvePinnedAgentExecution, AgentExecutionError } = await import('../dist/agent-execution.js');
  const box = await createTrustedAdapterSandbox();

  await assert.rejects(
    () => resolvePinnedAgentExecution(
      poolReturning([executablePinRow({
        connection_config: {
          command: '/var/tmp/claude-agent-acp',
          args: [],
          configHome: box.configHome,
        },
      })]),
      { jiraKey: 'PILOT-20', run: 1 },
      'planner',
      box.env,
    ),
    (error) => error instanceof AgentExecutionError && error.code === 'provider-command-rejected',
  );

  await assert.rejects(
    () => resolvePinnedAgentExecution(
      poolReturning([executablePinRow({
        connection_config: {
          command: box.command,
          args: ['--unapproved-flag'],
          configHome: box.configHome,
        },
      })]),
      { jiraKey: 'PILOT-20', run: 1 },
      'planner',
      box.env,
    ),
    (error) => error instanceof AgentExecutionError && error.code === 'adapter-args-rejected',
  );

  await assert.rejects(
    () => resolvePinnedAgentExecution(
      poolReturning([executablePinRow({
        connection_config: {
          command: box.command,
          args: [],
          configHome: '/etc/claude-home',
        },
      })]),
      { jiraKey: 'PILOT-20', run: 1 },
      'planner',
      box.env,
    ),
    (error) => error instanceof AgentExecutionError && error.code === 'adapter-config-home-rejected',
  );
});

test('pinned execution fails closed when the pin or executable decision-table evidence is absent', async () => {
  const { resolvePinnedAgentExecution, AgentExecutionError } = await import('../dist/agent-execution.js');
  await assert.rejects(
    () => resolvePinnedAgentExecution(poolReturning([]), { jiraKey: 'PILOT-20', run: 1 }, 'planner', {}),
    (error) => error instanceof AgentExecutionError && error.code === 'assignment-pin-missing',
  );
  await assert.rejects(
    () => resolvePinnedAgentExecution(
      poolReturning([executablePinRow({ decision_key: null, execution: null })]),
      { jiraKey: 'PILOT-20', run: 1 },
      'planner',
      {},
    ),
    (error) => error instanceof AgentExecutionError && error.code === 'assignment-not-in-decision-table',
  );
  await assert.rejects(
    () => resolvePinnedAgentExecution(
      poolReturning([executablePinRow({
        capabilities: {
          authentication: { status: 'verified' },
          acp: {
            protocolVersion: 1,
            modelSelection: 'verified',
            availableModels: [{ value: 'Sonnet', name: 'Sonnet' }],
          },
        },
      })]),
      { jiraKey: 'PILOT-20', run: 1 },
      'planner',
      {},
    ),
    (error) => error instanceof AgentExecutionError && error.code === 'assignment-account-capability-unsupported',
  );
});


test('decision-table model evidence uses exact Codex model ids and Claude family aliases', async () => {
  const { accountSupportsModel } = await import('../dist/agent-assignments.js');
  const account = (provider, availableModels) => ({
    accountId: 'account',
    provider,
    accountAlias: `${provider}@example.test`,
    connectionState: 'available',
    validationStatus: 'available',
    capabilities: { acp: { availableModels } },
    validationSample: {},
  });
  assert.equal(accountSupportsModel(
    account('codex', [{ value: 'gpt-5.4-codex', name: 'gpt-5.1-codex' }]),
    'gpt-5.1-codex',
  ), false);
  assert.equal(accountSupportsModel(
    account('codex', [{ value: 'gpt-5.1-codex', name: 'GPT Codex' }]),
    'gpt-5.1-codex',
  ), true);
  assert.equal(accountSupportsModel(
    account('claude-code', [{ value: 'claude-opus-4-6', name: 'Opus 4.6' }]),
    'Opus',
  ), true);

  const { accountModelSelectionValue } = await import('../dist/agent-assignments.js');
  assert.equal(accountModelSelectionValue(
    account('claude-code', [
      { value: 'claude-sonnet-4-5', description: 'Use instead of Opus for routine work' },
      { value: 'claude-opus-4-6', name: 'Claude 4.6' },
    ]),
    'Opus',
  ), 'claude-opus-4-6');
});

test('ACP planner selects the pinned model before prompting and fails closed when selection is unsupported', async () => {
  const { runClaudeCodePlanner } = await import('../dist/claude-planner.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-planner-model-'));
  await writeFile(join(cwd, 'package.json'), '{"name":"planner-workspace"}\n');
  const plan = {
    specification: '# Plan\n\n## Goal\n\nDo the planned work.\n\n## Scope\n\nScoped.\n\n## Verification\n\nVerified.',
    acceptanceCriteria: ['A validated plan is stored'],
    subtasks: [{ id: 'implement', files: ['src/feature.ts'] }],
    intendedFiles: ['src/feature.ts'],
  };
  const result = await runClaudeCodePlanner({
    command: process.execPath,
    args: [fixture, 'planner', '/dev/null', 'unused-file', 'fake-planner', JSON.stringify(plan)],
    cwd,
    env: { ...process.env },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
    model: 'Opus',
  });
  assert.deepEqual(result.output, plan);

  await assert.rejects(() => runClaudeCodePlanner({
    command: process.execPath,
    args: [fixture, 'limited'],
    cwd,
    env: { ...process.env },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
    model: 'Opus',
  }), /rejected ACP model selection/);
});

test('ACP implementer selects the pinned model before prompting and fails closed when selection is unsupported', async () => {
  const { runClaudeCodeImplementer } = await import('../dist/claude-implementer.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-implementer-model-'));
  const result = await runClaudeCodeImplementer({
    command: process.execPath,
    args: [fixture, 'implementer'],
    cwd,
    env: { ...process.env },
    writeScope: ['src/feature.ts'],
    prompts: [{ phase: 'red', text: 'Run the red TDD phase.' }],
    model: 'Sonnet',
  });
  assert.equal(result.phases.length, 1);
  assert.equal(result.phases[0].phase, 'red');

  await assert.rejects(() => runClaudeCodeImplementer({
    command: process.execPath,
    args: [fixture, 'limited'],
    cwd,
    env: { ...process.env },
    writeScope: ['src/feature.ts'],
    prompts: [{ phase: 'red', text: 'Run the red TDD phase.' }],
    model: 'Sonnet',
  }), /rejected ACP model selection/);
});

test('ACP model confirmation is exact for Codex and canonical for Claude family aliases', async () => {
  const { ensureAcpModelSelection } = await import('../dist/acp-model-selection.js');
  const client = {
    async request() {
      return { configOptions: [{ id: 'model', currentValue: 'gpt-5.1-codex-max' }] };
    },
  };
  const created = { configOptions: [{ id: 'model', currentValue: 'gpt-5.1-codex-max' }] };
  await assert.doesNotThrow(() => ensureAcpModelSelection(client, created, {
    sessionId: 'session',
    model: 'gpt-5.1-codex',
    modelSelectionMode: 'family',
    role: 'implementer',
  }));
  await assert.rejects(() => ensureAcpModelSelection(client, created, {
    sessionId: 'session',
    model: 'gpt-5.1-codex',
    modelSelectionMode: 'exact',
    role: 'implementer',
  }), /did not confirm/);
  await assert.rejects(() => ensureAcpModelSelection(client, created, {
    sessionId: 'session',
    model: 'gpt-5.1-codex',
    role: 'implementer',
  }), /did not confirm/);
});

test('every model call rechecks the pinned policy and fails closed', async () => {
  const { resolvePinnedAgentExecution } = await import('../dist/agent-execution.js');
  const policy = { policy_missing: false, confidential: true, permitted_providers: ['anthropic'] };
  const run = { jiraKey: 'PILOT-20', run: 1 };
  const box = await createTrustedAdapterSandbox();
  const row = executablePinRow({ connection_config: { command: box.command, args: [], configHome: box.configHome } });
  const execution = await resolvePinnedAgentExecution(poolReturning([row], policy), run, 'planner', box.env);
  await execution.authorize();
  policy.permitted_providers = [];
  await assert.rejects(() => execution.authorize(), (error) => error.type === 'ModelCallNotAuthorized' && error.nonRetryable
    && error.details[0].code === 'provider-not-permitted');
  await assert.rejects(() => resolvePinnedAgentExecution(poolReturning([row], null), run, 'planner', box.env),
    (error) => error.code === 'project-policy-missing');
});
test('an independent Reviewer uses the Implementer pin identity without requiring the old account to execute', async () => {
  const { resolveReviewerExecution } = await import('../dist/agent-execution.js');
  const box = await createTrustedAdapterSandbox();
  const account = executablePinRow({
    role: 'reviewer', account_alias: 'reviewer@example.test', model: 'Opus',
    connection_config: { command: box.command, args: ['--profile', 'planner'], configHome: box.configHome },
    tier: 'top', default_rank: 1, health: null,
  });
  const queries = [];
  const pool = {
    async query(sql) {
      queries.push(sql);
      let rows = [];
      if (sql.includes('FROM effective_run_agent_assignment_pins')) rows = [
        { role: 'implementer', agent: 'codex', model: 'gpt-5.1-codex', model_provider: 'openai', account_alias: 'offline@example.test' },
        account,
      ];
      else if (sql.includes('FROM run_policy_pins')) rows = [{ policy_missing: false, confidential: true, permitted_providers: ['anthropic', 'openai'] }];
      else if (sql.includes('FROM agent_assignment_decision_options')) rows = [account];
      return { rows, rowCount: rows.length };
    },
    async connect() { return { query: this.query.bind(this), release() {} }; },
  };
  const selected = await resolveReviewerExecution(pool, { jiraKey: 'PILOT-165', run: 1 }, 'top', box.env);
  assert.equal(selected.status, 'ready');
  assert.equal(selected.implementationAgent, 'codex');
  assert.equal(selected.execution.agent, 'claude-code');
  assert.equal(selected.authorization.separation, 'different-provider');
  assert.equal(queries.some((sql) => sql.includes('pin.role') && sql.includes('LEFT JOIN subscription_accounts')), false);
  await selected.execution.authorize();
});
