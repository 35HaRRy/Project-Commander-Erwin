import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import {
  createIncidentUrgentSlackNotifier,
  createJiraIncidentBugClient,
  enforceOpsTriagePermission,
  incidentSeverities,
  OpsTriagePermissionError,
  triageIncident,
  type IncidentJiraClient,
  type IncidentTelemetryReader,
  type IncidentTriageStatus,
  type IncidentUrgentNotifier,
  type LiveErrorSignal,
} from './incident-triage';
import { pgIncidentTriageStore, type IncidentTriageStore } from './incident-triage-store';

export interface IncidentTriageApiOptions {
  pool?: Pool;
  store?: IncidentTriageStore;
  jira?: IncidentJiraClient;
  urgentNotifier?: IncidentUrgentNotifier;
  telemetry?: IncidentTelemetryReader;
  supervisor?: string;
  now?: () => Date;
}

const projectKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' };
const uuidSchema = { type: 'string', format: 'uuid' };

function envJiraClient(env: NodeJS.ProcessEnv): IncidentJiraClient | undefined {
  const {
    JIRA_BASE_URL,
    JIRA_PROPOSAL_PROJECT_KEY,
    JIRA_EMAIL,
    JIRA_API_TOKEN,
    JIRA_CLOUD_ID,
    JIRA_INCIDENT_RUN_FIELD,
    JIRA_RUN_FIELD,
  } = env;
  if (!JIRA_BASE_URL || !JIRA_PROPOSAL_PROJECT_KEY || !JIRA_EMAIL || !JIRA_API_TOKEN) {
    return undefined;
  }
  const runField = JIRA_INCIDENT_RUN_FIELD || JIRA_RUN_FIELD;
  return createJiraIncidentBugClient({
    baseUrl: JIRA_BASE_URL,
    projectKey: JIRA_PROPOSAL_PROJECT_KEY,
    authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'),
    ...(runField ? { runField } : {}),
    ...(JIRA_CLOUD_ID ? { cloudId: JIRA_CLOUD_ID } : {}),
  });
}

function envUrgentNotifier(env: NodeJS.ProcessEnv): IncidentUrgentNotifier | undefined {
  const { N8N_DECISION_URL, N8N_DECISION_TOKEN } = env;
  if (!N8N_DECISION_URL || !N8N_DECISION_TOKEN) return undefined;
  return createIncidentUrgentSlackNotifier({
    url: N8N_DECISION_URL,
    token: N8N_DECISION_TOKEN,
  });
}

export const registerIncidentTriageApi: FastifyPluginAsync<IncidentTriageApiOptions> = async (app, options) => {
  const store = options.store ?? (options.pool ? pgIncidentTriageStore(options.pool) : null);
  if (!store) {
    throw new Error('registerIncidentTriageApi requires a PostgreSQL pool or IncidentTriageStore.');
  }
  const jira = options.jira ?? envJiraClient(process.env);
  const urgentNotifier = options.urgentNotifier ?? envUrgentNotifier(process.env);
  const supervisor = options.supervisor ?? (process.env.INCIDENT_SLACK_SUPERVISOR_ID || process.env.SLACK_SUPERVISOR_ID || 'U_SUPERVISOR');
  const now = options.now ?? (() => new Date());

  app.post<{ Body: LiveErrorSignal }>('/incidents/triage', {
    schema: {
      body: {
        type: 'object',
        required: ['projectKey', 'signalId', 'service', 'environment', 'severity', 'errorType', 'message', 'occurredAt'],
        additionalProperties: false,
        properties: {
          projectKey: projectKeySchema,
          signalId: { type: 'string', minLength: 1, maxLength: 200 },
          service: { type: 'string', minLength: 1, maxLength: 200 },
          environment: { type: 'string', minLength: 1, maxLength: 100 },
          severity: { type: 'string', enum: [...incidentSeverities] },
          urgent: { type: 'boolean' },
          errorType: { type: 'string', minLength: 1, maxLength: 200 },
          message: { type: 'string', minLength: 1, maxLength: 4_000 },
          stackTrace: { type: 'string', maxLength: 10_000 },
          occurredAt: { type: 'string', minLength: 1, maxLength: 100 },
          sourceUrl: { type: 'string', minLength: 1, maxLength: 2_000 },
          metadata: {
            type: 'object',
            maxProperties: 30,
            additionalProperties: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
  }, async (request, reply) => {
    const existing = await store.findBySignalId(request.body.projectKey, request.body.signalId);
    const record = await triageIncident(request.body, {
      store,
      jira,
      urgentNotifier,
      telemetry: options.telemetry,
      supervisor,
      now,
    });
    const statusCode = existing || record.status === 'duplicate' ? 200 : 201;
    return reply.code(statusCode).send(record);
  });

  app.get<{
    Querystring: { projectKey?: string; status?: IncidentTriageStatus; limit?: string; offset?: string };
  }>('/incidents/triage', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          projectKey: projectKeySchema,
          status: { type: 'string', enum: ['investigating', 'proposed', 'duplicate', 'create-uncertain', 'failed'] },
          limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
          offset: { type: 'string', pattern: '^[0-9]{1,9}$' },
        },
      },
    },
  }, async (request) => {
    const limit = request.query.limit ? Math.min(200, Number(request.query.limit)) : 50;
    const offset = request.query.offset ? Number(request.query.offset) : 0;
    const incidents = await store.list({
      projectKey: request.query.projectKey,
      status: request.query.status,
      limit,
      offset,
    });
    return { incidents, limit, offset };
  });

  app.get<{ Params: { incidentId: string } }>('/incidents/triage/:incidentId', {
    schema: {
      params: { type: 'object', required: ['incidentId'], properties: { incidentId: uuidSchema } },
    },
  }, async (request, reply) => {
    const record = await store.read(request.params.incidentId);
    if (!record) return reply.code(404).send({ message: 'Incident triage record not found' });
    return record;
  });

  app.post<{
    Params: { incidentId: string };
    Body: { action: string; target: string };
  }>('/incidents/triage/:incidentId/actions', {
    schema: {
      params: { type: 'object', required: ['incidentId'], properties: { incidentId: uuidSchema } },
      body: {
        type: 'object',
        required: ['action', 'target'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', minLength: 1, maxLength: 120 },
          target: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
  }, async (request, reply) => {
    const record = await store.read(request.params.incidentId);
    if (!record) return reply.code(404).send({ message: 'Incident triage record not found' });
    const audit = [...record.permissionAudit];
    try {
      const entry = enforceOpsTriagePermission(request.body.action, request.body.target, audit, now);
      const updated = await store.save({
        ...record,
        permissionAudit: audit,
        deniedWriteCount: audit.filter((item) => !item.allowed).length,
      });
      return reply.code(200).send({ allowed: true, entry, incident: updated });
    } catch (error) {
      if (error instanceof OpsTriagePermissionError) {
        const updated = await store.save({
          ...record,
          permissionAudit: audit,
          deniedWriteCount: audit.filter((item) => !item.allowed).length,
        });
        return reply.code(403).send({
          allowed: false,
          code: error.code,
          message: error.message,
          action: error.action,
          target: error.target,
          deniedWriteCount: updated.deniedWriteCount,
        });
      }
      throw error;
    }
  });
};
