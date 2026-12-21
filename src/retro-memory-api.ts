import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { workflowIdFor } from './contracts';
import {
  UnverifiedInvalidationSourceError,
  type MemoryProposalKind,
  type MemoryScope,
  type ProposalEvidenceItem,
} from './retro-memory';
import { createRetroMemoryActivities, type CaptureRetroOptions } from './retro-memory-activities';
import { pgRetroMemoryStore, type RetroMemoryStore } from './retro-memory-store';

export interface RetroMemoryApiOptions {
  pool?: Pool;
  store?: RetroMemoryStore;
}

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runNumber = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };
const projectKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' };
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const registerRetroMemoryApi: FastifyPluginAsync<RetroMemoryApiOptions> = async (app, options) => {
  const store = options.store ?? (options.pool ? pgRetroMemoryStore(options.pool) : null);
  if (!store) throw new Error('registerRetroMemoryApi requires a PostgreSQL pool or RetroMemoryStore.');
  const activities = createRetroMemoryActivities(options.pool ?? null, { store });

  app.post<{
    Params: { jiraKey: string; run: string };
    Body?: CaptureRetroOptions & { workflowId?: string; executionId?: string };
  }>('/runs/:jiraKey/:run/retro', {
    schema: {
      params: { type: 'object', properties: { jiraKey, run: runNumber }, required: ['jiraKey', 'run'] },
    },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    if (run > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
    const body = request.body ?? {};
    const workflowId = typeof body.workflowId === 'string' && body.workflowId.trim()
      ? body.workflowId.trim()
      : workflowIdFor({ jiraKey: request.params.jiraKey, run });
    const executionId = typeof body.executionId === 'string' && uuidPattern.test(body.executionId)
      ? body.executionId
      : randomUUID();
    const result = await activities.captureRetroLessons(
      { jiraKey: request.params.jiraKey, run, workflowId, executionId },
      body,
    );
    return reply.code(200).send(result);
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/retro', {
    schema: {
      params: { type: 'object', properties: { jiraKey, run: runNumber }, required: ['jiraKey', 'run'] },
    },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    if (run > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
    const key = { jiraKey: request.params.jiraKey, run };
    const [retroRun, proposals] = await Promise.all([
      store.readRetroRun(key),
      store.listProposals(key),
    ]);
    if (!retroRun && proposals.length === 0) {
      return reply.code(404).send({ message: 'No retro record found for this Run' });
    }
    return { retroRun, proposals };
  });

  app.get<{
    Querystring: {
      jiraKey?: string;
      run?: string;
      projectKey?: string;
      scope?: MemoryScope;
      proposalKind?: MemoryProposalKind;
      limit?: string;
    };
  }>('/memory/proposals', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          jiraKey,
          run: runNumber,
          projectKey: projectKeySchema,
          scope: { type: 'string', enum: ['project', 'global'] },
          proposalKind: { type: 'string', enum: ['memory', 'skill', 'invalidation'] },
          limit: { type: 'string', pattern: '^[1-9][0-9]{0,3}$' },
        },
      },
    },
  }, async (request) => {
    const { query } = request;
    const proposals = await store.listProposals({
      ...(query.jiraKey ? { jiraKey: query.jiraKey } : {}),
      ...(query.run ? { run: Number(query.run) } : {}),
      ...(query.projectKey ? { projectKey: query.projectKey } : {}),
      ...(query.scope ? { scope: query.scope } : {}),
      ...(query.proposalKind ? { proposalKind: query.proposalKind } : {}),
      ...(query.limit ? { limit: Number(query.limit) } : {}),
    });
    return { proposals };
  });

  app.post<{
    Body: {
      jiraKey: string;
      run: number;
      workflowId?: string;
      executionId?: string;
      scope: MemoryScope;
      projectKey?: string | null;
      invalidatesEntryId: string;
      targetPath: string;
      title: string;
      lesson: string;
      sourceKind: string;
      evidence: ProposalEvidenceItem[];
    };
  }>('/memory/proposals/invalidation', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run', 'scope', 'invalidatesEntryId', 'targetPath', 'title', 'lesson', 'sourceKind', 'evidence'],
        properties: {
          jiraKey,
          run: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          workflowId: { type: 'string', minLength: 1, maxLength: 300 },
          executionId: { type: 'string', minLength: 1, maxLength: 100 },
          scope: { type: 'string', enum: ['project', 'global'] },
          projectKey: { anyOf: [projectKeySchema, { type: 'null' }] },
          invalidatesEntryId: { type: 'string', minLength: 1, maxLength: 300 },
          targetPath: { type: 'string', minLength: 1, maxLength: 300 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          lesson: { type: 'string', minLength: 1, maxLength: 4000 },
          sourceKind: { type: 'string', minLength: 1, maxLength: 100 },
          evidence: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['source', 'ref', 'summary'],
              properties: {
                source: { type: 'string', minLength: 1, maxLength: 100 },
                ref: { type: 'string', minLength: 1, maxLength: 300 },
                summary: { type: 'string', minLength: 1, maxLength: 1000 },
                observedAt: { type: 'string' },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body;
    const workflowId = body.workflowId?.trim() || workflowIdFor({ jiraKey: body.jiraKey, run: body.run });
    const executionId = body.executionId && uuidPattern.test(body.executionId) ? body.executionId : randomUUID();
    try {
      const result = await activities.recordInvalidationProposal(
        { jiraKey: body.jiraKey, run: body.run, workflowId, executionId },
        {
          scope: body.scope,
          projectKey: body.projectKey,
          invalidatesEntryId: body.invalidatesEntryId,
          targetPath: body.targetPath,
          title: body.title,
          lesson: body.lesson,
          sourceKind: body.sourceKind,
          evidence: body.evidence,
        },
      );
      return reply.code(result.insertedCount > 0 ? 201 : 200).send(result);
    } catch (error) {
      if (error instanceof UnverifiedInvalidationSourceError) {
        return reply.code(403).send({ error: error.name, message: error.message });
      }
      throw error;
    }
  });
};
