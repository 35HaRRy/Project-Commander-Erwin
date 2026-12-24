import type { FastifyPluginAsync } from 'fastify';
import { slackUserId } from './slack-decision';
import {
  stuckWorkWaitKinds,
  type StuckWorkConfig,
  type WorkObservation,
} from './stuck-work';
import {
  createStuckWorkMonitor,
  type StuckWorkNotifier,
  type StuckWorkStore,
} from './stuck-work-monitor';

export interface StuckWorkApiOptions {
  store: StuckWorkStore;
  config: StuckWorkConfig;
  supervisor?: string;
  notifier?: StuckWorkNotifier;
}

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runParam = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };

const evaluateBodySchema = {
  type: 'object',
  required: ['jiraKey', 'run', 'workflowId', 'executionId', 'step', 'activityId', 'activityType', 'waitKind', 'activityStartedAt'],
  additionalProperties: false,
  properties: {
    jiraKey,
    run: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
    workflowId: { type: 'string', minLength: 1, maxLength: 300 },
    executionId: { type: 'string', minLength: 1, maxLength: 200 },
    step: { type: 'string', minLength: 1, maxLength: 100 },
    activityId: { type: 'string', minLength: 1, maxLength: 200 },
    activityType: { type: 'string', minLength: 1, maxLength: 200 },
    waitKind: { type: 'string', enum: stuckWorkWaitKinds },
    waitReason: { type: 'string', maxLength: 500 },
    activityStartedAt: { type: 'string', minLength: 1, maxLength: 64 },
    lastHeartbeatAt: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }] },
    heartbeatTimeoutMs: { anyOf: [{ type: 'integer', minimum: 1, maximum: 604_800_000 }, { type: 'null' }] },
    heartbeatTimedOut: { type: 'boolean' },
    heartbeatDetail: { type: 'string', maxLength: 1000 },
    evaluatedAt: { type: 'string', minLength: 1, maxLength: 64 },
    supervisor: { type: 'string', pattern: slackUserId.source },
  },
};

export const registerStuckWorkApi: FastifyPluginAsync<StuckWorkApiOptions> = async (app, options) => {
  app.get('/stuck-work/config', async () => ({
    heartbeatStallThresholdMs: options.config.heartbeatStallThresholdMs,
    stepElapsedThresholdMs: options.config.stepElapsedThresholdMs,
    repeatSuppressionMs: options.config.repeatSuppressionMs,
    checkIntervalMs: options.config.checkIntervalMs,
    humanReminderSchedule: {
      firstReminderHours: 24,
      repeatReminderDays: 7,
      autoCancel: false,
    },
    slackConfigured: Boolean(options.notifier && options.supervisor),
  }));

  app.get<{ Querystring: { status?: 'alerting' | 'recovered' | 'all'; limit?: string; offset?: string } }>(
    '/stuck-work/incidents',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['alerting', 'recovered', 'all'] },
            limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
            offset: { type: 'string', pattern: '^[0-9]{1,9}$' },
          },
        },
      },
    },
    async (request) => {
      const status = request.query.status ?? 'alerting';
      const limit = request.query.limit ? Math.min(200, Number(request.query.limit)) : 50;
      const offset = request.query.offset ? Number(request.query.offset) : 0;
      const incidents = status === 'alerting'
        ? await options.store.listActive(limit, offset)
        : (await options.store.listRecent(limit, offset)).filter((item) =>
          status === 'all' ? true : item.status === status);
      return { incidents, status, limit, offset };
    },
  );

  app.get<{ Params: { jiraKey: string; run: string } }>(
    '/runs/:jiraKey/:run/stuck-work',
    {
      schema: { params: { type: 'object', properties: { jiraKey, run: runParam } } },
    },
    async (request, reply) => {
      const runNumber = Number(request.params.run);
      if (runNumber > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
      const incidents = await options.store.listByRun({ jiraKey: request.params.jiraKey, run: runNumber });
      const activeIncident = incidents.find((item) => item.status === 'alerting') ?? null;
      return {
        jiraKey: request.params.jiraKey,
        run: runNumber,
        activeIncident,
        incidents,
      };
    },
  );

  app.post<{ Body: WorkObservation & { evaluatedAt?: string; supervisor?: string } }>(
    '/stuck-work/evaluate',
    {
      schema: { body: evaluateBodySchema },
    },
    async (request, reply) => {
      const { evaluatedAt, supervisor, ...observation } = request.body;
      let nowMs = Date.now();
      if (evaluatedAt !== undefined) {
        const parsed = Date.parse(evaluatedAt);
        if (!Number.isFinite(parsed)) {
          return reply.code(400).send({ message: 'evaluatedAt must be a valid ISO-8601 timestamp' });
        }
        nowMs = parsed;
      }
      const monitor = createStuckWorkMonitor({
        store: options.store,
        config: options.config,
        supervisor: supervisor ?? options.supervisor,
        notifier: options.notifier,
        now: () => nowMs,
      });
      try {
        return await monitor.evaluateObservation(observation);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to evaluate stuck-work observation';
        if (/must be a valid timestamp|Diagnostic link must be/.test(message)) {
          return reply.code(400).send({ message });
        }
        throw error;
      }
    },
  );
};
