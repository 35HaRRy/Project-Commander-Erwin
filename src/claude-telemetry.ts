import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { emitTelemetry, type EventFields, type TelemetryScope } from './telemetry.js';

const allowedEvents = {
  session_start: 'claude.session.start',
  session_end: 'claude.session.end',
  user_prompt: 'claude.prompt',
  api_request: 'claude.api_request',
  api_error: 'claude.api_error',
  tool_decision: 'claude.tool.decision',
  tool_result: 'claude.tool.result',
  compaction: 'claude.compaction',
} as const;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function attributes(value: unknown): Map<string, unknown> {
  const result = new Map<string, unknown>();
  for (const raw of array(value)) {
    const pair = object(raw); const v = object(pair?.value);
    if (!pair || typeof pair.key !== 'string' || !v) continue;
    const item = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
    result.set(pair.key, item);
  }
  return result;
}
function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Accept native Claude OTLP log batches only on an in-process loopback endpoint.
 * Never forward original records, resource attributes, log body, or string payloads.
 * Everything outside the explicit structural fields is discarded.
 */
export function ingestClaudeLogs(body: unknown, scope: TelemetryScope, role?: EventFields['role'], adapterSessionId?: string, roleVersion?: EventFields['roleVersion']): number {
  let count = 0;
  for (const resource of array(object(body)?.resourceLogs)) {
    for (const item of array(object(resource)?.scopeLogs)) {
      for (const raw of array(object(item)?.logRecords)) {
        const record = object(raw);
        const data = attributes(record?.attributes);
        const eventName = text(data.get('event.name')) ?? text(record?.eventName);
        const name = eventName?.replace(/^claude_code\./, '');
        if (!name || !Object.hasOwn(allowedEvents, name)) continue;
        const event = allowedEvents[name as keyof typeof allowedEvents];
        const success = data.get('success');
        const decision = data.get('decision');
        emitTelemetry(event, {
          role, roleVersion, provider: 'claude-code', adapterSessionId,
          sessionId: text(data.get('session.id')), promptId: text(data.get('prompt.id')), toolId: text(data.get('tool_use_id')),
          sourceTimeUnixNano: record?.timeUnixNano, durationMs: number(data.get('duration_ms')), usageTokens: number(data.get('input_tokens')),
          outputTokenSample: number(data.get('output_tokens')), contextTokens: number(data.get('post_tokens')),
          outcome: event === 'claude.api_error' || success === false || success === 'false' ? 'failure'
            : decision === 'reject' || decision === 'deny' ? 'denied'
              : decision === 'accept' || decision === 'allow' ? 'allowed'
                : success === true || success === 'true' ? 'success' : undefined,
        }, scope);
        count++;
      }
    }
  }
  return count;
}
interface NativeSession {
  env: NodeJS.ProcessEnv;
  correlationId: string;
  close(): void;
}
export class ClaudeTelemetryBridge {
  private readonly sessions = new Map<string, { scope: TelemetryScope; role?: EventFields['role']; roleVersion?: EventFields['roleVersion']; correlationId: string }>();
  private server: Server | undefined;
  private port: number | undefined;

  async start(): Promise<void> {
    const server = createServer({ requestTimeout: 3_000, headersTimeout: 3_000 }, (request, response) => {
      const path = /^\/([a-f0-9]{32})\/v1\/logs$/.exec(request.url ?? '');
      const registration = path ? this.sessions.get(path[1]) : undefined;
      if (!registration || request.method !== 'POST' || !(request.headers['content-type'] ?? '').startsWith('application/json')) {
        response.statusCode = 404; response.end(); request.resume(); return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      request.on('data', (part: Buffer) => {
        size += part.length;
        if (size > 1_048_576) { response.statusCode = 413; response.end(); request.destroy(); return; }
        chunks.push(part);
      });
      request.on('error', () => { /* best-effort, never log bodies */ });
      request.on('end', () => {
        try {
          ingestClaudeLogs(JSON.parse(Buffer.concat(chunks).toString('utf8')), registration.scope, registration.role, registration.correlationId, registration.roleVersion);
          response.setHeader('content-type', 'application/json'); response.end('{}');
        } catch { response.statusCode = 400; response.end(); }
      });
    });
    server.maxConnections = 32;
    // Do not interrupt execution if local telemetry cannot bind.
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      this.port = address && typeof address !== 'string' ? address.port : undefined;
      server.unref();
      this.server = server;
    } catch { this.port = undefined; server.close(); }
  }
  createSession(scope: TelemetryScope | undefined, original: NodeJS.ProcessEnv, role?: EventFields['role'], roleVersion?: EventFields['roleVersion']): NativeSession | undefined {
    if (!scope || !this.port || this.sessions.size >= 128) return;
    const token = randomBytes(16).toString('hex');
    const correlationId = randomBytes(16).toString('hex');
    this.sessions.set(token, { scope, role, roleVersion, correlationId });
    // Do not inherit alternate collectors, content gates, auth headers or beta telemetry.
    const env = Object.fromEntries(Object.entries(original).filter(([key]) => !key.startsWith('OTEL_') && !key.startsWith('CLAUDE_CODE_OTEL_')
      && !key.startsWith('BETA_TRACING_') && !key.startsWith('ENABLE_ENHANCED_TELEMETRY') && !key.startsWith('ENABLE_BETA_TRACING')));
    Object.assign(env, {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '0',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${this.port}/${token}/v1/logs`,
      OTEL_LOG_USER_PROMPTS: '0',
      OTEL_LOG_ASSISTANT_RESPONSES: '0',
      OTEL_LOG_TOOL_DETAILS: '0',
      OTEL_LOG_TOOL_CONTENT: '0',
      OTEL_LOG_MANAGED_SETTINGS: '0',
      OTEL_LOG_RAW_API_BODIES: '0',
      OTEL_METRICS_INCLUDE_ACCOUNT_UUID: 'false',
      OTEL_METRICS_INCLUDE_REPOSITORY: 'false',
      OTEL_LOGS_EXPORT_INTERVAL: '1000',
    });
    return { env, correlationId, close: () => { this.sessions.delete(token); } };
  }
  async close(): Promise<void> {
    this.sessions.clear();
    this.port = undefined;
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
  }
}
let activeBridge: ClaudeTelemetryBridge | undefined;
export function configureClaudeTelemetryBridge(bridge: ClaudeTelemetryBridge | undefined): void { activeBridge = bridge; }
export function createClaudeTelemetrySession(scope: TelemetryScope | undefined, environment: NodeJS.ProcessEnv, role?: EventFields['role'], roleVersion?: EventFields['roleVersion']): NativeSession | undefined {
  try { return activeBridge?.createSession(scope, environment, role, roleVersion); } catch { return undefined; }
}
