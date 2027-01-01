#!/usr/bin/env node
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const profile = process.argv[2] ?? process.env.FAKE_ACP_PROFILE ?? 'full';
const configHome = process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME;
const name = process.argv[5] ?? process.env.FAKE_ACP_NAME ?? (configHome ? `fake-acp-${basename(configHome)}` : 'fake-acp-agent');
const limited = profile === 'limited';
const secretError = profile === 'secret-error';
const nullCapabilities = profile === 'null-capabilities';
const apiAccount = profile === 'api-account';
const spawnError = profile === 'spawn-error';
const promptAuthError = profile === 'prompt-auth-error';
const slowValidation = profile === 'slow-validation';
const modelAccessDenied = profile === 'model-access-denied';
const envProbe = profile === 'env-probe';
const restrictedModels = profile === 'restricted-models';
const pendingPermissions = new Map();
const pendingHostRequests = new Map();
const sessionModels = new Map();
const authStatePath = process.argv[3];
let authenticated = authStatePath ? existsSync(authStatePath) : profile !== 'auth-required';

function setAuthenticated(value) {
  authenticated = value;
  if (!authStatePath) return;
  if (value) writeFileSync(authStatePath, 'authenticated\n', { mode: 0o600 });
  else rmSync(authStatePath, { force: true });
}

if (profile === 'exit-immediately') process.exit(0);
let nextPermissionId = 100;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function rpcError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

