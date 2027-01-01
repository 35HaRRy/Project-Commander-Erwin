import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { RunIdentity, Step } from './contracts';

type Scalar = string | number | boolean;
type Attributes = Record<string, Scalar | undefined>;
type OtlpValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: OtlpValue }[];
  status: { code: number };
}

function attributeValue(value: Scalar): OtlpValue {
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: value };
}
function attributeList(values: Attributes): OtlpSpan['attributes'] {
  return Object.entries(values).flatMap(([key, value]) =>
    value === undefined || (typeof value === 'number' && !Number.isFinite(value)) ? [] : [{ key, value: attributeValue(value) }]);
}
function endpoint(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    return url.href;
  } catch { return; }
}

/** Opt-in, bounded, lossy OTLP/HTTP JSON exporter. Never affects authoritative state.
 * No automatic retry: a collector may accept a batch before the response is lost.
 */
export class TelemetryExporter {
  readonly enabled: boolean;
  readonly endpoint: string | undefined;
  dropped = 0;
  private queue: OtlpSpan[] = [];
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  constructor(url?: string, private readonly send: typeof fetch = fetch) {
    this.endpoint = endpoint(url);
    this.enabled = Boolean(this.endpoint);
  }
  enqueue(span: OtlpSpan): void {
    if (!this.enabled) return;
    if (this.queue.length >= 256) { this.dropped++; return; }
    this.queue.push(span);
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 200);
      this.timer.unref();
    }
  }
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (!this.endpoint) return;
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.drain();
    try { await this.inFlight; }
    finally { this.inFlight = undefined; }
  }
  private async drain(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.splice(0, 64);
      try {
        const response = await this.send(this.endpoint!, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(2_000),
          body: JSON.stringify({ resourceSpans: [{
            resource: { attributes: attributeList({ 'service.name': 'pc-erwin', 'telemetry.sdk.name': 'pc-erwin-otlp-http' }) },
            scopeSpans: [{ scope: { name: 'pc-erwin.run', version: '1' }, spans: batch }],
          }] }),
        });
        if (!response.ok) this.dropped += batch.length;
        await response.body?.cancel().catch(() => undefined);
      } catch { this.dropped += batch.length; }
    }
  }
}

export function telemetryFromEnv(env: NodeJS.ProcessEnv): TelemetryExporter {
  const general = endpoint(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const specific = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || undefined;
  const url = specific ?? (general ? general.replace(/\/$/, '') + '/v1/traces' : undefined);
  return new TelemetryExporter(env.OTEL_SDK_DISABLED === 'true' ? undefined : url);
}

// Domain identifiers are existing, not invented. Provider-originated opaque identifiers
// are hashed because an arbitrary provider response must never become an exported payload.
export function digestIdentifier(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/.test(value) ? value : undefined;
}
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
export function opaqueId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000 ? digestIdentifier(value) : undefined;
}
export interface RunTelemetryContext extends RunIdentity {
  taskId?: string;
  projectKey?: string;
  activity: string;
  activityId?: string;
  attempt?: number;
  stepNumber?: number;
}
export interface TelemetryScope {
  exporter: TelemetryExporter;
  run: RunTelemetryContext;
  traceId: string;
  spanId: string;
}
const context = new AsyncLocalStorage<TelemetryScope>();
export function currentTelemetry(): TelemetryScope | undefined { return context.getStore(); }
function common(run: RunTelemetryContext): Attributes {
  return {
    'erwin.task.reference': safeId(run.jiraKey), 'erwin.task.id': safeId(run.taskId),
    'erwin.project.key': safeId(run.projectKey), 'erwin.run': positiveInteger(run.run),
    'erwin.workflow.id': safeId(run.workflowId), 'erwin.execution.id': safeId(run.executionId),
    'erwin.activity.id': safeId(run.activityId), 'erwin.activity.name': safeId(run.activity),
    'erwin.attempt': positiveInteger(run.attempt), 'erwin.step.number': positiveInteger(run.stepNumber),
  };
}
type EventName = 'lead.step.started' | 'lead.step.succeeded' | 'lead.step.failed' | 'lead.step.cancelled' | 'lead.step.rejected'
  | 'workspace.checkpoint.saved' | 'workspace.checkpoint.validated' | 'workspace.checkpoint.restored'
  | 'lead.role.rejected' | 'lead.role.validated'
  | 'lead.skill.invoked' | 'lead.skill.verified'
  | 'lead.step.held' | 'lead.step.released' | 'lead.step.abandoned'
  | 'lead.capacity.decision' | 'lead.apps-policy.admission'
  | 'lead.approval.decision' | 'lead.budget.settlement' | 'lead.memory.proposal'
  | 'acp.session.start' | 'acp.session.end' | 'acp.request' | 'acp.prompt' | 'acp.api_error'
  | 'acp.tool.decision' | 'acp.tool.result' | 'acp.tool.call' | 'acp.compaction' | 'acp.usage'
  | 'claude.session.start' | 'claude.session.end' | 'claude.prompt' | 'claude.api_request'
  | 'claude.api_error' | 'claude.tool.decision' | 'claude.tool.result' | 'claude.compaction';
