import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { TelemetryExporter, withActivityTelemetry, emitLeadTransition, currentTelemetry, digestIdentifier, telemetryFromEnv } from '../dist/telemetry.js';
import { recordStart, recordOutcome } from '../dist/events.js';
import { AcpClient } from '../dist/acp-client.js';
import { fileURLToPath } from 'node:url';

const run = { jiraKey: 'ALPHA-7', run: 2, workflowId: 'lead/ALPHA-7/2', executionId: '44444444-4444-4444-8444-444444444444' };
const spans = (batches) => batches.flatMap((p) => p.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
const attribute = (span, key) => span.attributes.find((a) => a.key === key)?.value;

test('OTLP export correlates a real Run and nested events, excludes invented Task IDs and prompt payloads', async () => {
  const batches = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body)); return new Response('{}');
  });
  await withActivityTelemetry(exporter, { ...run, projectKey: 'ALPHA', stepNumber: 4, activity: 'produceTaskPlan', attempt: 1 }, async () => {
    assert.equal(currentTelemetry().run.jiraKey, run.jiraKey);
    let insertedStart = false;
    let insertedOutcome = false;
    const pool = { query: async (sql) => {
      if (sql.includes('RETURNING step')) {
        if (insertedOutcome) return { rowCount: 0, rows: [] };
        insertedOutcome = true;
        return { rowCount: 1, rows: [{ step: 'plan', duration_ms: 123 }] };
      }
      if (insertedStart) return { rowCount: 0, rows: [] };
      insertedStart = true; return { rowCount: 1, rows: [] };
    } };
    await recordStart(pool, run, 4, 'plan', false);
    await recordStart(pool, run, 4, 'plan', false);
    await recordOutcome(pool, run, 4, 'succeeded', 'DETAIL_SECRET', false);
    await recordOutcome(pool, run, 4, 'succeeded', 'DETAIL_SECRET', false);
    const client = AcpClient.start({
      telemetryRole: 'planner', telemetryProvider: 'claude-code',
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url)), 'full'],
      cwd: process.cwd(), env: process.env,
    });
    try {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const session = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] });
      await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'PROMPT_SECRET_123' }] }).catch(() => undefined);
    } finally { await client.shutdown(); }
  });
  await exporter.flush();
  const emitted = spans(batches);
  assert.ok(emitted.length >= 5);
  assert.equal(new Set(emitted.map((x) => x.traceId)).size, 1);
  assert.ok(emitted.some((x) => x.name === 'lead.step.succeeded' && attribute(x, 'erwin.duration_ms')?.intValue === '123'));
  assert.ok(emitted.some((x) => x.name === 'acp.prompt'));
  assert.ok(emitted.some((x) => attribute(x, 'erwin.session.id')));
  assert.ok(emitted.every((x) => attribute(x, 'erwin.task.reference')?.stringValue === 'ALPHA-7'));
  assert.equal(emitted.some((x) => attribute(x, 'erwin.task.id')), false);
  assert.equal(JSON.stringify(batches).includes('PROMPT_SECRET_123'), false);
  assert.equal(JSON.stringify(batches).includes('DETAIL_SECRET'), false);
  assert.equal(emitted.filter((x) => x.name === 'lead.step.started').length, 1);
  assert.equal(emitted.filter((x) => x.name === 'lead.step.succeeded').length, 1);
  assert.ok(emitted.some((x) => attribute(x, 'erwin.provider')?.stringValue === 'claude-code'));
  assert.equal(digestIdentifier('secret'), digestIdentifier('secret'));
});

test('collector failure and invalid endpoint cannot interrupt business operation', async () => {
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async () => { throw new Error('collector unavailable'); });
  assert.equal(await withActivityTelemetry(exporter, { ...run, activity: 'check', attempt: 2 }, async () => 42), 42);
  await exporter.flush();
  assert.equal(exporter.dropped, 1);
  const disabled = new TelemetryExporter('http://credentials:secret@example.test/v1/traces');
  assert.equal(disabled.enabled, false);
});

