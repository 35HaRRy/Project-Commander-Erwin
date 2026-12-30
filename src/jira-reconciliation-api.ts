import type { FastifyPluginAsync } from 'fastify';
import type { Client } from '@temporalio/client';
import { authorizedProjectSet, hasProjectPermission } from './auth';
import { allowedProjectsForRequest, verifiedActor } from './auth-middleware';
import { workflowIdFor } from './contracts';
import type { JiraReconciliationStore } from './jira-reconciliation-store';
import { workflowVersionQueryName, type WorkflowVersionInfo } from './workflow-versioning';

const jiraKeyPattern = '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$';
const runParamPattern = '^[1-9][0-9]{0,9}$';
const uuidPattern = '^[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}$';

export const registerJiraReconciliationRoutes: FastifyPluginAsync<{
  store: JiraReconciliationStore;
  temporal: Client;
}> = async (app, { store, temporal }) => {
  const backlogParams = {
    type: 'object', required: ['projectKey'], additionalProperties: false,
    properties: { projectKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' } },
  } as const;
  app.get<{ Params: { projectKey: string } }>('/reconciliation/jira/backlog/:projectKey', {
    schema: { params: backlogParams },
  }, async (request, reply) => {
    if (!request.auth || !hasProjectPermission(request.auth, 'viewer', request.params.projectKey)) {
      return reply.code(403).send({ message: 'Project viewer permission required' });
    }
    return { candidates: await store.listBacklogCandidates(request.params.projectKey) };
  });
  app.post<{ Params: { projectKey: string }; Body: { actionIds: string[] } }>('/reconciliation/jira/backlog/:projectKey/approve', {
    schema: {
      params: backlogParams,
      body: {
        type: 'object', required: ['actionIds'], additionalProperties: false,
        properties: {
          actionIds: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true,
            items: { type: 'string', pattern: '^[1-9][0-9]{0,17}$' } },
        },
      },
    },
  }, async (request, reply) => {
    const { projectKey } = request.params;
    if (request.auth?.kind !== 'user' || !hasProjectPermission(request.auth, 'admin', projectKey)) {
      return reply.code(403).send({ message: 'Signed-in Project administrator approval required' });
    }
    const approved = await store.approveBacklogCandidates(projectKey, request.body.actionIds, verifiedActor(request));
    const approvedIds = new Set(approved.map(candidate => candidate.actionId));
    return reply.code(approved.length ? 200 : 409).send({
      approved, notApproved: request.body.actionIds.filter(id => !approvedIds.has(id)),
    });
  });
  app.get<{ Querystring: { limit?: string } }>('/reconciliation/jira/runs', async (request) => {
    const parsed = request.query.limit ? Number(request.query.limit) : 20;
    const limit = Number.isInteger(parsed) && parsed > 0 ? parsed : 20;
    return { runs: await store.listRuns(limit) };
  });

  app.get<{ Params: { reconciliationId: string } }>('/reconciliation/jira/runs/:reconciliationId', {
    schema: {
      params: {
        type: 'object',
        properties: { reconciliationId: { type: 'string', pattern: uuidPattern } },
      },
    },
  }, async (request, reply) => {
    const detail = await store.getRunWithActions(request.params.reconciliationId);
    if (!detail) return reply.code(404).send({ error: 'Reconciliation run not found' });
    return detail;
  });

  app.get<{ Querystring: { status?: 'pending' | 'approved' | 'applied' | 'superseded'; limit?: number } }>('/reconciliation/jira/repairs', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['pending', 'approved', 'applied', 'superseded'] },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
    },
  }, async (request) => {
    const allowed = allowedProjectsForRequest(request);
    if (allowed && allowed !== 'all') {
      const repairs = await store.listRepairs(request.query.status ?? 'pending', request.query.limit, [...allowed]);
      return { repairs: repairs.filter((repair) => allowed.has(repair.projectKey.toUpperCase())) };
    }
    return { repairs: await store.listRepairs(request.query.status ?? 'pending', request.query.limit) };
  });

  app.post<{ Body: { repairIds: string[]; actor?: string } }>('/reconciliation/jira/repairs/approve', {
    schema: {
      body: {
        type: 'object',
        required: ['repairIds'],
        additionalProperties: false,
        properties: {
          repairIds: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true, items: { type: 'string', pattern: uuidPattern } },
          actor: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
        },
      },
    },
  }, async (request, reply) => {
    const { repairIds, actor } = request.body;
    if (request.auth) {
      const allowed = authorizedProjectSet(request.auth, 'operator');
      if (allowed !== 'all') {
        if (allowed.size === 0) {
          return reply.code(403).send({
            code: 'FORBIDDEN',
            message: 'Insufficient permission (operator role required)',
          });
        }
        if (store.readRepairProjects) {
          const targets = await store.readRepairProjects(repairIds);
          const forbidden = targets.find((target) => !allowed.has(target.projectKey.toUpperCase()));
          if (forbidden) {
            return reply.code(403).send({
              code: 'FORBIDDEN',
              message: `Insufficient permission (operator required on Project ${forbidden.projectKey})`,
            });
          }
        }
      }
    }
    const resolvedActor = verifiedActor(request, actor?.trim());
    const approved = await store.approveRepairs(repairIds, resolvedActor);
    const approvedIds = new Set(approved.map(({ repairId }) => repairId));
    const notPending = repairIds.filter((id) => !approvedIds.has(id));
    return reply.code(approved.length ? 200 : 409).send({ approved, notPending });
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/workflow-version', {
    schema: {
      params: {
        type: 'object',
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: runParamPattern },
        },
      },
    },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    const jiraKey = request.params.jiraKey;
    const recorded = await store.readWorkflowVersions({ jiraKey, run });
    let live: WorkflowVersionInfo | null = null;
    for (const candidate of [workflowIdFor({ jiraKey, run }), `jira-lead/${jiraKey}/${run}`]) {
      try {
        live = await temporal.workflow.getHandle(candidate).query<WorkflowVersionInfo>(workflowVersionQueryName);
        break;
      } catch {
        // Workflow may not exist on this prefix or may not support the query.
      }
    }
    if (!live && recorded.length === 0) {
      return reply.code(404).send({ error: 'Workflow version not found for Run' });
    }
    return { jiraKey, run, live, recorded };
  });
};
