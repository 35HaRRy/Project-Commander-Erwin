import { isHostRoleSkillName } from './role-skills';
import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { mapWithConcurrency } from './db-pool';
import { projectKeyFromJiraKey } from './auth';
import { allowedProjectsForRequest } from './auth-middleware';
import { steps, workflowIdFor } from './contracts';
import {
  buildCrossProjectReport,
  buildRunReport,
  buildTaskReport,
  type ReportOutcome,
  type ReportRole,
} from './task-pr-report';
import { pgTaskPrReportStore, type TaskPrReportStore } from './task-pr-report-store';

export interface TaskPrReportApiOptions {
  pool?: Pool;
  store?: TaskPrReportStore;
}

const jiraKeyPattern = '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$';
const projectKeyPattern = '^[A-Z][A-Z0-9_]{1,19}$';
const runNumberPattern = '^[1-9][0-9]{0,9}$';
const maxRunNumber = 2_147_483_647;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const skillRoles = ['planner', 'implementer', 'test-writer', 'reviewer', 'ops-triage', 'retro'] as const;
const outcomes = ['merged', 'rejected', 'failed', 'cancelled', 'in-progress'] as const;

export const registerTaskPrReportApi: FastifyPluginAsync<TaskPrReportApiOptions> = async (app, options) => {
  const store = options.store ?? (options.pool ? pgTaskPrReportStore(options.pool) : null);
  if (!store) {
    throw new Error('registerTaskPrReportApi requires either pool or store.');
  }

  app.get<{ Params: { jiraKey: string; run: string } }>('/reports/runs/:jiraKey/:run', {
    schema: {
      params: {
        type: 'object',
        required: ['jiraKey', 'run'],
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: runNumberPattern },
        },
      },
    },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    if (!Number.isInteger(run) || run < 1 || run > maxRunNumber) {
      return reply.code(400).send({ message: 'Run number is out of range' });
    }
    const evidence = await store.readRunEvidence({ jiraKey: request.params.jiraKey, run });
    if (!evidence) {
      return reply.code(404).send({ message: 'No event history found for this Run' });
    }
    return buildRunReport(evidence);
  });

  app.get<{ Params: { jiraKey: string } }>('/reports/tasks/:jiraKey', {
    schema: {
      params: {
        type: 'object',
        required: ['jiraKey'],
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
        },
      },
    },
  }, async (request, reply) => {
    const keys = await store.listRunKeys({ jiraKey: request.params.jiraKey });
    if (keys.length === 0) {
      return reply.code(404).send({ message: 'No event history found for this Task' });
    }
    const evidences = await mapWithConcurrency(keys, 3, (key) => store.readRunEvidence(key));
    const reports = evidences.filter((e): e is NonNullable<typeof e> => e !== null).map(buildRunReport);
    if (reports.length === 0) {
      return reply.code(404).send({ message: 'No event history found for this Task' });
    }
    return buildTaskReport(reports);
  });

  app.get<{ Querystring: { project?: string; jiraKey?: string; outcome?: ReportOutcome } }>('/reports/outcomes', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          project: { type: 'string', pattern: projectKeyPattern },
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          outcome: { type: 'string', enum: [...outcomes] },
        },
      },
    },
  }, async (request) => {
    const allowed = allowedProjectsForRequest(request);
    const rawKeys = await store.listRunKeys({
      project: request.query.project,
      jiraKey: request.query.jiraKey,
    });
    const keys = allowed && allowed !== 'all'
      ? rawKeys.filter((key) => allowed.has(projectKeyFromJiraKey(key.jiraKey)))
      : rawKeys;
    const evidences = await mapWithConcurrency(keys, 3, (key) => store.readRunEvidence(key));
    const reports = evidences.filter((e): e is NonNullable<typeof e> => e !== null).map(buildRunReport);
    return buildCrossProjectReport(reports, {
      project: request.query.project ?? null,
      jiraKey: request.query.jiraKey ?? null,
      outcome: request.query.outcome ?? null,
    });
  });

  app.post<{
    Params: { jiraKey: string; run: string };
    Body: {
      idempotencyKey: string;
      stepNumber: number;
      step: string;
      role: Exclude<ReportRole, 'orchestrator'>;
      skillName: string;
      model?: string;
      provider?: string;
      workflowId?: string;
      executionId?: string;
      occurredAt?: string;
    };
  }>('/runs/:jiraKey/:run/skill-invocations', {
    preValidation: async (request, reply) => {
      if (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) {
        const forbidden = ['inputTokens', 'outputTokens', 'totalTokens', 'tokens', 'costMicros', 'cost']
          .filter((key) => key in (request.body as Record<string, unknown>));
        if (forbidden.length > 0) {
          return reply.code(400).send({
            message: `Skill invocations do not accept token or cost attribution fields: ${forbidden.join(', ')}`,
          });
        }
      }
    },
    schema: {
      params: {
        type: 'object',
        required: ['jiraKey', 'run'],
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: runNumberPattern },
        },
      },
      body: {
        type: 'object',
        required: ['idempotencyKey', 'stepNumber', 'step', 'role', 'skillName'],
        additionalProperties: false,
        properties: {
          idempotencyKey: { type: 'string', minLength: 1, maxLength: 300 },
          stepNumber: { type: 'integer', minimum: 1, maximum: 11 },
          step: { type: 'string', enum: [...steps] },
          role: { type: 'string', enum: [...skillRoles] },
          skillName: { type: 'string', minLength: 1, maxLength: 200 },
          model: { type: 'string', minLength: 1, maxLength: 200 },
          provider: { type: 'string', minLength: 1, maxLength: 100 },
          workflowId: { type: 'string', minLength: 1, maxLength: 300 },
          executionId: { type: 'string', minLength: 1, maxLength: 100 },
          occurredAt: { type: 'string', minLength: 1, maxLength: 100 },
        },
      },
    },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    if (!Number.isInteger(run) || run < 1 || run > maxRunNumber) {
      return reply.code(400).send({ message: 'Run number is out of range' });
    }
    const { jiraKey } = request.params;
    const body = request.body;
    if (body.idempotencyKey.trim().startsWith('role-skill:v1:') || isHostRoleSkillName(body.skillName.trim())) {
      return reply.code(400).send({ message: 'Host role skill evidence must be recorded by the worker.' });
    }
    const expectedStep = steps[body.stepNumber - 1];
    if (expectedStep !== body.step) {
      return reply.code(400).send({ message: `Step ${body.stepNumber} must be '${expectedStep}', not '${body.step}'` });
    }
    if (body.occurredAt && !Number.isFinite(Date.parse(body.occurredAt))) {
      return reply.code(400).send({ message: 'occurredAt must be a valid ISO timestamp' });
    }
    const executionId = body.executionId && uuidPattern.test(body.executionId)
      ? body.executionId
      : randomUUID();
    const workflowId = body.workflowId?.trim() || workflowIdFor({ jiraKey, run });

    const result = await store.recordSkillInvocation({
      idempotencyKey: body.idempotencyKey.trim(),
      jiraKey,
      run,
      workflowId,
      executionId,
      stepNumber: body.stepNumber,
      step: body.step,
      role: body.role,
      skillName: body.skillName.trim(),
      model: body.model?.trim() ?? null,
      provider: body.provider?.trim() ?? null,
      occurredAt: body.occurredAt,
    });
    return reply.code(result.status === 'recorded' ? 201 : 200).send(result);
  });
};
