import type { FastifyPluginAsync } from 'fastify';
import type { Client } from '@temporalio/client';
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
