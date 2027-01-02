import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Client } from '@temporalio/client';
import type { Pool } from 'pg';
import { maintenanceTaskQueue } from './maintenance';

export async function registerDashboardMaintenanceApi(app: FastifyInstance, pool: Pool, temporal: Client): Promise<void> {
  app.get('/api/dashboard/maintenance', async () => {
    const [backups, rehearsals, notifications] = await Promise.all([
      pool.query('SELECT * FROM maintenance_backup_assurance ORDER BY started_at DESC LIMIT 20'),
      pool.query('SELECT * FROM maintenance_restore_assurance ORDER BY started_at DESC LIMIT 20'),
      pool.query(`SELECT notification_id,state,attempts,created_at,delivered_at FROM background_notifications
         WHERE kind = 'backup-health' AND scope_key = 'installation' ORDER BY created_at DESC LIMIT 20`),
    ]);
    return { backups: backups.rows, rehearsals: rehearsals.rows, notifications: notifications.rows,
      protectionNotice: 'Local encrypted protection only; device loss may destroy the service and backup.',
      recoveryNotice: 'Integrity rehearsal verifies isolated logical data. Active-state recovery needs an independently fenced paired checkpoint; actual service restore is terminal-only.' };
  });
  const bodySchema = {
    type: 'object', additionalProperties: false,
    properties: { backupId: { type: 'string', pattern: '^backup-[a-f0-9]{32}-attempt-[0-9]+$' } },
  };
  app.post('/api/dashboard/maintenance/backups', async (_request, reply) => {
    const workflowId = 'maintenanceBackupWorkflow/' + randomUUID();
    await temporal.workflow.start('maintenanceBackupWorkflow', { workflowId, taskQueue: maintenanceTaskQueue,
      args: [{ trigger: 'dashboard-admin' }], workflowExecutionTimeout: '45 minutes' });
    return reply.code(202).send({ workflowId });
  });
  app.post<{ Body: { backupId?: string } }>('/api/dashboard/maintenance/rehearsals', {
    schema: { body: bodySchema },
  }, async (request, reply) => {
    const workflowId = 'maintenanceRestoreRehearsalWorkflow/' + randomUUID();
    await temporal.workflow.start('maintenanceRestoreRehearsalWorkflow', { workflowId, taskQueue: maintenanceTaskQueue,
      args: [{ trigger: 'dashboard-admin', backupId: request.body?.backupId }], workflowExecutionTimeout: '45 minutes' });
    return reply.code(202).send({ workflowId });
  });
}
