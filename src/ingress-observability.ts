import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { digestIdentifier, type TelemetryExporter } from './telemetry';
import type { IngressAudit, IngressAuditEvent } from './webhook-delivery';

const taskReference = /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/;
const executionId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;

/** Only a closed set of fields is logged/exported; never attach body, URL, headers, user
 * identity, OAuth code, exception message or response content from an HTTP request. */
export function createIngressAudit(logger: FastifyBaseLogger, exporter: TelemetryExporter): IngressAudit {
  return (event: IngressAuditEvent) => {
    const jiraKey = event.jiraKey && taskReference.test(event.jiraKey) ? event.jiraKey : undefined;
    const run = Number.isSafeInteger(event.run) && event.run! > 0 ? event.run : undefined;
    const execution = event.executionId && executionId.test(event.executionId) ? event.executionId : undefined;
    const project = jiraKey?.split('-', 1)[0];
    const duration = typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0 ? event.durationMs : 0;
    const fingerprint = event.digest && /^[a-f\d]{64}$/.test(event.digest) ? event.digest : undefined;
    const attempt = Number.isSafeInteger(event.attempt) && event.attempt! > 0 ? event.attempt : undefined;
    const outcome = event.outcome;
    const endpoint = event.endpoint;
    try {
      logger.info({ securityEvent: 'http.ingress', endpoint, outcome, jiraKey, project, run,
        executionId: execution, deliveryDigest: fingerprint, attempt, durationMs: duration });
    } catch { /* best effort */ }
    if (!exporter.enabled) return;
    try {
      const attrs: Record<string, string | number | undefined> = {
        'erwin.ingress.endpoint': endpoint, 'erwin.ingress.outcome': outcome,
        'erwin.task.reference': jiraKey, 'erwin.project.key': project, 'erwin.run': run,
        'erwin.execution.id': execution, 'erwin.ingress.delivery_digest': fingerprint,
        'erwin.attempt': attempt, 'erwin.duration_ms': duration,
      };
      const end = BigInt(Date.now()) * 1_000_000n;
      exporter.enqueue({
        traceId: jiraKey && run ? digestIdentifier(JSON.stringify(['pc-erwin.run.v1', jiraKey, run]))
          : fingerprint ? digestIdentifier(fingerprint) : randomBytes(16).toString('hex'),
        spanId: randomBytes(8).toString('hex'), name: 'erwin.http.ingress', kind: 2,
        startTimeUnixNano: (end - BigInt(Math.floor(duration)) * 1_000_000n).toString(),
        endTimeUnixNano: end.toString(),
        attributes: Object.entries(attrs).flatMap(([key, value]) => value === undefined ? [] : [{
          key, value: typeof value === 'string' ? { stringValue: value } : { intValue: String(Math.floor(value)) },
        }]),
        status: { code: outcome === 'failed' ? 2 : 1 },
      });
    } catch { /* telemetry cannot block ingress */ }
  };
}