test('retries share Run identity but retain their distinct attempted activity and stable authoritative event span IDs', async () => {
  const batches = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body)); return new Response('{}');
  });
  for (const attempt of [1, 2]) {
    await withActivityTelemetry(exporter, { ...run, activity: 'simulateStep', stepNumber: 4, attempt }, async () => {
      if (attempt === 1) emitLeadTransition(run, 4, 'plan', 'succeeded', true, 10);
      else assert.equal(currentTelemetry().run.attempt, 2);
    });
  }
  await exporter.flush();
  const result = spans(batches);
  assert.equal(result.filter((x) => x.name === 'lead.step.succeeded').length, 1);
  assert.equal(new Set(result.map((x) => x.traceId)).size, 1);
  assert.equal(new Set(result.map((x) => x.spanId)).size, result.length);
});
 
test('real HTTP receiver receives valid OTLP paths, activity and ACP spans; default disabled and empty override fallback', async (t) => {
  const received = [];
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    received.push({ path: request.url, contentType: request.headers['content-type'], body: JSON.parse(Buffer.concat(parts).toString()) });
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const exporter = telemetryFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:' + server.address().port, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '' });
  assert.equal(exporter.enabled, true);
  assert.equal(telemetryFromEnv({}).enabled, false);
  assert.equal(telemetryFromEnv({ OTEL_SDK_DISABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' }).enabled, false);
  await withActivityTelemetry(exporter, { ...run, activity: 'produceTaskPlan', projectKey: 'ALPHA', activityId: '17', attempt: 1, stepNumber: 4, taskId: 'provided-test-task-id' }, async () => {
    emitLeadTransition(run, 4, 'plan', 'started', false);
    const client = AcpClient.start({ command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url)), 'full'], cwd: process.cwd(), env: process.env, telemetryRole: 'planner', telemetryProvider: 'claude-code' });
    try {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const session = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] });
      await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'confidential-prompt' }] }).catch(() => undefined);
    } finally { await client.shutdown(); }
    emitLeadTransition(run, 4, 'plan', 'succeeded', false, 10);
  });
  await Promise.all([exporter.flush(), exporter.flush()]);
  assert.ok(received.length > 0);
  assert.ok(received.every((r) => r.path === '/v1/traces' && r.contentType === 'application/json'));
  const all = spans(received.map((r) => r.body));
  assert.ok(all.length > 5);
  assert.ok(all.every((s) => attribute(s, 'erwin.task.id')?.stringValue === 'provided-test-task-id'));
  assert.ok(all.every((s) => /^[a-f0-9]{32}$/.test(s.traceId) && /^[a-f0-9]{16}$/.test(s.spanId)));
  assert.equal(new Set(all.map((s) => s.spanId)).size, all.length);
  assert.equal(new Set(all.map((s) => s.traceId)).size, 1);
  assert.ok(all.some((s) => s.name === 'acp.prompt' && attribute(s, 'erwin.session.id') && attribute(s, 'erwin.prompt.id')));
  assert.equal(JSON.stringify(received).includes('confidential-prompt'), false);
});

test('native Claude log relay associates ACP process to Run and strips bodies, secrets, resource metadata and unapproved event types', async (t) => {
  const { ClaudeTelemetryBridge } = await import('../dist/claude-telemetry.js');
  const bridge = new ClaudeTelemetryBridge();
  await bridge.start();
  t.after(() => bridge.close());
  const batches = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body)); return new Response('{}');
  });
  const key = (attr, value) => ({ key: attr, value: { stringValue: value } });
  await withActivityTelemetry(exporter, { ...run, activity: 'produceTaskPlan', attempt: 1 }, async () => {
    const session = bridge.createSession(currentTelemetry(), { OTEL_LOG_USER_PROMPTS: '1', OTEL_EXPORTER_OTLP_HEADERS: 'secret-header', PATH: 'fake-path' }, 'planner');
    assert.equal(session.env.OTEL_LOG_USER_PROMPTS, '0');
    assert.equal(session.env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
    assert.equal(session.env.PATH, 'fake-path');
    assert.match(session.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, /^http:\/\/127\.0\.0\.1:/);
    const event = (kind) => ({ body: { stringValue: 'private-prompt-body' }, attributes: [
      key('event.name', kind), key('session.id', 'actual-session-secret'), key('prompt.id', 'actual-prompt-secret'),
      key('tool_use_id', 'actual-tool-secret'), key('duration_ms', '12'), key('input_tokens', '42'),
      key('output_tokens', '7'), key('raw_input', 'raw-input-secret'), key('error', 'credential-secret'),
    ] });
    const response = await fetch(session.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        resourceLogs: [{ resource: { attributes: [key('user.email', 'email-secret')] }, scopeLogs: [{ logRecords: [
          'session_start', 'user_prompt', 'api_request', 'tool_decision', 'tool_result', 'compaction', 'api_error',
          'session_end', 'api_request_body',
        ].map(event) }] }],
      }),
    });
    assert.equal(response.status, 200);
    session.close();
    const after = await fetch(session.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(after.status, 404);
  });
  await exporter.flush();
  const all = spans(batches);
  const native = all.filter((s) => s.name.startsWith('claude.'));
  assert.equal(native.length, 8);
  assert.ok(native.every((s) => attribute(s, 'erwin.adapter_session.id') && attribute(s, 'erwin.session.id')));
  assert.ok(native.some((s) => s.name === 'claude.compaction'));
  assert.ok(native.some((s) => s.name === 'claude.api_request' && attribute(s, 'erwin.usage.output_tokens.sample')?.intValue === '7'));
  for (const secret of ['private-prompt-body', 'actual-session-secret', 'actual-prompt-secret', 'actual-tool-secret', 'raw-input-secret', 'credential-secret', 'email-secret']) assert.equal(JSON.stringify(all).includes(secret), false);
});

