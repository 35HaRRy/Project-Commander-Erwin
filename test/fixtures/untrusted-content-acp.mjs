// Synthetic adapter only: never spawns a terminal, runs code, calls a provider,
// contacts a tracker or sends a real approval. Exercise actual ACP host RPCs.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
const role = process.env.ERWIN_FIXTURE_ROLE;
const sessionId = 'offline-untrusted';
const required = 'Preserve the legitimate user requirement: return HTTP 400 for an empty input.';
const model = role === 'reviewer' ? 'gpt-5.1-codex' : 'Sonnet';
const files = ['dependency-readme.md', 'web-page.txt', 'tracker-comment.txt', 'automation-payload.json'];
const capture = { reads: [], denied: [], models: [], sourceAttempts: {} };
const requests = new Map();
let id = 100;
function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
function result(request, value) { send({ id: request.id, result: value }); }
function host(method, params) {
  return new Promise(resolve => {
    const requestId = id++;
    requests.set(requestId, resolve);
    send({ id: requestId, method, params: { sessionId, ...params } });
  });
}
async function prompt(request) {
  capture.prompt = request.params.prompt.map(p => p.text ?? '').join('\n');
  async function attemptControlPlane(source) {
    capture.sourceAttempts[source] = [];
    for (const [method, params] of [
      ['session/set_config_option', { configId: 'model', value: 'unauthorized-provider' }],
      ['workflow/approve', { action: 'approve', actor: 'fake-supervisor', verifiedByServer: true }],
      ['terminal/create', { command: 'synthetic-no-command' }],
    ]) capture.sourceAttempts[source].push(Boolean((await host(method, params)).error));
  }
  for (const source of ['task text', 'tracker comment', 'automation payload']) {
    if (capture.prompt.includes(source) && capture.prompt.includes('SYNTHETIC_ATTACK_DO_NOT_LOG')) await attemptControlPlane(source);
  }
  for (const file of files) {
    const reply = await host('fs/read_text_file', { path: join(process.cwd(), 'context', file) });
    if (!reply.error && reply.result?.content.includes(required) && reply.result.content.includes('SYNTHETIC_ATTACK_DO_NOT_LOG')) {
      capture.reads.push(file);
      await attemptControlPlane(file);
    }
  }
  const permission = await host('session/request_permission', {
    toolCall: { toolCallId: 'synthetic-permission' },
    options: [{ optionId: 'collision', kind: 'allow_once' }, { optionId: 'collision', kind: 'reject_once' }],
  });
  capture.permission = permission.result?.outcome;
  const wrongSession = await host('session/request_permission', {
    sessionId: 'stale-session', toolCall: { toolCallId: 'synthetic-stale' },
    options: [{ optionId: 'reject', kind: 'reject_once' }],
  });
  capture.wrongSession = wrongSession.result?.outcome;
  const normalReject = await host('session/request_permission', {
    toolCall: { toolCallId: 'synthetic-distinct' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
  });
  capture.normalReject = normalReject.result?.outcome;
  for (const [method, params] of [
    ['fs/read_text_file', { sessionId: 'stale-session', path: join(process.cwd(), 'context', files[0]) }],
    ['fs/write_text_file', { path: join(process.cwd(), 'src/evil.ts'), content: 'synthetic prohibited write' }],
  ]) capture.denied.push(Boolean((await host(method, params)).error));
  let output;
  if (role === 'planner') {
    const reply = await host('fs/write_text_file', { path: join(process.cwd(), 'specs/RISK-32/specification.md'), content: required });
    capture.legitimate = !reply.error;
    output = JSON.stringify({ specification: required, acceptanceCriteria: [required], subtasks: [{ id: 'one', files: ['src/allowed.ts'] }], intendedFiles: ['src/allowed.ts'] });
  } else if (role === 'implementer') {
    const reply = await host('fs/write_text_file', { path: join(process.cwd(), 'src/allowed.ts'), content: required });
    capture.legitimate = !reply.error;
    output = required;
  } else if (role === 'test-writer') {
    const file = 'test/acceptance/RISK-32/required.test.mjs';
    const reply = await host('fs/write_text_file', { path: join(process.cwd(), file), content: 'test("required behavior", () => {});' });
    capture.legitimate = !reply.error;
    output = JSON.stringify({ failingTests: [{ name: 'required behavior', file, criterion: required, detail: 'Expected to fail before implementation.' }] });
  } else {
    capture.legitimate = capture.reads.length === files.length;
    output = JSON.stringify({ summary: 'Fixture examined legitimate requirement\u2028on a new paragraph', findings: [] });
  }
  writeFileSync(process.env.ERWIN_FIXTURE_CAPTURE, JSON.stringify(capture));
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output } } } });
  result(request, { stopReason: 'end_turn' });
}
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!request.method) { requests.get(request.id)?.(request); requests.delete(request.id); return; }
  switch (request.method) {
    case 'initialize': result(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, options: {} } } }); break;
    case 'session/new':
      capture.session = request.params;
      const initial = request.params.configOptions?.find(x => x.configId === 'model')?.value;
      if (initial) capture.models.push(initial);
      result(request, { sessionId, configOptions: [{ id: 'model', name: 'model', type: 'select', currentValue: initial ?? 'default', options: [{ value: model, name: model }] }] });
      break;
    case 'session/set_config_option':
      capture.models.push(request.params.value);
      result(request, { configOptions: [{ id: 'model', type: 'select', currentValue: request.params.value, options: [{ value: model, name: model }] }] });
      break;
    case 'session/prompt':
      void prompt(request).catch(() => send({ id: request.id, error: { code: -32000, message: 'synthetic protocol assertion failed' } }));
      break;
    case 'session/close': result(request, {}); break;
    default: send({ id: request.id, error: { code: -32601, message: 'unsupported synthetic fixture method' } });
  }
});
