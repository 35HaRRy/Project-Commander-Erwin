import type { FastifyInstance } from 'fastify';
import type { TaskSchedulerStore } from './task-scheduler-store';
import {
  jiraPriorities, planFilesCoverPayload, SchedulerPermanentDispatchError, SchedulerUncertainDispatchError, schedulerTerminalOutcomes, type SchedulerTask,
} from './task-scheduler';
import { SIMULATED_WRITES_DISABLED_MESSAGE } from './simulation-policy';

export type SchedulerDispatchResult = string | { executionId: string };
export type SchedulerDispatcher = (task: SchedulerTask) => Promise<SchedulerDispatchResult>;
export type SchedulerExecutionState = 'active' | 'terminal' | 'missing';
export type SchedulerExecutionProbe = (task: SchedulerTask) => Promise<SchedulerExecutionState>;
export type SchedulerLeaseProbe = (task: SchedulerTask) => Promise<{
  executionId: string;
  state: 'active' | 'completed' | 'failed' | 'cancelled';
  startedAt: Date;
} | null>;

export interface TaskSchedulerRoutesOptions {
  store: TaskSchedulerStore;
  dispatch: SchedulerDispatcher;
  defaultLeaseMs?: number;
  executionProbe?: SchedulerExecutionProbe;
  leaseProbe?: SchedulerLeaseProbe;
  allowSimulatedWrites?: boolean;
}

const jiraKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runSchema = { type: 'integer', minimum: 1, maximum: 2_147_483_647 };
const runParamSchema = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };
const actorSchema = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };

const schedulerPayloadSchema = {
  type: 'object',
  required: ['dispatch'],
  properties: {
    dispatch: {
      type: 'object',
      required: ['type', 'input'],
      additionalProperties: false,
      properties: {
        type: { type: 'string', enum: ['simulated', 'jira'] },
        input: {
          type: 'object',
          required: ['jiraKey', 'run'],
          properties: { jiraKey: jiraKeySchema, run: runSchema },
        },
      },
    },
  },
};

const enqueueSchema = {
  type: 'object',
  required: ['jiraKey', 'run', 'projectKey', 'priority', 'readyAt', 'payload'],
  additionalProperties: false,
  properties: {
    jiraKey: jiraKeySchema,
    run: runSchema,
    projectKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]+$' },
    priority: { type: 'string', enum: [...jiraPriorities, ...jiraPriorities.map((priority) => priority.toUpperCase())] },
    readyAt: { type: 'string', minLength: 1, maxLength: 100 },
    blockedBy: { type: 'array', maxItems: 100, uniqueItems: true, items: jiraKeySchema },
    plannedFiles: { type: 'array', minItems: 0, maxItems: 200, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 500 } },
    planRevision: { type: 'string', minLength: 1, maxLength: 200 },
    payload: schedulerPayloadSchema,
  },
};

export interface SchedulerEvaluationOptions {
  batchSize?: number;
  leaseMs?: number;
  now?: Date;
  leaseProbe?: SchedulerLeaseProbe;
}

export interface SchedulerEvaluationResult {
  started: SchedulerTask[];
  dispatchErrors: { jiraKey: string; run: number; message: string }[];
}

export async function evaluateSchedulerTasks(
  store: TaskSchedulerStore,
  dispatch: SchedulerDispatcher,
  options: SchedulerEvaluationOptions = {},
): Promise<SchedulerEvaluationResult> {
  // Use the same time boundary for reconciliation and expiration. Adopt only
  // a Temporal execution whose memo proves it was started with this exact lease.
  // A failed/unknown probe aborts the tick before any expired leases are reset.
  const now = options.now ?? new Date();
  const started: SchedulerTask[] = [];
  if (options.leaseProbe) {
    for (const lease of await store.listTasks()) {
      if (lease.status === 'running' && lease.leaseToken) {
        // Cancellation can have raced a Lead's own markStarted call.
        const accepted = await options.leaseProbe(lease);
        if (accepted && accepted.state !== 'active') {
          await store.finishLease(lease, lease.leaseToken, accepted.state, 'Reconciled the exact terminal Temporal execution');
        }
        continue;
      }
      if (lease.status !== 'leased' || !lease.leaseToken || !lease.leaseExpiresAt
          || Date.parse(lease.leaseExpiresAt) > now.getTime()) continue;
      const accepted = await options.leaseProbe(lease);
      if (!accepted) continue;
      if (accepted.state === 'active') {
        if (await store.markStarted(lease, lease.leaseToken, accepted.executionId, accepted.startedAt)) {
          const task = await store.readTask(lease);
          if (task) started.push(task);
        }
      } else {
        await store.finishLease(lease, lease.leaseToken, accepted.state, 'Reconciled the exact terminal Temporal execution');
      }
    }
  }
  const leases = await store.leaseEligible(options.leaseProbe ? { ...options, now } : options);
  const dispatchErrors: { jiraKey: string; run: number; message: string }[] = [];
  for (const lease of leases) {
    try {
      const executionId = dispatchExecutionId(await dispatch(lease));
      const marked = await store.markStarted(lease, lease.leaseToken ?? '', executionId);
      const task = await store.readTask(lease);
      const completedBeforeMark = task
        && schedulerTerminalOutcomes.includes(task.status as typeof schedulerTerminalOutcomes[number]);
      const markedByLead = task?.status === 'running' && task.leaseToken === lease.leaseToken
        && task.executionId === executionId;
      if (!marked && !completedBeforeMark && !markedByLead) throw new Error('Scheduler lease expired before dispatch completion');
      if (task) started.push(task);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'dispatch failed';
      if (error instanceof SchedulerPermanentDispatchError) {
        await store.finishLease(lease, lease.leaseToken ?? '', 'failed', message);
      } else if (error instanceof SchedulerUncertainDispatchError) {
        await store.recordUncertainDispatch(lease, lease.leaseToken ?? '');
      } else {
        await store.abortLease(lease, lease.leaseToken ?? '', message);
      }
      dispatchErrors.push({
        jiraKey: lease.jiraKey,
        run: lease.run,
        message: error instanceof Error ? error.message.slice(0, 300) : 'dispatch failed',
      });
    }
  }
  return { started, dispatchErrors };
}