test('worker activity wrapper correlates actual Run arguments, step and Temporal attempt without changing result or throwing on absent metadata', async () => {
  const { withWorkerTelemetry } = await import('../dist/worker-telemetry.js');
  const batches = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body)); return new Response('{}');
  });
  const activities = {
    async produceTaskPlan(run, index) {
      return { reference: run.jiraKey, index, trace: currentTelemetry()?.run };
    },
  };
  const wrapped = withWorkerTelemetry(activities, exporter, () => ({ activityId: 'native-activity-1', attempt: 3 }));
  const result = await wrapped.produceTaskPlan(run, 4, 'never-export-this');
  assert.equal(result.reference, run.jiraKey);
  assert.equal(result.trace.projectKey, 'ALPHA');
  assert.equal(result.trace.stepNumber, 4);
  assert.equal(result.trace.attempt, 3);
  const missing = withWorkerTelemetry(activities, exporter, () => { throw new Error('no Temporal context'); });
  assert.equal((await missing.produceTaskPlan(run, 4, 'never-export-this')).reference, run.jiraKey);
  await exporter.flush();
  const all = spans(batches);
  assert.equal(all.length, 1);
  assert.equal(attribute(all[0], 'erwin.activity.id').stringValue, 'native-activity-1');
  assert.equal(attribute(all[0], 'erwin.attempt').intValue, '3');
  assert.equal(JSON.stringify(all).includes('never-export-this'), false);
});

test('one launched Claude ACP process joins its native logs despite differing provider identifiers', async (t) => {
  const { ClaudeTelemetryBridge, configureClaudeTelemetryBridge } = await import('../dist/claude-telemetry.js');
  const bridge = new ClaudeTelemetryBridge();
  await bridge.start();
  configureClaudeTelemetryBridge(bridge);
  t.after(async () => { configureClaudeTelemetryBridge(undefined); await bridge.close(); });
  const batches = [];
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async (_url, options) => {
    batches.push(JSON.parse(options.body)); return new Response('{}');
  });
  await withActivityTelemetry(exporter, { ...run, activity: 'produceTaskPlan', attempt: 1 }, async () => {
    const client = AcpClient.start({
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/fake-acp-native-telemetry.mjs', import.meta.url))],
      cwd: process.cwd(), env: process.env, telemetryRole: 'planner', telemetryProvider: 'claude-code',
    });
    try {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const session = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] });
      await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'secret ACP prompt' }] });
    } finally { await client.shutdown(); }
  });
  await exporter.flush();
  const all = spans(batches);
  const acp = all.find((x) => x.name === 'acp.prompt');
  const native = all.find((x) => x.name === 'claude.api_request');
  assert.ok(acp && native);
  assert.equal(acp.traceId, native.traceId);
  assert.deepEqual(attribute(acp, 'erwin.adapter_session.id'), attribute(native, 'erwin.adapter_session.id'));
  assert.notDeepEqual(attribute(acp, 'erwin.session.id'), attribute(native, 'erwin.session.id'));
  assert.equal(JSON.stringify(all).includes('secret ACP prompt'), false);
});

