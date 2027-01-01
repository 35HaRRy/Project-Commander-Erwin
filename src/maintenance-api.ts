import { randomUUID } from 'node:crypto';
import { Client, Connection, ScheduleClient } from '@temporalio/client';
import Fastify from 'fastify';
import { registerHttpSecurity, trustedHttpProxies } from './http-security';
import { createIngressAudit } from './ingress-observability';
import { telemetryFromEnv } from './telemetry';
import { createBoundedPool } from './db-pool';
import { createHealthChecks, registerHealthRoutes } from './health';
import {
  constantTimeEqual,
  extractBearerToken,
  hasGlobalPermission,
  hasScope,
  matchEnvServiceToken,
  parseEnvServiceTokenEntries,
  type ServicePrincipal,
} from './auth';
import { pgAuthStore } from './auth-store';
import { assertProductionRuntimeConfig } from './deployment-security';
import { isBackupAlertDeliveryRoute, registerBackupAlertDeliveryApi } from './backup-alert-delivery-api';
import { backupAlertDeliveryScope, parseBackupDeliveryBinding, pgBackupDeliveryStore } from './backup-alert-delivery-binding';
import { maintenanceDatabaseConfig, maintenanceTaskQueue } from './maintenance';

type JobRow = {
  backup_id?: string;
  rehearsal_id?: string;
  cleanup_id?: string;
  workflow_id: string;
  backup_id_fk?: string;
  trigger: string;
  status: string;
  started_at: Date;
  completed_at: Date | null;
  destination?: string | null;
  details: Record<string, unknown>;
  error: string | null;
};

function job(row: JobRow) {
  return {
    backupId: row.backup_id,
    rehearsalId: row.rehearsal_id,
    cleanupId: row.cleanup_id,
    workflowId: row.workflow_id,
    trigger: row.trigger,
    status: row.status,
    startedAt: row.started_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
    destination: row.destination ?? undefined,
    details: row.details,
    error: row.error ?? undefined,
  };
}