function parseRunParams(params: { jiraKey: string; run: string }) {
  const run = Number(params.run);
  return Number.isInteger(run) && run >= 1 && run <= 2_147_483_647 ? { jiraKey: params.jiraKey, run } : null;
}

function dispatchExecutionId(result: SchedulerDispatchResult): string {
  const executionId = typeof result === 'string' ? result : result.executionId;
  if (!executionId?.trim()) throw new Error('Scheduler dispatcher returned no execution id');
  return executionId;
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dispatchMatchesRun(body: { jiraKey: string; run: number; payload?: Record<string, unknown> }): boolean {
  const dispatch = body.payload?.dispatch;
  if (!objectRecord(dispatch)) return false;
  const input = dispatch.input;
  if (!objectRecord(input)) return false;
  return input.jiraKey === body.jiraKey && input.run === body.run;
}

function isSimulatedPayload(payload: Record<string, unknown> | undefined): boolean {
  const dispatch = payload?.dispatch;
  return typeof dispatch === 'object' && dispatch !== null && !Array.isArray(dispatch)
    && (dispatch as Record<string, unknown>).type === 'simulated';
}

export async function registerTaskScheduler(
  app: FastifyInstance,
  options: TaskSchedulerRoutesOptions,
): Promise<void> {
  const { store, allowSimulatedWrites = false } = options;
  app.setErrorHandler((error, request, reply) => {
    const err = error as { statusCode?: number; message?: string };
    const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 400;
    void reply.code(statusCode).send({ message: err.message ?? 'Invalid scheduler request' });
  });

  app.get('/scheduler/config', async () => ({ config: await store.readConfig() }));

  app.put<{ Body: { scope: 'global' | 'project' | 'module'; key?: string; limit: number; actor: string } }>('/scheduler/config', {
    schema: {
      body: {
        type: 'object',
        required: ['scope', 'limit', 'actor'],
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['global', 'project', 'module'] },
          key: { type: 'string', minLength: 1, maxLength: 200 },
          limit: { type: 'integer', minimum: 0, maximum: 1000 },
          actor: actorSchema,
        },
      },
    },
  }, async (request) => {
    const entry = await store.configureLimit({ ...request.body, actor: request.body.actor.trim() });
    return { status: 'configured', entry };
  });

  app.post<{ Body: Parameters<TaskSchedulerStore['enqueue']>[0] }>('/scheduler/tasks', {
    schema: { body: enqueueSchema },
  }, async (request, reply) => {
    if (!allowSimulatedWrites && isSimulatedPayload(request.body.payload)) {
      return reply.code(403).send({ message: SIMULATED_WRITES_DISABLED_MESSAGE });
    }
    if (!dispatchMatchesRun(request.body)) {
      return reply.code(400).send({ message: 'Scheduled dispatch input must match the queued Task Run' });
    }
    const result = await store.enqueue(request.body);
    return reply.code(202).send(result);
  });

  app.get('/scheduler/tasks', async () => ({ tasks: await store.listTasks() }));

  app.get<{ Params: { jiraKey: string; run: string } }>('/scheduler/tasks/:jiraKey/:run', {
    schema: { params: { type: 'object', properties: { jiraKey: jiraKeySchema, run: runParamSchema } } },
  }, async (request, reply) => {
    const key = parseRunParams(request.params);
    if (!key) return reply.code(400).send({ message: 'Run number is out of range' });
    const task = await store.readTask(key);
    if (!task) return reply.code(404).send({ message: 'No scheduled Task found for this Run' });
    return task;
  });

  app.post<{
    Params: { jiraKey: string; run: string };
    Body: { plannedFiles: string[]; planRevision: string; payload?: Record<string, unknown> };
  }>(
    '/scheduler/tasks/:jiraKey/:run/plan',
    {
      schema: {
        params: { type: 'object', properties: { jiraKey: jiraKeySchema, run: runParamSchema } },
        body: {
          type: 'object',
          required: ['plannedFiles', 'planRevision'],
          additionalProperties: false,
          properties: {
            plannedFiles: { type: 'array', minItems: 1, maxItems: 200, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 500 } },
            planRevision: { type: 'string', minLength: 1, maxLength: 200 },
            payload: schedulerPayloadSchema,
          },
        },
      },
    },
    async (request, reply) => {
      const key = parseRunParams(request.params);
      if (!key) return reply.code(400).send({ message: 'Run number is out of range' });
      const existing = await store.readTask(key);
      if (!existing) return reply.code(404).send({ message: 'No scheduled Task found for this Run' });
      if (existing.status !== 'queued') {
        return reply.code(409).send({ message: 'Cannot change the plan after the Task leaves the queue' });
      }
      const replacement = request.body.payload;
      if (replacement) {
        if (!allowSimulatedWrites && isSimulatedPayload(replacement)) {
          return reply.code(403).send({ message: SIMULATED_WRITES_DISABLED_MESSAGE });
        }
        if (!dispatchMatchesRun({ ...key, payload: replacement })) {
          return reply.code(400).send({ message: 'Scheduled dispatch input must match the queued Task Run' });
        }
        if (!planFilesCoverPayload(request.body.plannedFiles, replacement)) {
          return reply.code(400).send({ message: 'Replacement dispatch plan fixture files must stay within plannedFiles' });
        }
      } else if (!planFilesCoverPayload(request.body.plannedFiles, existing.payload)) {
        return reply.code(409).send({ message: 'This plan change requires a replacement dispatch payload because the existing plan fixture names files outside plannedFiles' });
      }
      return store.updatePlan(key, request.body);
    },
  );

  app.post<{ Params: { jiraKey: string } ; Body: { status: 'ready' | 'in-progress' | 'awaiting-human' | 'waiting' | 'blocked' | 'failed' | 'done' | 'cancelled'; actor: string } }>(
    '/scheduler/blockers/:jiraKey',
    {
      schema: {
        params: { type: 'object', properties: { jiraKey: jiraKeySchema } },
        body: {
          type: 'object',
          required: ['status', 'actor'],
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['ready', 'in-progress', 'awaiting-human', 'waiting', 'blocked', 'failed', 'done', 'cancelled'] },
            actor: actorSchema,
          },
        },
      },
    },
    async (request, reply) => {
      await store.recordJiraBlocker(request.params.jiraKey, request.body.status, request.body.actor.trim());
      return reply.code(202).send({ status: 'recorded' });
    },
  );

  app.post<{ Params: { jiraKey: string; run: string }; Body: { outcome: 'completed' | 'failed' | 'cancelled'; reason?: string } }>(
    '/scheduler/tasks/:jiraKey/:run/finish',
    {
      schema: {
        params: { type: 'object', properties: { jiraKey: jiraKeySchema, run: runParamSchema } },
        body: {
          type: 'object',
          required: ['outcome'],
          additionalProperties: false,
          properties: {
            outcome: { type: 'string', enum: [...schedulerTerminalOutcomes] },
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const key = parseRunParams(request.params);
      if (!key) return reply.code(400).send({ message: 'Run number is out of range' });
      const existing = await store.readTask(key);
      if (!existing) return reply.code(404).send({ message: 'No scheduled Task found for this Run' });
      if (existing.status === 'leased' || existing.status === 'running') {
        const executionState = options.executionProbe ? await options.executionProbe(existing) : 'active';
        if (executionState === 'active') {
          return reply.code(409).send({ message: 'Cancel or wait for the active Lead before manually finishing this Task' });
        }
      }
      const result = await store.finish(key, request.body.outcome, request.body.reason);
      return result;
    },
  );

  app.post<{ Body?: { batchSize?: number; leaseMs?: number } }>('/scheduler/evaluate', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          batchSize: { type: 'integer', minimum: 1, maximum: 100 },
          leaseMs: { type: 'integer', minimum: 1000, maximum: 600_000 },
        },
      },
    },
  }, async (request, reply) => {
    const result = await evaluateSchedulerTasks(store, options.dispatch, {
      batchSize: request.body?.batchSize,
      leaseMs: request.body?.leaseMs ?? options.defaultLeaseMs,
      leaseProbe: options.leaseProbe,
    });
    return reply.code(202).send(result);
  });

  app.get('/scheduler/metrics', async () => store.metrics());
  app.get<{ Querystring: { jiraKey?: string; run?: string } }>('/scheduler/events', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { jiraKey: jiraKeySchema, run: runParamSchema },
      },
    },
  }, async (request) => {
    const key = request.query.jiraKey && request.query.run
      ? parseRunParams({ jiraKey: request.query.jiraKey, run: request.query.run })
      : undefined;
    return { events: await store.events(key ?? undefined) };
  });
}