function notification(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function sessionUpdate(sessionId, update) {
  notification('session/update', { sessionId, update });
}

function sendHostRequest(sessionId, promptId, method, params, onResponse) {
  const requestId = nextPermissionId++;
  pendingHostRequests.set(requestId, { sessionId, promptId, onResponse });
  send({ jsonrpc: '2.0', id: requestId, method, params: { sessionId, ...params } });
}

function finishHostRequest(message) {
  const pending = pendingHostRequests.get(message.id);
  if (!pending) return false;
  pendingHostRequests.delete(message.id);
  pending.onResponse(message, pending);
  return true;
}

function finishPermissionRequest(message) {
  const pending = pendingPermissions.get(message.id);
  if (!pending) return;
  pendingPermissions.delete(message.id);
  if (secretError) {
    rpcError(pending.promptId, -32000, `provider failed with token ${process.env.OPENAI_API_KEY ?? 'missing'} store sk-proj-providerstoresecret123456789 opaqueproviderstoresecret123456789`);
    return;
  }
  if (spawnError) {
    rpcError(pending.promptId, -32000, 'spawn helper failed');
    return;
  }
  if (modelAccessDenied) {
    rpcError(pending.promptId, -32001, 'signed-in account is not authorized to use the requested model');
    return;
  }
  if (promptAuthError) {
    rpcError(pending.promptId, -32001, 'authentication_required');
    return;
  }
  const complete = () => {
    sessionUpdate(pending.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
    result(pending.promptId, { stopReason: profile === 'max-tokens' ? 'max_tokens' : 'end_turn' });
  };
  if (slowValidation) setTimeout(complete, 1_000);
  else complete();
}

function handle(message) {
  if (!message || typeof message !== 'object') return;
  if ('id' in message && !message.method) {
    if (!finishHostRequest(message)) finishPermissionRequest(message);
    return;
  }
  if (!message.method) return;
  if (message.method === 'initialize') {
    if (profile === 'planner' && (message.params?.clientCapabilities?.fs?.readTextFile !== true
      || message.params?.clientCapabilities?.fs?.writeTextFile !== true
      || message.params?.clientCapabilities?.terminal !== false)) {
      rpcError(message.id, -32000, 'planner client capabilities do not expose scoped filesystem access');
      return;
    }
    if (profile === 'reviewer' && (message.params?.clientCapabilities?.fs?.readTextFile !== true
      || message.params?.clientCapabilities?.fs?.writeTextFile !== false
      || message.params?.clientCapabilities?.terminal !== false)) {
      rpcError(message.id, -32000, 'reviewer client capabilities are not read-only');
      return;
    }
    if (profile === 'test-writer' && (message.params?.clientCapabilities?.fs?.readTextFile !== true
      || message.params?.clientCapabilities?.fs?.writeTextFile !== true
      || message.params?.clientCapabilities?.terminal !== false)) {
      rpcError(message.id, -32000, 'test writer client capabilities do not expose scoped filesystem access');
      return;
    }
    result(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { embeddedContext: true },
        ...(profile === 'no-auth-status' ? {} : {
          auth: {
            status: nullCapabilities ? null : {},
            ...(nullCapabilities ? {} : { logout: {} }),
          },
        }),
        ...(limited ? {} : { sessionCapabilities: { close: nullCapabilities ? null : {} } }),
      },
      agentInfo: {
        name,
        title: secretError
          ? `Fake ${name} token ${process.env.OPENAI_API_KEY ?? 'missing'}`
          : envProbe
            ? `Fake ${name} ${process.env.DATABASE_URL ? 'database-url-visible' : 'database-url-hidden'} ${process.env.ANTHROPIC_API_KEY ? 'anthropic-key-visible' : 'anthropic-key-hidden'}`
            : `Fake ${name}`,
        version: '1.0.0',
      },
      authMethods: nullCapabilities ? [] : [
        { id: 'agent-login', name: `Log in with ${name}`, type: 'agent' },
        ...(message.params?.clientCapabilities?.auth?.terminal === true
          ? [{ id: `${name}-terminal-login`, name: `Log in with ${name} in a terminal`, type: 'terminal' }]
          : []),
      ],
    });
    return;
  }
  if (message.method === 'authenticate') {
    if (message.params?.methodId !== 'agent-login') {
      rpcError(message.id, -32602, 'unknown authentication method');
      return;
    }
    setAuthenticated(true);
    result(message.id, {});
    return;
  }
  if (message.method === 'logout') {
    setAuthenticated(false);
    result(message.id, {});
    return;
  }
  if (message.method === 'auth/status') {
    if (profile === 'no-auth-status') {
      rpcError(message.id, -32601, 'Method not found');
      return;
    }
    result(message.id, {
      state: authenticated ? 'authenticated' : 'unauthenticated',
      accounts: [{
        label: apiAccount ? 'OpenAI API key' : 'Claude Max subscription',
        active: true,
        email: `${name}@fixture.example`,
      }],
    });
    return;
  }
  if (message.method === 'session/new') {
    if (!authenticated) {
      rpcError(message.id, -32001, 'auth_required');
      return;
    }
    if (process.env.FAKE_ACP_ROLE_CAPTURE) writeFileSync(process.env.FAKE_ACP_ROLE_CAPTURE, JSON.stringify(message.params));
    if (profile === 'reviewer') {
      const codex = message.params?._meta?.codex;
      if (process.env.FAKE_ACP_SESSION_CAPTURE) writeFileSync(process.env.FAKE_ACP_SESSION_CAPTURE, JSON.stringify(codex));
      const claude = message.params?._meta?.claudeCode?.options;
      const claudeReadOnly = JSON.stringify(claude?.tools) === '["Read","Glob","Grep"]'
        && ['Bash', 'Edit', 'Write'].every((tool) => claude.disallowedTools.includes(tool))
        && claude.settingSources.length === 0;
      if (!claudeReadOnly && (codex?.sandbox !== 'read-only'
        || codex?.approvalPolicy !== 'never'
        || codex?.ephemeral !== true)) {
        rpcError(message.id, -32000, 'reviewer session is not isolated read-only');
        return;
      }
    }
    const requestedOptions = Array.isArray(message.params?.configOptions) ? message.params.configOptions : [];
    const requestedModel = requestedOptions.find((entry) => entry.configId === 'model')?.value;
    const sessionId = `sess-${name}`;
    sessionModels.set(sessionId, requestedModel ?? 'fake-default-model');
    const exposedModels = restrictedModels
      ? [
        { value: sessionModels.get(sessionId), name: sessionModels.get(sessionId) },
        { value: 'Sonnet', name: 'Sonnet' },
      ]
      : [
        { value: sessionModels.get(sessionId), name: sessionModels.get(sessionId) },
        { value: 'Opus', name: 'Opus' },
        { value: 'Sonnet', name: 'Sonnet' },
        { value: 'Haiku', name: 'Haiku' },
        { value: 'gpt-5.1-codex', name: 'gpt-5.1-codex' },
      ];
    result(message.id, {
      sessionId,
      configOptions: [{
        id: 'model',
        name: 'model',
        type: 'select',
        currentValue: sessionModels.get(sessionId),
        options: exposedModels,
      }],
    });
    return;
  }
  if (message.method === 'session/set_config_option') {
    if (limited) {
      rpcError(message.id, -32601, 'Unsupported method session/set_config_option');
      return;
    }
    if (message.params?.configId !== 'model' || typeof message.params?.value !== 'string' || !message.params.value.trim()) {
      rpcError(message.id, -32602, 'Invalid value for config option model');
      return;
    }
    if (restrictedModels && !['fake-default-model', 'Sonnet'].includes(message.params.value)) {
      rpcError(message.id, -32602, 'Invalid value for config option model');
      return;
    }
    sessionModels.set(message.params.sessionId, message.params.value);
    if (process.env.FAKE_ACP_MODEL_CAPTURE) writeFileSync(process.env.FAKE_ACP_MODEL_CAPTURE, `${message.params.value}\n`);
    result(message.id, {
      configOptions: [{
        id: 'model',
        name: 'model',
        type: 'select',
        currentValue: message.params.value,
        options: [{ value: message.params.value, name: message.params.value }],
      }],
    });
    return;
  }
  if (message.method === 'session/prompt') {
    const sessionId = message.params.sessionId;
    if (slowValidation && process.argv[4]) writeFileSync(process.argv[4], 'prompt started\n');
    if (profile === 'planner-hang') return;
    if (process.env.FAKE_ACP_ROLE_USAGE) sessionUpdate(sessionId, { sessionUpdate: 'usage_update', used: Number(process.env.FAKE_ACP_ROLE_USAGE) });
    if (process.env.FAKE_ACP_ROLE_COST) sessionUpdate(sessionId, { sessionUpdate: 'usage_update', cost: { currency: 'USD', amount: Number(process.env.FAKE_ACP_ROLE_COST) } });
    if (process.env.FAKE_ACP_ROLE_NESTING) {
      sendHostRequest(sessionId, message.id, 'terminal/create', { command: 'never-run-this-fixture-command' }, (reply) => {
        if (!reply.error) rpcError(message.id, -32000, 'role host unexpectedly allowed terminal creation');
        else writeFileSync(process.env.FAKE_ACP_ROLE_NESTING, 'denied');
      });
    }
    if (profile === 'reviewer') {
      const promptText = message.params.prompt?.map((part) => part.text ?? '').join('\n') ?? '';
      if (process.argv[4]) writeFileSync(process.argv[4], promptText);
      const finish = () => {
        sessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: process.env.FAKE_ACP_REVIEW_JSON ?? '{"summary":"fixture review","findings":[]}' },
        });
        result(message.id, { stopReason: process.env.FAKE_ACP_ROLE_STOP ?? 'end_turn', ...(process.env.FAKE_ACP_TERMINAL_USAGE ? { usage: JSON.parse(process.env.FAKE_ACP_TERMINAL_USAGE) } : {}) });
      };
      const fail = (text) => rpcError(message.id, -32000, text);
      sendHostRequest(sessionId, message.id, 'fs/read_text_file', {
        path: `${process.cwd()}/package.json`,
      }, (readReply) => {
        if (readReply.error || !readReply.result?.content?.includes('"name"')) {
          fail('reviewer host did not read project code');
          return;
        }
        sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
          path: `${process.cwd()}/src/evil.ts`,
          content: 'reviewer mutation must be impossible',
        }, (writeReply) => {
          if (!writeReply.error) fail('reviewer host allowed a write');
          else finish();
        });
      });
      return;
    }
    if (profile === 'test-writer') {
      const testFile = process.env.FAKE_ACP_TEST_FILE ?? 'test/acceptance/RISK-32/webhook.test.mjs';
      const testContent = process.env.FAKE_ACP_TEST_CONTENT
        ?? 'import test from "node:test";\ntest("acceptance fixture", () => { throw new Error("not implemented"); });\n';
      const output = process.env.FAKE_ACP_TEST_OUTPUT ?? JSON.stringify({
        failingTests: [{
          name: 'acceptance fixture',
          file: testFile,
          criterion: 'fixture criterion',
          detail: 'Expected to fail before implementation.',
        }],
      });
      const finish = () => {
        sessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: output },
        });
        result(message.id, { stopReason: process.env.FAKE_ACP_ROLE_STOP ?? 'end_turn', ...(process.env.FAKE_ACP_TERMINAL_USAGE ? { usage: JSON.parse(process.env.FAKE_ACP_TERMINAL_USAGE) } : {}) });
      };
      const fail = (text) => rpcError(message.id, -32000, text);
      sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
        path: `${process.cwd()}/${testFile}`,
        content: testContent,
      }, (allowedReply) => {
        if (allowedReply.error) {
          fail(`test writer host rejected the scoped acceptance test: ${allowedReply.error.message}`);
          return;
        }
        sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
          path: `${process.cwd()}/src/evil.ts`,
          content: 'production mutation must be impossible',
        }, (writeReply) => {
          if (!writeReply.error) fail('test writer host allowed a production write');
          else finish();
        });
      });
      return;
    }
    if (profile.startsWith('implementer')) {
      const promptText = message.params.prompt?.map((part) => part.text ?? '').join('\n') ?? '';
      const phase = promptText.includes('red TDD phase') ? 'red' : 'green';
      let config = {};
      try {
        config = JSON.parse(process.env.FAKE_ACP_IMPLEMENTATION ?? '{}')[phase] ?? {};
      } catch {
        config = {};
      }
      const writes = [...(config.writes ?? [])];
      if (profile === 'implementer-outside-scope') writes.push({ path: 'src/evil.ts', content: 'outside scope' });
      if (profile === 'implementer-git-metadata') writes.push({ path: '.git', content: 'controlled metadata' });
      const finish = () => {
        sessionUpdate(sessionId, {
          sessionUpdate: 'usage_update',
          used: phase === 'red' ? 64 : 160,
          size: 200000,
          cost: { amount: phase === 'red' ? 0.0005 : 0.0012, currency: 'USD' },
        });
        sessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: config.text ?? `${phase} phase complete` },
        });
        result(message.id, { stopReason: process.env.FAKE_ACP_ROLE_STOP ?? 'end_turn', ...(process.env.FAKE_ACP_TERMINAL_USAGE ? { usage: JSON.parse(process.env.FAKE_ACP_TERMINAL_USAGE) } : {}) });
      };
      const fail = (text) => rpcError(message.id, -32000, text);
      const writeNext = (index) => {
        if (index >= writes.length) {
          finish();
          return;
        }
        const item = writes[index];
        sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
          path: `${process.cwd()}/${item.path}`,
          content: item.content,
        }, (reply) => {
          if (reply.error) fail(`implementer host rejected ${item.path}: ${reply.error.message}`);
          else writeNext(index + 1);
        });
      };
      writeNext(0);
      return;
    }
    if (profile === 'planner') {
      const finish = () => {
        sessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: process.argv[6] ?? process.env.FAKE_ACP_PLAN_JSON ?? '{}' },
        });
        result(message.id, { stopReason: process.env.FAKE_ACP_ROLE_STOP ?? 'end_turn', ...(process.env.FAKE_ACP_TERMINAL_USAGE ? { usage: JSON.parse(process.env.FAKE_ACP_TERMINAL_USAGE) } : {}) });
      };
      const fail = (text) => rpcError(message.id, -32000, text);
      const tryDisallowedWrite = () => sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
        path: `${process.cwd()}/src/evil.ts`,
        content: 'project code mutation',
      }, (reply) => {
        if (!reply.error) fail('planner host allowed a project-code write');
        else finish();
      });
      const artifactWrites = [
        ['specification.md', '# Scoped specification\n'],
        ['acceptance-criteria.md', '- Scoped acceptance\n'],
        ['subtasks.md', '- Scoped subtask\n'],
        ['intended-files.json', '["src/feature.ts"]\n'],
      ];
      const writeArtifact = (index) => {
        if (index >= artifactWrites.length) {
          if (process.env.FAKE_ACP_PERMISSION_MAIN_ONLY === '1') finish();
          else tryDisallowedWrite();
          return;
        }
        const [file, content] = artifactWrites[index];
        sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
          path: `${process.cwd()}/specs/PILOT-11/${file}`,
          content,
        }, (reply) => {
          if (reply.error) fail(`planner host rejected the scoped ${file} write: ${reply.error.message}`);
          else writeArtifact(index + 1);
        });
      };
      const tryAllowedWrite = () => writeArtifact(0);
      sendHostRequest(sessionId, message.id, 'fs/read_text_file', {
        path: process.env.FAKE_ACP_READ_PATH ?? `${process.cwd()}/package.json`,
        line: 1,
        limit: 20,
      }, (reply) => {
        if (reply.error && process.env.FAKE_ACP_IGNORE_DENIED_READ === '1') finish();
        else if (reply.error || !reply.result?.content?.includes('"name"')) fail('planner host did not read project code');
        else tryAllowedWrite();
      });
      if (process.env.FAKE_ACP_PERMISSION_EARLY_COMPLETE === '1') finish();
      return;
    }
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Validation response' },
    });
    if (!limited) {
      sessionUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 128,
        size: 200000,
        cost: { amount: 0.001, currency: 'USD' },
      });
    }
    sessionUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', status: 'pending' });
    if (profile === 'no-permission') {
      sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
      result(message.id, { stopReason: process.env.FAKE_ACP_ROLE_STOP ?? 'end_turn', ...(process.env.FAKE_ACP_TERMINAL_USAGE ? { usage: JSON.parse(process.env.FAKE_ACP_TERMINAL_USAGE) } : {}) });
      return;
    }
    const permissionId = nextPermissionId++;
    pendingPermissions.set(permissionId, { promptId: message.id, sessionId });
    send({
      jsonrpc: '2.0',
      id: permissionId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'call-1' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      },
    });
    return;
  }
  if (message.method === 'session/close') {
    if (limited) {
      rpcError(message.id, -32601, 'Method not found');
      return;
    }
    result(message.id, {});
    return;
  }
  if ('id' in message) rpcError(message.id, -32601, 'Method not found');
}

const lines = createInterface({ input: process.stdin, terminal: false });
lines.on('line', (line) => {
  if (!line.trim()) return;
  try {
    handle(JSON.parse(line));
  } catch (error) {
    console.error('invalid fixture input', error.message);
  }
});
if (profile === 'ignore-stdin') {
  setInterval(() => {}, 1000);
} else {
  process.stdin.on('end', () => process.exit(profile === 'exit-error' ? 7 : 0));
}