async function main(): Promise<void> {
  assertProductionRuntimeConfig('maintenance-api', process.env);
  const pool = createBoundedPool(
    'maintenance-api',
    maintenanceDatabaseConfig(process.env, 'MAINTENANCE_WRITER', 'maintenance_writer'),
    (error: Error) => console.error('Idle maintenance API PostgreSQL connection lost', error),
  );
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
  const temporal = new Client({ connection });
  const schedules = new ScheduleClient({ connection });
  const app = Fastify({
    logger: { serializers: { req: (request) => ({ method: request.method, id: request.id }) } },
    trustProxy: trustedHttpProxies(process.env),
  });
  registerHttpSecurity(app, { audit: createIngressAudit(app.log, telemetryFromEnv(process.env)) });
  const authStore = pgAuthStore(pool);
  const envServiceTokens = parseEnvServiceTokenEntries(process.env.ERWIN_SERVICE_TOKENS);
  const legacyToken = process.env.MAINTENANCE_API_TOKEN?.trim() || null;

  async function authenticateMaintenanceToken(authorization: string | undefined): Promise<ServicePrincipal | null> {
    const bearer = extractBearerToken(authorization);
    if (!bearer) return null;
    const matched = matchEnvServiceToken(bearer, envServiceTokens, Date.now());
    if (matched) return matched;
    if (legacyToken && constantTimeEqual(bearer, legacyToken)) {
      return {
        kind: 'service',
        tokenId: 'env-maintenance-legacy',
        name: 'maintenance-service',
        actor: 'service:maintenance-service',
        role: 'admin',
        scopes: ['maintenance:read', 'maintenance:write'],
        projectKeys: null,
        expiresAt: null,
      };
    }
    return authStore.authenticateServiceToken(bearer);
  }

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?', 1)[0];
    if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/maintenance/health/live') {
      return;
    }
    const principal = await authenticateMaintenanceToken(request.headers.authorization);
    if (!principal) {
      return reply.code(401).send({ message: 'Maintenance API bearer token is missing or invalid' });
    }
    request.auth = principal;
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    const requiredScope = isBackupAlertDeliveryRoute(request.method,pathname) ? backupAlertDeliveryScope : isRead ? 'maintenance:read' : 'maintenance:write';
    if (!hasScope(principal, requiredScope)) {
      return reply.code(403).send({ message: `Service credential lacks required scope: ${requiredScope}` });
    }
    const requiredRole = 'admin';
    if (!hasGlobalPermission(principal, requiredRole)) {
      return reply.code(403).send({
        message: isRead
          ? 'Global Admin role is required for maintenance reads'
          : 'Global Admin role is required for maintenance mutations',
      });
    }
  });

  // The existing private Maintenance API bearer/role guard above applies.
  await registerBackupAlertDeliveryApi(app, {
    store: pgBackupDeliveryStore(pool),
    binding: parseBackupDeliveryBinding(process.env.BACKUP_ALERT_DELIVERY_BINDING),
    audit: event => app.log.info(event),
  });

  registerHealthRoutes(app, {
    prefix: '/maintenance',
    checks: createHealthChecks({
      pool,
      checkTemporal: (timeoutMs) => connection.withDeadline(
        Date.now() + timeoutMs,
        () => connection.workflowService.getSystemInfo({}),
      ),
      requiredTables: [
        'maintenance_backup_runs',
        'maintenance_restore_rehearsals',
        'maintenance_cleanup_runs',
      ],
    }),
  });

  app.get('/maintenance/schedules', async () => {
    const output = [];
    for await (const schedule of schedules.list({ pageSize: 100 })) {
      output.push({
        scheduleId: schedule.scheduleId,
        workflowType: schedule.action?.workflowType,
        paused: schedule.state.paused,
        memo: schedule.memo,
        specText: typeof schedule.memo?.cron === 'string' ? schedule.memo.cron : JSON.stringify(schedule.spec ?? {}),
      });
    }
    return { schedules: output };
  });

  app.get('/maintenance/reports', async () => {
    const [backups, rehearsals, cleanup] = await Promise.all([
      pool.query<JobRow>('SELECT * FROM maintenance_backup_runs ORDER BY started_at DESC LIMIT 20'),
      pool.query<JobRow>('SELECT *, backup_id AS backup_id_fk FROM maintenance_restore_rehearsals ORDER BY started_at DESC LIMIT 20'),
      pool.query<JobRow>('SELECT * FROM maintenance_cleanup_runs ORDER BY started_at DESC LIMIT 20'),
    ]);
    const restoreRehearsals = rehearsals.rows.map((row) => ({ ...job(row), backupId: row.backup_id }));
    return {
      backups: backups.rows.map(job),
      restoreRehearsals,
      failedRestores: restoreRehearsals.filter((row) => row.status === 'failed'),
      cleanupRuns: cleanup.rows.map(job),
    };
  });

  const triggerSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      trigger: { type: 'string', minLength: 1, maxLength: 100 },
      backupId: { type: 'string', minLength: 1, maxLength: 160 },
      eventHistoryOlderThanDays: { type: 'integer', minimum: 0, maximum: 36500 },
    },
  };

  async function startMaintenance(
    workflowType: 'maintenanceBackupWorkflow' | 'maintenanceRestoreRehearsalWorkflow' | 'maintenanceCleanupWorkflow',
    input: Record<string, unknown>,
  ) {
    const workflowId = `${workflowType}/${randomUUID()}`;
    await temporal.workflow.start(workflowType, {
      taskQueue: maintenanceTaskQueue,
      workflowId,
      args: [input],
      workflowExecutionTimeout: '45 minutes',
    });
    return { workflowId };
  }

  app.post<{ Body: Record<string, unknown> }>('/maintenance/backups', {
    schema: { body: triggerSchema },
  }, async (request, reply) => {
    const started = await startMaintenance('maintenanceBackupWorkflow', request.body ?? {});
    return reply.code(202).send(started);
  });

  app.post<{ Body: Record<string, unknown> }>('/maintenance/restore-rehearsals', {
    schema: { body: triggerSchema },
  }, async (request, reply) => {
    const started = await startMaintenance('maintenanceRestoreRehearsalWorkflow', request.body ?? {});
    return reply.code(202).send(started);
  });

  app.post<{ Body: Record<string, unknown> }>('/maintenance/cleanup', {
    schema: { body: triggerSchema },
  }, async (request, reply) => {
    const started = await startMaintenance('maintenanceCleanupWorkflow', request.body ?? {});
    return reply.code(202).send(started);
  });

  app.addHook('onClose', async () => { await Promise.all([pool.end(), connection.close()]); });
  await app.listen({ host: '0.0.0.0', port: 3001 });
  process.once('SIGTERM', () => { void app.close(); });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
