import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { RunKey } from './contracts';

export const jiraKeyPattern = /^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/;
export const jiraFieldPattern = /^customfield_[1-9][0-9]*$/;
export function isRunNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

interface WebhookOptions {
  secret: string;
  runField: string;
  routeRun: (run: RunKey) => Promise<void>;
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

    let event: { webhookEvent?: unknown; issue?: { key?: unknown; fields?: Record<string, unknown> } } | null;
    try {
      event = JSON.parse(request.body.toString('utf8'));
    } catch {
      return reply.code(400).send();
    }
    if (event?.webhookEvent !== 'jira:issue_created' && event?.webhookEvent !== 'jira:issue_updated') {
      return reply.code(204).send();
    }
    const jiraKey = event.issue?.key;
    const run = event.issue?.fields?.[options.runField];
    if (typeof jiraKey !== 'string' || jiraKey.length > 64 || !jiraKeyPattern.test(jiraKey) || !isRunNumber(run)) {
      return reply.code(204).send();
    }

    await options.routeRun({ jiraKey, run });
    return reply.code(202).send();
  });
};