export interface EventFields {
  sessionId?: string;
  adapterSessionId?: string;
  role?: 'planner' | 'implementer' | 'reviewer' | 'test-writer' | 'validation' | 'subscription-auth';
  roleVersion?: '1.0.0';
  skillName?: 'planner-clarity@1.0.0' | 'implementer-red@1.0.0' | 'implementer-green@1.0.0' | 'review-acceptance@1.0.0';
  roleReason?: 'risk-scope-expanded' | 'risk-scope-unverified' | 'version-invalid' | 'definition-invalid' | 'model-invalid' | 'tool-denied' | 'nesting-denied' | 'input-schema-invalid' | 'output-schema-invalid' | 'budget-unavailable' | 'prompt-limit' | 'tool-limit' | 'context-limit' | 'output-limit' | 'cost-limit' | 'stop-limit' | 'time-limit';
  provider?: 'claude-code' | 'codex';
  promptId?: string;
  toolId?: string;
  rpcMethod?: 'initialize' | 'session/new' | 'session/prompt' | 'session/close' | 'session/set_model' | 'session/set_config_option' | 'session/request_permission' | 'fs/read_text_file' | 'fs/write_text_file' | 'other';
  outcome?: 'success' | 'failure' | 'cancelled' | 'pending' | 'in_progress' | 'completed' | 'failed' | 'rejected' | 'allowed' | 'denied';
  stepNumber?: number;
  step?: Step;
  workspaceStep?: 'implement-red' | 'implement-green' | 'test-writer' | 'child';
  workspaceChildId?: string;
  simulated?: boolean;
  durationMs?: number;
  sourceTimeUnixNano?: unknown;
  usageTokens?: number;
  outputTokenSample?: number;
  contextTokens?: number;
  costMicros?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  count?: number;
}
function metric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
// OTLP JSON encodes uint64 nanoseconds as decimal strings. Reject unknown
// types (including lossy JS numbers), zero/unset, overlong input and timestamps
// more than five minutes ahead of our worker clock.
function sourceTimestamp(value: unknown, receipt: bigint): bigint {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value)) return receipt;
  const source = BigInt(value);
  return source <= 0xffffffffffffffffn && source <= receipt + 300_000_000_000n ? source : receipt;
}
export function emitTelemetry(name: EventName, fields: EventFields = {}, scope = currentTelemetry(), stableKey?: string): void {
  if (!scope?.exporter.enabled) return;
  try {
    const receipt = BigInt(Date.now()) * 1_000_000n;
    const end = sourceTimestamp(fields.sourceTimeUnixNano, receipt);
    const duration = metric(fields.durationMs) ?? 0;
    // Bound before converting to integer nanoseconds so extreme finite duration
    // values cannot overflow or produce a start before the Unix epoch.
    const durationNs = BigInt(Math.floor(Math.min(duration, Number(end) / 1_000_000) * 1_000_000));
    const start = durationNs >= end ? 0n : end - durationNs;
    scope.exporter.enqueue({
      traceId: scope.traceId, spanId: stableKey ? digestIdentifier(stableKey).slice(0, 16) : randomBytes(8).toString('hex'),
      parentSpanId: scope.spanId, name, kind: 1,
      startTimeUnixNano: String(start),
      endTimeUnixNano: String(end),
      attributes: attributeList({
        ...common(scope.run), 'erwin.step.number': positiveInteger(fields.stepNumber) ?? positiveInteger(scope.run.stepNumber),
        'erwin.step.name': fields.step, 'erwin.simulated': fields.simulated, 'erwin.outcome': fields.outcome,
        'erwin.workspace.step': fields.workspaceStep, 'erwin.workspace.child.id': opaqueId(fields.workspaceChildId),
        'erwin.duration_ms': metric(fields.durationMs), 'erwin.session.id': opaqueId(fields.sessionId),
        'erwin.adapter_session.id': opaqueId(fields.adapterSessionId),
        'erwin.role': fields.role, 'erwin.role.version': fields.roleVersion, 'erwin.role.reason': fields.roleReason, 'erwin.provider': fields.provider, 'erwin.skill.name': fields.skillName,
        'erwin.prompt.id': opaqueId(fields.promptId), 'erwin.tool.id': opaqueId(fields.toolId),
        'rpc.method': fields.rpcMethod, 'erwin.usage.tokens.sample': metric(fields.usageTokens),
        'erwin.context.tokens.sample': metric(fields.contextTokens), 'erwin.usage.output_tokens.sample': metric(fields.outputTokenSample),
        'erwin.settled.cost_micros': metric(fields.costMicros),
        'erwin.settled.input_tokens': metric(fields.inputTokens),
        'erwin.settled.output_tokens': metric(fields.outputTokens),
        'erwin.count': metric(fields.count),
      }),
      status: { code: fields.outcome === 'failure' || fields.outcome === 'failed' ? 2 : 0 },
    });
  } catch { /* instrumentation cannot fail business work */ }
}
export function emitLeadTransition(run: RunIdentity, index: number, step: Step, outcome: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'rejected', simulated: boolean, durationMs?: number): void {
  emitTelemetry(`lead.step.${outcome}`, { stepNumber: index, step, simulated, durationMs,
    outcome: outcome === 'failed' ? 'failure' : outcome === 'cancelled' ? 'cancelled' : outcome === 'rejected' ? 'rejected' : 'success' },
    currentTelemetry(), JSON.stringify([run.jiraKey, run.run, run.executionId, index, outcome]));
}
export async function withActivityTelemetry<T>(exporter: TelemetryExporter, run: RunTelemetryContext, work: () => Promise<T>): Promise<T> {
  if (!exporter.enabled || !safeId(run.jiraKey) || !positiveInteger(run.run)) return work();
  // A legacy Run can be retried or resumed in a new Temporal execution. Keep the
  // trace joined by Task reference + Run, not by a synthetic permanent Task ID.
  const scope = { exporter, run, traceId: digestIdentifier(JSON.stringify(['pc-erwin.run.v1', run.jiraKey, run.run])), spanId: randomBytes(8).toString('hex') };
  const start = Date.now();
  let success = false;
  try { const result = await context.run(scope, work); success = true; return result; }
  finally {
    try {
      const end = Date.now();
      exporter.enqueue({ traceId: scope.traceId, spanId: scope.spanId, name: 'lead.activity', kind: 1,
        startTimeUnixNano: String(BigInt(start) * 1_000_000n), endTimeUnixNano: String(BigInt(end) * 1_000_000n),
        attributes: attributeList({ ...common(run), 'erwin.duration_ms': end - start, 'erwin.outcome': success ? 'success' : 'failure' }),
        status: { code: success ? 1 : 2 } });
    } catch { /* telemetry is best effort */ }
  }
}
