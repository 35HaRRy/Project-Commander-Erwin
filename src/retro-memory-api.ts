import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { workflowIdFor, type RunIdentity, type RunKey } from './contracts';
import {
  deriveProjectKey,
  isVerifiedInvalidationSource,
  UnverifiedInvalidationSourceError,
  type MemoryProposalKind,
  type MemoryScope,
  type ProposalEvidenceItem,
  type VerifiedInvalidationSource,
} from './retro-memory';
import { createRetroMemoryActivities } from './retro-memory-activities';
import { pgRetroMemoryStore, type RetroMemoryStore } from './retro-memory-store';

export interface RetroMemoryApiOptions {
  pool?: Pool;
  store?: RetroMemoryStore;
}

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runNumber = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };
const projectKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' };
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveRunIdentity(
  pool: Pool | undefined,
  store: RetroMemoryStore,
  key: RunKey,
  requested: { workflowId?: string; executionId?: string },
): Promise<RunIdentity> {
  const existingRetro = await store.readRetroRun(key);
  if (existingRetro) {
    return {
      jiraKey: key.jiraKey,
      run: key.run,
      workflowId: existingRetro.workflowId,
      executionId: existingRetro.executionId,
    };
  }
  if (pool) {
    const { rows } = await pool.query<{ workflow_id: string; execution_id: string }>(
      `SELECT workflow_id, execution_id FROM verification_runs WHERE jira_key = $1 AND run = $2
       UNION ALL
       SELECT workflow_id, execution_id FROM independent_review_runs WHERE jira_key = $1 AND run = $2
       UNION ALL
       SELECT workflow_id, execution_id FROM post_merge_runs WHERE jira_key = $1 AND run = $2
       LIMIT 1`,
      [key.jiraKey, key.run],
    );
    if (rows[0]) {
      return {
        jiraKey: key.jiraKey,
        run: key.run,
        workflowId: rows[0].workflow_id,
        executionId: rows[0].execution_id,
      };
    }
  }
  const workflowId = typeof requested.workflowId === 'string' && requested.workflowId.trim()
    ? requested.workflowId.trim()
    : workflowIdFor(key);
  const executionId = typeof requested.executionId === 'string' && uuidPattern.test(requested.executionId)
    ? requested.executionId
    : randomUUID();
  return { jiraKey: key.jiraKey, run: key.run, workflowId, executionId };
}

async function hasDurableVerifiedEvidence(
  pool: Pool | undefined,
  key: RunKey,
  sourceKind: VerifiedInvalidationSource,
): Promise<boolean> {
  if (!pool) return false;
  if (sourceKind === 'test-result') {
    const { rows } = await pool.query(
      `SELECT 1 FROM verification_runs WHERE jira_key = $1 AND run = $2
       UNION ALL
       SELECT 1 FROM post_merge_runs WHERE jira_key = $1 AND run = $2
       LIMIT 1`,
      [key.jiraKey, key.run],
    );
    return rows.length > 0;
  }
  if (sourceKind === 'code') {
    const { rows } = await pool.query(
      `SELECT 1 FROM implementation_runs WHERE jira_key = $1 AND run = $2
       UNION ALL
       SELECT 1 FROM independent_review_runs WHERE jira_key = $1 AND run = $2
       UNION ALL
       SELECT 1 FROM post_merge_runs WHERE jira_key = $1 AND run = $2
       LIMIT 1`,
      [key.jiraKey, key.run],
    );
    return rows.length > 0;
  }
  const { rows } = await pool.query(
    `SELECT 1 FROM human_decisions WHERE jira_key = $1 AND run = $2
     UNION ALL
     SELECT 1 FROM pr_approval_runs WHERE jira_key = $1 AND run = $2
     LIMIT 1`,
    [key.jiraKey, key.run],
  );
  return rows.length > 0;
}

export const registerRetroMemoryApi: FastifyPluginAsync<RetroMemoryApiOptions> = async (app, options) => {
  const store = options.store ?? (options.pool ? pgRetroMemoryStore(options.pool) : null);
  if (!store) throw new Error('registerRetroMemoryApi requires a PostgreSQL pool or RetroMemoryStore.');
  const activities = createRetroMemoryActivities(options.pool ?? null, { store });

  app.post<{
    Params: { jiraKey: string; run: string };
    Body?: { projectKey?: string; workflowId?: string; executionId?: string } | null;
  }>('/runs/:jiraKey/:run/retro', {
    preValidation: async (request, reply) => {
      if (request.body === undefined || request.body === null) return;
      if (typeof request.body !== 'object' || Array.isArray(request.body)) {
        return reply.code(400).send({ message: 'Retro request body must be a JSON object' });
      }
      const allowed = new Set(['projectKey', 'workflowId', 'executionId']);
      const unknown = Object.keys(request.body as Record<string, unknown>).filter((key) => !allowed.has(key));
      if (unknown.length > 0) {
        return reply.code(400).send({ message: `Unexpected retro request field(s): ${unknown.join(', ')}` });
      }
    },
    schema: {
      params: { type: 'object', properties: { jiraKey, run: runNumber }, required: ['jiraKey', 'run'] },
      body: {
        anyOf: [
          { type: 'null' },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              projectKey: projectKeySchema,
              workflowId: { type: 'string', minLength: 1, maxLength: 300 },
              executionId: { type: 'string', minLength: 1, maxLength: 100 },
            },
          },
        ],
      },
    },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    if (run > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
    const body = request.body ?? {};
    const projectKey = deriveProjectKey(request.params.jiraKey);
    if (body.projectKey !== undefined && body.projectKey !== projectKey) {
      return reply.code(403).send({ message: 'Retro Project must match the Run Task reference' });
    }
    const identity = await resolveRunIdentity(
      options.pool,
      store,
      { jiraKey: request.params.jiraKey, run },
      body,
    );
    const result = await activities.captureRetroLessons(
      identity,
      { projectKey },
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
      offset?: string;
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
          offset: { type: 'string', pattern: '^[0-9]{1,6}$' },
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
      ...(query.offset ? { offset: Number(query.offset) } : {}),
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
        additionalProperties: false,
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
              additionalProperties: false,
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
    const key = { jiraKey: body.jiraKey, run: body.run };
    const projectKey = deriveProjectKey(key.jiraKey);
    if (body.projectKey != null && (body.scope !== 'project' || body.projectKey !== projectKey)) {
      return reply.code(403).send({ message: 'Invalidation destination does not match source Task Project' });
    }
    if (!isVerifiedInvalidationSource(body.sourceKind)) {
      return reply.code(403).send({
        error: 'UnverifiedInvalidationSourceError',
        message: `Memory entry invalidation requires a verified source (code, test-result, user); received "${body.sourceKind}".`,
      });
    }
    const verifiedEvidenceExists = await hasDurableVerifiedEvidence(options.pool, key, body.sourceKind);
    if (!verifiedEvidenceExists) {
      return reply.code(403).send({
        error: 'UnverifiedInvalidationSourceError',
        message: `No durable ${body.sourceKind} evidence found for ${body.jiraKey} Run ${body.run}.`,
      });
    }
    const identity = await resolveRunIdentity(options.pool, store, key, body);
    try {
      const result = await activities.recordInvalidationProposal(
        identity,
        {
          scope: body.scope,
          projectKey: body.scope === 'project' ? projectKey : null,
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
