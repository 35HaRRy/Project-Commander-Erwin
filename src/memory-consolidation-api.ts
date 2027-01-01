import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { workflowIdFor, type RunKey } from './contracts';
import type { PullRequestApprovalVerifier } from './github-approval';
import type {
  ConflictResolutionKind,
  ConsolidationTriggerKind,
} from './memory-consolidation';
import {
  ConsolidationApprovalError,
  ConsolidationConflictResolutionError,
  createMemoryConsolidationActivities,
  type ConsolidationPrSubmitter,
} from './memory-consolidation-activities';
import {
  ConsolidationStaleBaseError,
  pgMemoryConsolidationStore,
  type ConsolidationPrBatchRecord,
  type MemoryConsolidationStore,
} from './memory-consolidation-store';
import { deriveProjectKey, type MemoryScope } from './retro-memory';

export interface MemoryConsolidationApiOptions {
  pool?: Pool;
  store?: MemoryConsolidationStore;
  approvalVerifier?: PullRequestApprovalVerifier;
  prSubmitter?: ConsolidationPrSubmitter;
}

const jiraKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runParamSchema = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };
const projectKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' };
const uuidSchema = { type: 'string', format: 'uuid' };
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const registerMemoryConsolidationApi: FastifyPluginAsync<MemoryConsolidationApiOptions> = async (
  app,
  options,
) => {
  const store = options.store ?? (options.pool ? pgMemoryConsolidationStore(options.pool) : null);
  if (!store) {
    throw new Error('registerMemoryConsolidationApi requires a PostgreSQL pool or MemoryConsolidationStore.');
  }
  const activities = createMemoryConsolidationActivities(options.pool ?? null, {
    store,
    approvalVerifier: options.approvalVerifier,
    prSubmitter: options.prSubmitter,
  });

  app.post<{
    Body: {
      triggerKind: ConsolidationTriggerKind;
      scope?: MemoryScope;
      projectKey?: string;
      triggeredByJiraKey?: string;
      triggeredByRun?: number;
      scheduleId?: string;
    };
  }>('/memory/consolidation/run', {
    schema: {
      body: {
        type: 'object',
        required: ['triggerKind'],
        additionalProperties: false,
        properties: {
          triggerKind: { type: 'string', enum: ['task-close', 'weekly'] },
          scope: { type: 'string', enum: ['project', 'global'] },
          projectKey: projectKeySchema,
          triggeredByJiraKey: jiraKeySchema,
          triggeredByRun: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          scheduleId: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (request) => {
    return activities.runConsolidation({
      triggerKind: request.body.triggerKind,
      scope: request.body.scope,
      projectKey: request.body.projectKey,
      triggeredByJiraKey: request.body.triggeredByJiraKey,
      triggeredByRun: request.body.triggeredByRun,
      scheduleId: request.body.scheduleId,
    });
  });

  app.get<{ Querystring: { limit?: string } }>('/memory/consolidation/runs', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
        },
      },
    },
  }, async (request) => {
    const limit = request.query.limit ? Number(request.query.limit) : 50;
    return { runs: await store.listConsolidationRuns(limit) };
  });

  app.get<{ Params: { runId: string } }>('/memory/consolidation/runs/:runId', {
    schema: {
      params: { type: 'object', required: ['runId'], properties: { runId: uuidSchema } },
    },
  }, async (request, reply) => {
    const record = await store.readConsolidationRun(request.params.runId);
    if (!record) return reply.code(404).send({ message: 'Consolidation run not found' });
    return record;
  });

  app.get<{
    Querystring: { status?: string; scope?: string; projectKey?: string };
  }>('/memory/consolidation/prs', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['pending-approval', 'approved', 'rejected'] },
          scope: { type: 'string', enum: ['project', 'global'] },
          projectKey: projectKeySchema,
        },
      },
    },
  }, async (request) => {
    const batches = await store.listPrBatches({
      status: request.query.status as ConsolidationPrBatchRecord['status'] | undefined,
      scope: request.query.scope as MemoryScope | undefined,
      projectKey: request.query.projectKey,
    });
    return { prBatches: batches };
  });

  app.get<{ Params: { batchId: string } }>('/memory/consolidation/prs/:batchId', {
    schema: {
      params: { type: 'object', required: ['batchId'], properties: { batchId: uuidSchema } },
    },
  }, async (request, reply) => {
    const batch = await store.readPrBatch(request.params.batchId);
    if (!batch) return reply.code(404).send({ message: 'Consolidation PR batch not found' });
    return batch;
  });

  app.post<{
    Params: { batchId: string };
    Body: {
      actor: string;
      approvedBy: string;
      approvedAt: string;
      pullRequest: { url: string; number: number; headSha?: string };
    };
  }>('/memory/consolidation/prs/:batchId/approve', {
    schema: {
      params: { type: 'object', required: ['batchId'], properties: { batchId: uuidSchema } },
      body: {
        type: 'object',
        required: ['actor', 'approvedBy', 'approvedAt', 'pullRequest'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          approvedBy: { type: 'string', minLength: 1, maxLength: 200 },
          approvedAt: { type: 'string', minLength: 1, maxLength: 100 },
          pullRequest: {
            type: 'object',
            required: ['url', 'number'],
            additionalProperties: false,
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 2000 },
              number: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
              headSha: { type: 'string', minLength: 1, maxLength: 100 },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    try {
      return await activities.approvePrBatch(request.params.batchId, request.body);
    } catch (error) {
      if (error instanceof ConsolidationApprovalError || error instanceof ConsolidationStaleBaseError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Params: { batchId: string };
    Body: { actor: string; reason: string };
  }>('/memory/consolidation/prs/:batchId/reject', {
    schema: {
      params: { type: 'object', required: ['batchId'], properties: { batchId: uuidSchema } },
      body: {
        type: 'object',
        required: ['actor', 'reason'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          reason: { type: 'string', minLength: 1, maxLength: 2000 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      return await activities.rejectPrBatch(request.params.batchId, request.body);
    } catch (error) {
      if (error instanceof ConsolidationApprovalError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.get<{
    Querystring: { status?: string; scope?: string; projectKey?: string };
  }>('/memory/consolidation/conflicts', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['open', 'resolved'] },
          scope: { type: 'string', enum: ['project', 'global'] },
          projectKey: projectKeySchema,
        },
      },
    },
  }, async (request) => {
    const conflicts = await store.listConflicts({
      status: request.query.status as 'open' | 'resolved' | undefined,
      scope: request.query.scope as MemoryScope | undefined,
      projectKey: request.query.projectKey,
    });
    return { conflicts };
  });

  app.post<{
    Params: { conflictId: string };
    Body: {
      actor: string;
      resolution: ConflictResolutionKind;
      winningProposalEventId?: string;
      customLesson?: string;
      note?: string;
    };
  }>('/memory/consolidation/conflicts/:conflictId/resolve', {
    schema: {
      params: { type: 'object', required: ['conflictId'], properties: { conflictId: uuidSchema } },
      body: {
        type: 'object',
        required: ['actor', 'resolution'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          resolution: { type: 'string', enum: ['keep-existing', 'accept-proposal', 'merge-custom', 'reject-all'] },
          winningProposalEventId: uuidSchema,
          customLesson: { type: 'string', minLength: 1, maxLength: 4000 },
          note: { type: 'string', maxLength: 2000 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      return await activities.resolveConflict(request.params.conflictId, request.body);
    } catch (error) {
      if (error instanceof ConsolidationConflictResolutionError) {
        return reply.code(error.statusCode).send({ message: error.message });
      }
      throw error;
    }
  });

  app.get<{
    Querystring: { scope?: string; projectKey?: string };
  }>('/memory/entries', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['project', 'global'] },
          projectKey: projectKeySchema,
        },
      },
    },
  }, async (request) => {
    const entries = await store.listActiveEntries({
      scope: request.query.scope as MemoryScope | undefined,
      projectKey: request.query.projectKey,
    });
    return { entries };
  });

  app.get<{ Params: { entryId: string } }>('/memory/entries/:entryId/history', {
    schema: {
      params: {
        type: 'object',
        required: ['entryId'],
        properties: { entryId: { type: 'string', minLength: 1, maxLength: 120 } },
      },
    },
  }, async (request, reply) => {
    const entry = await store.readEntry(request.params.entryId);
    if (!entry) return reply.code(404).send({ message: 'Memory entry not found' });
    const revisions = await store.listEntryRevisions(request.params.entryId);
    return { entry, revisions };
  });

  app.get<{ Params: { projectKey: string } }>('/memory/effective/:projectKey', {
    schema: {
      params: { type: 'object', required: ['projectKey'], properties: { projectKey: projectKeySchema } },
    },
  }, async (request) => {
    return activities.readEffectiveMemory(request.params.projectKey);
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/memory-context', {
    schema: {
      params: {
        type: 'object',
        required: ['jiraKey', 'run'],
        properties: { jiraKey: jiraKeySchema, run: runParamSchema },
      },
    },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
    const pin = await store.readRunMemoryContextPin({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!pin) return reply.code(404).send({ message: 'No pinned memory context found for this Run' });
    return pin;
  });

  app.post<{
    Params: { jiraKey: string; run: string };
    Body?: { projectKey?: string; workflowId?: string; executionId?: string } | null;
  }>('/runs/:jiraKey/:run/memory-context/pin', {
    schema: {
      params: {
        type: 'object',
        required: ['jiraKey', 'run'],
        properties: { jiraKey: jiraKeySchema, run: runParamSchema },
      },
      body: {
        anyOf: [
          { type: 'null' },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              projectKey: projectKeySchema,
              workflowId: { type: 'string', minLength: 1, maxLength: 200 },
              executionId: uuidSchema,
            },
          },
        ],
      },
    },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
    const key: RunKey = { jiraKey: request.params.jiraKey, run: runNumber };
    const body = request.body ?? {};
    const projectKey = deriveProjectKey(key.jiraKey);
    if (body.projectKey !== undefined && body.projectKey !== projectKey) {
      return reply.code(403).send({ message: 'Memory context Project must match the Run Task reference' });
    }
    const workflowId = body.workflowId ?? workflowIdFor(key);
    const executionId = body.executionId && uuidRegex.test(body.executionId) ? body.executionId : randomUUID();
    return activities.pinRunMemoryContext({ ...key, workflowId, executionId }, projectKey);
  });
};
