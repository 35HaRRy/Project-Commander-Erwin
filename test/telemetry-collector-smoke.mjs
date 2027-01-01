process.env.ERWIN_NATIVE_FIXTURE_HARNESS = 'isolated-ci';
await import('./fixtures/native-transport-preload.mjs');
// Explicit offline fixture smoke test. Pass a trusted local otelcol executable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AcpClient } from '../dist/acp-client.js';
import { ClaudeTelemetryBridge, configureClaudeTelemetryBridge } from '../dist/claude-telemetry.js';
import { TelemetryExporter, withActivityTelemetry, emitLeadTransition } from '../dist/telemetry.js';

const collectorPath = process.argv[2];
assert.ok(collectorPath, 'Pass an installed OpenTelemetry Collector executable');
const temp = await mkdtemp(join(tmpdir(), 'erwin-collector-fixture-'));
const probe = createServer();
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const received = [];
const sink = createHttpServer(async (request, response) => {
  const chunks = [];
  for await (const part of request) chunks.push(part);
  received.push(JSON.parse(Buffer.concat(chunks).toString()));
  response.end('{}');
});
await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkPort = sink.address().port;
const config = join(temp, 'collector.yml');
await writeFile(config, `receivers:\n  otlp:\n    protocols:\n      http:\n        endpoint: 127.0.0.1:${port}\nexporters:\n  otlphttp:\n    endpoint: http://127.0.0.1:${sinkPort}\n    encoding: json\n    compression: none\n    retry_on_failure:\n      enabled: false\n    sending_queue:\n      enabled: false\nservice:\n  telemetry:\n    metrics:\n      level: none\n  pipelines:\n    traces:\n      receivers: [otlp]\n      exporters: [otlphttp]\n`);
// No credentials or externally configured exporters. The subprocesses only
// use the local collector and the synthetic fixture, never a real provider.
const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
const collector = spawn(collectorPath, ['--config', config], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
collector.stdout.on('data', (chunk) => { output += chunk.toString(); });
collector.stderr.on('data', (chunk) => { output += chunk.toString(); });
const closed = once(collector, 'close');
const bridge = new ClaudeTelemetryBridge();
try {
  for (let i = 0; !output.includes('Everything is ready') && i < 100; i++) {
    assert.equal(collector.exitCode, null, output);
    await delay(100);
  }
  assert.ok(output.includes('Everything is ready'), output);
  await bridge.start();
  configureClaudeTelemetryBridge(bridge);
  const exporter = new TelemetryExporter(`http://127.0.0.1:${port}/v1/traces`);
  const run = { jiraKey: 'SYNTHETIC-7', run: 2, workflowId: 'lead/SYNTHETIC-7/2', executionId: '44444444-4444-4444-8444-444444444444' };
  const injected = 'SYNTHETIC_PROMPT_SECRET_203';
  await withActivityTelemetry(exporter, { ...run, activity: 'produceTaskPlan', stepNumber: 4, attempt: 1 }, async () => {
    emitLeadTransition(run, 4, 'plan', 'started', false);
    const client = await AcpClient.start({ command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-acp-native-telemetry.mjs', import.meta.url))], cwd: temp, env, telemetryRole: 'planner', telemetryProvider: 'claude-code' });
    try {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const session = await client.request('session/new', { cwd: temp, mcpServers: [] });
      await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: injected }] });
    } finally { await client.shutdown(); }
  });
  await exporter.flush();
  assert.equal(exporter.dropped, 0);
  const spans = () => received.flatMap((batch) => batch.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
  for (let i = 0; !spans().some((span) => span.name === 'claude.api_request') && i < 100; i++) await delay(100);
  const all = spans();
  for (const name of ['lead.activity', 'lead.step.started', 'acp.prompt', 'claude.api_request']) assert.ok(all.some((span) => span.name === name), `collector missing ${name}`);
  assert.equal(JSON.stringify(received).includes(injected), false);
  const traceIds = all.map((span) => span.traceId);
  assert.ok(traceIds.length >= 4);
  assert.equal(new Set(traceIds).size, 1);
  const adapterId = (span) => span.attributes.find((attribute) => attribute.key === 'erwin.adapter_session.id')?.value?.stringValue;
  const acp = adapterId(all.find((span) => span.name === 'acp.prompt'));
  assert.ok(acp);
  assert.equal(acp, adapterId(all.find((span) => span.name === 'claude.api_request')));
  assert.equal(all.some((span) => span.attributes.some((attribute) => attribute.key === 'erwin.task.id')), false);
  console.log(JSON.stringify({ fixture: 'synthetic ACP/native log, actual local collector', traceCount: new Set(traceIds).size, spanCount: traceIds.length, dropped: exporter.dropped, promptExported: false }));
} finally {
  configureClaudeTelemetryBridge(undefined);
  await bridge.close();
  if (collector.exitCode === null) collector.kill();
  await closed;
  await new Promise((resolve) => sink.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
