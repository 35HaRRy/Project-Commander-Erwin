import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { RunKey } from './contracts';
import type { JiraTaskStatus } from './task-scheduler';
import { classifyJiraEditEvent, type ClassifiedJiraEdit } from './jira-edits';
import { extractJiraIssueScheduling, type JiraIssueSchedulingMetadata } from './jira-scheduler-intake';

export const jiraKeyPattern = /^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/;
export const jiraFieldPattern = /^customfield_[1-9][0-9]*$/;
export function isRunNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

interface WebhookOptions {
  secret: string;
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
    const signature = request.headers['x-hub-signature'];
    if (!Buffer.isBuffer(request.body) || typeof signature !== 'string' || !/^sha256=[a-f\d]{64}$/i.test(signature)
      || !timingSafeEqual(Buffer.from(signature.slice(7), 'hex'),
        createHmac('sha256', options.secret).update(request.body).digest())) {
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
      return reply.code(400).send();
    }
    if (event?.webhookEvent !== 'jira:issue_created' && event?.webhookEvent !== 'jira:issue_updated') {
      return reply.code(204).send();
    }
    const jiraKey = event.issue?.key;
    if (typeof jiraKey !== 'string' || jiraKey.length > 64 || !jiraKeyPattern.test(jiraKey)) {
      return reply.code(204).send();
    }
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
    const run = event.issue?.fields?.[options.runField];
    if (options.routeAllocation) {
      // The signed webhook records Ready/reopen evidence, while reconciliation alone writes the
      // Jira Run field using live data and the shared allocation lock.
      const labels = event.issue?.fields?.labels;
      if (status === 'ready' && Array.isArray(labels) && !labels.includes('disengaged')
          && (!hasEdit || edit?.reopened)) {
        await options.routeAllocation(jiraKey);
        return reply.code(202).send();
      }
      // A reopening to Waiting is recorded above, but must not dispatch before Ready.
      return reply.code(hasEdit ? 202 : 204).send();
    }
    if (!isRunNumber(run)) {
      return reply.code(hasEdit ? 202 : 204).send();
    }

    if (hasEdit && !edit?.reopened) {
      return reply.code(202).send();
    }

    await options.routeRun({ jiraKey, run }, extractJiraIssueScheduling(event.issue, { occurredAt }));
    return reply.code(202).send();
  });
};
