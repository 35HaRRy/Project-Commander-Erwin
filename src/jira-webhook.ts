import type { FastifyPluginAsync } from 'fastify';
import type { RunKey } from './contracts';
import { auditIngress, processVerifiedDelivery, verifyJiraDelivery, type IngressAudit, type WebhookDeliveryStore } from './webhook-delivery';
import type { JiraTaskStatus } from './task-scheduler';
import { classifyJiraEditEvent, type ClassifiedJiraEdit } from './jira-edits';
import { extractJiraIssueScheduling, type JiraIssueSchedulingMetadata } from './jira-scheduler-intake';

export const jiraKeyPattern = /^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/;
export const jiraFieldPattern = /^customfield_[1-9][0-9]*$/;
export function isRunNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

interface WebhookOptions {
  secret: string | undefined;
  deliveryStore: WebhookDeliveryStore;
  audit?: IngressAudit;
  runField: string;
  routeRun: (run: RunKey, metadata?: JiraIssueSchedulingMetadata) => Promise<void>;
  routeAllocation?: (jiraKey: string) => Promise<void>;
  recordStatus?: (jiraKey: string, status: JiraTaskStatus, occurredAt: Date | undefined, transitionedTo: JiraTaskStatus | null) => Promise<void>;
  handleEdit?: (edit: ClassifiedJiraEdit) => Promise<unknown>;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function jiraSchedulerStatus(value: unknown): JiraTaskStatus | null {
  if (!object(value) || typeof value.name !== 'string') return null;
  const name = value.name.trim().toLowerCase();
  const category = object(value.statusCategory) && typeof value.statusCategory.key === 'string'
    ? value.statusCategory.key
    : '';
  if (category === 'done') {
    if (name.includes('cancel')) return 'cancelled';
    if (name.includes('fail')) return 'failed';
    if (name === 'done') return 'done';
  }
  if (name.includes('blocked')) return 'blocked';
  if (name.includes('human')) return 'awaiting-human';
  if (name.includes('wait')) return 'waiting';
  if (category === 'indeterminate' || name.includes('progress')) return 'in-progress';
  if (name.includes('ready')) return 'ready';
  return 'waiting';
}

export const registerJiraWebhook: FastifyPluginAsync<WebhookOptions> = async (app, options) => {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.post<{ Body: Buffer }>('/webhooks/jira', async (request, reply) => {
    const delivery = verifyJiraDelivery(request.body, request.headers['x-hub-signature'], options.secret);
    if (!delivery) {
      auditIngress(options.audit, { endpoint: 'jira', outcome: 'invalid-signature' });
      return reply.code(401).send();
    }
    let event: {
      webhookEvent?: unknown;
      timestamp?: unknown;
      issue?: { key?: unknown; fields?: Record<string, unknown> };
      changelog?: { items?: unknown };
    } | null;
    try {
      event = JSON.parse(request.body.toString('utf8'));
    } catch {
      auditIngress(options.audit, { endpoint: 'jira', outcome: 'invalid-payload', digest: delivery.digest });
      return reply.code(400).send();
    }
    if (event?.webhookEvent !== 'jira:issue_created' && event?.webhookEvent !== 'jira:issue_updated') {
      return reply.code(204).send();
    }
    const jiraKey = event.issue?.key;
    if (typeof jiraKey !== 'string' || jiraKey.length > 64 || !jiraKeyPattern.test(jiraKey)) {
      auditIngress(options.audit, { endpoint: 'jira', outcome: 'invalid-payload', digest: delivery.digest });
      return reply.code(204).send();
    }
    const run = event.issue?.fields?.[options.runField];
    try {
      const processed = await processVerifiedDelivery(options.deliveryStore, delivery, {
        jiraKey, ...(isRunNumber(run) ? { run } : {}),
      }, options.audit, async () => {
        const status = jiraSchedulerStatus(event.issue?.fields?.status);
        const eventDate = typeof event.timestamp === 'number' ? new Date(event.timestamp) : null;
        const occurredAt = eventDate && Number.isFinite(eventDate.getTime()) ? eventDate : undefined;
        const statusChanged = object(event?.changelog) && Array.isArray(event.changelog.items)
          && event.changelog.items.some((item) => object(item) && item.field === 'status');
        const transitionedTo = status === 'ready'
          && (event.webhookEvent === 'jira:issue_created' || statusChanged) ? 'ready' : null;
        if (status && options.recordStatus) await options.recordStatus(jiraKey, status, occurredAt, transitionedTo);
        const edit = event.webhookEvent === 'jira:issue_updated' ? classifyJiraEditEvent(event, options.runField) : null;
        const hasEdit = Boolean(
          edit && (
            edit.descriptionChanged
            || edit.formattingOnlyDescriptionChange
            || edit.cancelled
            || edit.reopened
            || edit.recoveryCommand
          ),
        );
        if (hasEdit && edit && options.handleEdit) {
          await options.handleEdit(edit);
        }
        if (options.routeAllocation) {
          // The signed webhook records Ready/reopen evidence, while reconciliation alone writes the
          // Jira Run field using live data and the shared allocation lock.
          const labels = event.issue?.fields?.labels;
          if (status === 'ready' && Array.isArray(labels) && !labels.includes('disengaged')
              && (!hasEdit || edit?.reopened)) {
            await options.routeAllocation(jiraKey);
            return 202;
          }
          // A reopening to Waiting is recorded above, but must not dispatch before Ready.
          return hasEdit ? 202 : 204;
        }
        if (!isRunNumber(run)) {
          return hasEdit ? 202 : 204;
        }

        if (hasEdit && !edit?.reopened) {
          return 202;
        }

        await options.routeRun({ jiraKey, run }, extractJiraIssueScheduling(event.issue, { occurredAt }));
        return 202;
      });
      if (processed.status === 'busy') return reply.header('retry-after', '1').code(503).send();
      if (processed.status === 'replay') {
        // Acknowledge a completed transport retry without re-entering intake, edits or allocation.
        return reply.header('x-erwin-webhook-replay', 'true').code(202).send();
      }
      return reply.code(processed.result).send();
    } catch {
      // Do not log raw payloads or downstream error text at this ingress boundary.
      return reply.code(500).send();
    }
  });
};
