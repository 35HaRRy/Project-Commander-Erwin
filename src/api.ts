import {
  Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy, WorkflowNotFoundError,
} from '@temporalio/client';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { jiraDeliverySignal, scenarios, steps as stepNames, taskQueue, workflowIdFor, type Simulation } from './contracts';
import { decisionStore } from './decision-store';
import { findRecordedExecution, readTimeline } from './events';
import { decisionActions, decisionUpdateName, type DecisionResult } from './human-decision';
import { findJiraExecution } from './jira-runs';
import { jiraFieldPattern, registerJiraWebhook } from './jira-webhook';
import { evidenceLink, gateId, registerSlackDecision, revisionId, slackTeamId, slackUserId } from './slack-decision';
import { pgBudgetStore } from './budget-store';
import { pgTriageStore } from './triage-store';
import { pgTaskPlanStore } from './planner-store';
import type { jiraLead, lead } from './workflows';

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9]{1,19}-[1-9][0-9]{0,9}$' };
const run = { type: 'integer', minimum: 1, maximum: 2_147_483_647 };
const decisionSchema = {
  type: 'object',
  required: ['gate', 'revision', 'reason', 'evidenceUrl', 'actions'],
  additionalProperties: false,
  properties: {
    gate: { type: 'string', pattern: gateId.source },
    revision: { type: 'string', pattern: revisionId.source },
    reason: { type: 'string', minLength: 1, maxLength: 500 },
    evidenceUrl: { type: 'string', minLength: 1, maxLength: 2000 },
    actions: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: decisionActions } },
  },
};
function publicApiBaseUrl(value: string | undefined): string {
  if (!value) return '';
  const url = evidenceLink(value, true);
  if (!url || url.search || url.hash) {
    throw new Error('PC_ERWIN_PUBLIC_API_URL must be an HTTPS URL, or loopback HTTP for local use, without credentials, query or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

const taskSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 500 },
    description: { type: 'string', maxLength: 10_000 },
    acceptanceCriteria: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 1000 } },
    labels: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 100 } },
    workType: { type: 'string', minLength: 1, maxLength: 100 },
    affectedPaths: { type: 'array', maxItems: 200, items: { type: 'string', minLength: 1, maxLength: 500 } },
    estimatedFileCount: { type: 'integer', minimum: 0, maximum: 100_000 },
    project: {
      type: 'object',
      additionalProperties: false,
      properties: {
        confidential: { type: 'boolean' },
        permittedProviders: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 100 } },
        standardsOverrides: {
          type: 'object',
          additionalProperties: false,
          properties: {
            requireAcceptanceCriteria: { type: 'boolean' },
            requireAffectedPaths: { type: 'boolean' },
            additionalSpecificationSections: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 100 } },
            additionalPlannerInstructions: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 300 } },
          },
        },
      },
    },
  },
};

const microUsd = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000_000 };
const tokenCount = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };
const budgetAccountId = { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$' };
const budgetSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    globalAccountId: budgetAccountId,
    globalCeilingMicros: microUsd,
    projectAccountId: budgetAccountId,
    projectCeilingMicros: microUsd,
    taskCeilingMicros: microUsd,
    price: {
      type: 'object',
      required: ['inputMicrosPerMillionTokens', 'outputMicrosPerMillionTokens'],
      additionalProperties: false,
      properties: {
        inputMicrosPerMillionTokens: microUsd,
        outputMicrosPerMillionTokens: microUsd,
      },
    },
    steps: {
      type: 'array',
      maxItems: stepNames.length,
      items: {
        type: 'object',
        required: ['step', 'estimatedInputTokens', 'estimatedOutputTokens'],
        additionalProperties: false,
        properties: {
          step: { type: 'string', enum: stepNames },
          estimatedInputTokens: tokenCount,
          estimatedOutputTokens: tokenCount,
          actualInputTokens: tokenCount,
          actualOutputTokens: tokenCount,
        },
      },
    },
    approvalEvidenceUrl: { type: 'string', minLength: 1, maxLength: 2000 },
    approvalIncreaseMicros: { type: 'integer', minimum: 1, maximum: 1_000_000_000_000_000 },
  },
};

const planSchema = {
  type: 'object',
  required: ['subtasks'],
  additionalProperties: false,
  properties: {
    subtasks: {
      type: 'array',
      maxItems: 100,
      items: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 100 },
          files: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 500 } },
          module: { type: 'string', minLength: 1, maxLength: 100 },
          dependsOn: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 100 } },
          needsSeparateContext: { type: 'boolean' },
        },
      },
    },
  },
};

