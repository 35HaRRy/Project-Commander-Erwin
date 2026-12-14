import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { jiraDeliverySignal, scenarios, taskQueue, workflowIdFor, type Simulation } from './contracts';
import { findRecordedExecution, readTimeline } from './events';
import { findJiraExecution } from './jira-runs';
import { jiraFieldPattern, registerJiraWebhook } from './jira-webhook';
import type { jiraLead, lead } from './workflows';

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9]{1,19}-[1-9][0-9]{0,9}$' };
const run = { type: 'integer', minimum: 1, maximum: 2_147_483_647 };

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

  app.get('/health', async () => {
    await Promise.all([
      pool.query('SELECT 1 FROM lead_events LIMIT 0'),
      connection.workflowService.getSystemInfo({}),
      ...(JIRA_WEBHOOK_SECRET ? [pool.query('SELECT 1 FROM jira_runs LIMIT 0')] : []),
    ]);
    return { status: 'ok' };
  });

  app.post<{ Body: Simulation }>('/simulated-runs', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run'],
        additionalProperties: false,
        properties: { jiraKey, run, scenario: { type: 'string', enum: scenarios } },
      },
    },
  }, async (request, reply) => {
    const input = request.body;
    const workflowId = workflowIdFor(input);
    let executionId = await findRecordedExecution(pool, input, workflowId);
    if (!executionId) {
      try {
        const handle = await temporal.workflow.start<typeof lead>('lead', {
          args: [input],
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

  app.addHook('onClose', async () => { await Promise.all([pool.end(), connection.close()]); });
  await app.listen({ host: '0.0.0.0', port: 3000 });
  process.once('SIGTERM', () => { void app.close(); });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