async function main() {
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
  const temporal = new Client({ connection });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const app = Fastify({ logger: true, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  pool.on('error', (err: Error) => app.log.error({ err }, 'Idle PostgreSQL connection lost'));

  const { JIRA_WEBHOOK_SECRET, JIRA_RUN_FIELD } = process.env;
  if (JIRA_WEBHOOK_SECRET || JIRA_RUN_FIELD) {
    if (!JIRA_WEBHOOK_SECRET || !JIRA_RUN_FIELD || !jiraFieldPattern.test(JIRA_RUN_FIELD)) {
      throw new Error('Set JIRA_WEBHOOK_SECRET and a valid JIRA_RUN_FIELD together to enable Jira intake.');
    }
    await app.register(registerJiraWebhook, {
      secret: JIRA_WEBHOOK_SECRET,
      runField: JIRA_RUN_FIELD,
      async routeRun(input) {
        if (await findJiraExecution(pool, input)) return;
        const workflowId = `jira-lead/${input.jiraKey}/${input.run}`;
        try {
          await temporal.workflow.signalWithStart<typeof jiraLead>('jiraLead', {
            args: [input],
            taskQueue,
            workflowId,
            workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
            signal: jiraDeliverySignal,
          });
        } catch (error) {
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
      },
    });
  }

  const triageStore = pgTriageStore(pool);
  const taskPlanStore = pgTaskPlanStore(pool);
  const budgetStore = pgBudgetStore(pool);
  const { SLACK_SIGNING_SECRET, SLACK_TEAM_ID, SLACK_SUPERVISOR_ID } = process.env;
  const decisionEvidenceBaseUrl = publicApiBaseUrl(process.env.PC_ERWIN_PUBLIC_API_URL);
  if (SLACK_SIGNING_SECRET || SLACK_TEAM_ID || SLACK_SUPERVISOR_ID) {
    if (!SLACK_SIGNING_SECRET || !SLACK_TEAM_ID || !slackTeamId.test(SLACK_TEAM_ID)
      || !SLACK_SUPERVISOR_ID || !slackUserId.test(SLACK_SUPERVISOR_ID)) {
      throw new Error('Slack decisions require a signing secret, workspace ID, and supervisor user ID.');
    }
    const { readHumanDecision } = decisionStore(pool);
    await app.register(registerSlackDecision, {
      secret: SLACK_SIGNING_SECRET,
      team: SLACK_TEAM_ID,
      supervisor: SLACK_SUPERVISOR_ID,
      async submit(input): Promise<DecisionResult> {
        const handle = temporal.workflow.getHandle(workflowIdFor(input), input.executionId);
        try {
          return await connection.withDeadline(Date.now() + 2000,
            () => handle.executeUpdate<DecisionResult, [typeof input]>(decisionUpdateName, { args: [input] }));
        } catch (error) {
          if (!(error instanceof WorkflowNotFoundError)) throw error;
          const current = await readHumanDecision(input);
          if (current && current.actor !== input.actor) return { status: 'unauthorized' };
          const exact = current?.gate === input.gate && current.revision === input.revision;
          return { status: exact ? 'duplicate' : 'stale', current };
        }
      },
    });
  }

  app.get('/health', async () => {
    await Promise.all([
      pool.query('SELECT 1 FROM lead_events LIMIT 0'),
      pool.query('SELECT 1 FROM run_pinned_versions LIMIT 0'),
      pool.query('SELECT 1 FROM triage_decisions LIMIT 0'),
      pool.query('SELECT 1 FROM task_plans LIMIT 0'),
      pool.query('SELECT 1 FROM budget_accounts LIMIT 0'),
      pool.query('SELECT 1 FROM step_budget_reservations LIMIT 0'),
      connection.workflowService.getSystemInfo({}),
      ...(JIRA_WEBHOOK_SECRET ? [pool.query('SELECT 1 FROM jira_runs LIMIT 0')] : []),
      ...(SLACK_SIGNING_SECRET ? [pool.query('SELECT 1 FROM human_decisions LIMIT 0')] : []),
    ]);
    return { status: 'ok' };
  });

  app.post<{ Body: Simulation }>('/simulated-runs', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run'],
        additionalProperties: false,
        properties: {
          jiraKey,
          run,
          scenario: { type: 'string', enum: scenarios },
          task: taskSchema,
          plan: planSchema,
          decision: decisionSchema,
          budget: budgetSchema,
        },
      },
    },
  }, async (request, reply) => {
    const input = request.body;
    if (input.decision && !SLACK_SUPERVISOR_ID) return reply.code(503).send({ message: 'Slack decisions are disabled' });
    if (input.decision && (!input.decision.reason.trim() || !evidenceLink(input.decision.evidenceUrl))) {
      return reply.code(400).send({ message: 'A decision requires a reason and an HTTPS evidence link' });
    }
    if (input.budget?.approvalEvidenceUrl && !evidenceLink(input.budget.approvalEvidenceUrl)) {
      return reply.code(400).send({ message: 'Budget approval evidence must be an HTTPS link' });
    }
    const workflowId = workflowIdFor(input);
    let executionId = await findRecordedExecution(pool, input, workflowId);
    if (!executionId) {
      try {
        const handle = await temporal.workflow.start<typeof lead>('lead', {
          args: SLACK_SUPERVISOR_ID ? [input, SLACK_SUPERVISOR_ID, decisionEvidenceBaseUrl] : [input],
          taskQueue,
          workflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });
        executionId = handle.firstExecutionRunId;
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        executionId = (await temporal.workflow.getHandle(workflowId).describe()).runId;
      }
    }
    request.log.info({ jiraKey: input.jiraKey, workflowId, executionId }, 'Simulated Run accepted');
    return reply.code(202).send({ jiraKey: input.jiraKey, run: input.run, workflowId, executionId });
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/simulated-runs/:jiraKey/:run/events', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    return readTimeline(pool, { jiraKey: request.params.jiraKey, run: runNumber });
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/triage', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await triageStore.readRunTriage({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No triage record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/plan', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await taskPlanStore.readPlan({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No Task plan found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string } }>('/tasks/:jiraKey/budget', {
    schema: { params: { type: 'object', properties: { jiraKey } } },
  }, async (request, reply) => {
    const record = await budgetStore.readTaskBudget(request.params.jiraKey);
    if (!record) return reply.code(404).send({ message: 'No budget record found for this Task' });
    return record;
  });

  app.addHook('onClose', async () => { await Promise.all([pool.end(), connection.close()]); });
  await app.listen({ host: '0.0.0.0', port: 3000 });
  process.once('SIGTERM', () => { void app.close(); });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
