import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Client, Connection, ScheduleAlreadyRunning, ScheduleClient, type ScheduleOptions,
} from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import {
  createMaintenanceActivities, maintenanceTaskQueue, type MemoryRepositorySource,
} from './maintenance';

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required for maintenance.`);
  return value;
}

function memoryRepositories(env: NodeJS.ProcessEnv): MemoryRepositorySource[] {
  if (!env.MAINTENANCE_MEMORY_REPOSITORIES) return [];
  const parsed = JSON.parse(env.MAINTENANCE_MEMORY_REPOSITORIES) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => !item || typeof item !== 'object'
    || typeof (item as MemoryRepositorySource).name !== 'string'
    || typeof (item as MemoryRepositorySource).path !== 'string')) {
    throw new Error('MAINTENANCE_MEMORY_REPOSITORIES must be a JSON array of {name,path}.');
  }
  return parsed as MemoryRepositorySource[];
}

function maintenanceRoleCredentials(connectionString: string | undefined, expectedRole: string): { password: string } {
  if (!connectionString) throw new Error(`${expectedRole} connection string is required for maintenance.`);
  const url = new URL(connectionString);
  const role = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (role !== expectedRole) throw new Error(`${expectedRole} connection string must authenticate as ${expectedRole}.`);
  if (!password) throw new Error(`${expectedRole} connection string must include a password.`);
  return { password };
}

async function synchronizeMaintenanceRolePasswords(pool: Pool, env: NodeJS.ProcessEnv): Promise<void> {
  const roles = [
    ['maintenance_reader', maintenanceRoleCredentials(env.MAINTENANCE_READER_DATABASE_URL, 'maintenance_reader').password],
    ['maintenance_writer', maintenanceRoleCredentials(env.MAINTENANCE_WRITER_DATABASE_URL, 'maintenance_writer').password],
  ] as const;
  for (const [role, password] of roles) {
    const { rows } = await pool.query<{ literal: string }>('SELECT quote_literal($1) AS literal', [password]);
    await pool.query(`ALTER ROLE ${role} PASSWORD ${rows[0].literal}`);
  }
}

async function applyMigration(env: NodeJS.ProcessEnv): Promise<void> {
  const databaseUrl = env.MAINTENANCE_MIGRATION_DATABASE_URL;
  if (!databaseUrl) return;
  const migrationPath = env.MAINTENANCE_MIGRATION_PATH ?? 'db/010-maintenance-backup-retention.sql';
  const sql = await readFile(migrationPath, 'utf8');
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await pool.query(sql);
        await synchronizeMaintenanceRolePasswords(pool, env);
        return;
      } catch (error) {
        if (attempt === 20) throw error;
        await delay(500 * Math.min(attempt + 1, 5));
      }
    }
  } finally {
    await pool.end();
  }
}

function scheduleOptions(): ScheduleOptions[] {
  const shared = {
    taskQueue: maintenanceTaskQueue,
    workflowExecutionTimeout: '45 minutes',
  } as const;
  return [
    {
      scheduleId: 'pc-erwin-backup-daily',
      spec: { cronExpressions: ['0 2 * * *'] },
      action: { type: 'startWorkflow', workflowType: 'maintenanceBackupWorkflow', args: [{ trigger: 'scheduled-daily' }], ...shared },
      policies: { pauseOnFailure: false },
      memo: { purpose: 'Daily protected-data backup', policy: 'docs/backup-retention.md', cron: '0 2 * * *' },
    },
    {
      scheduleId: 'pc-erwin-restore-monthly',
      spec: { cronExpressions: ['0 4 1 * *'] },
      action: { type: 'startWorkflow', workflowType: 'maintenanceRestoreRehearsalWorkflow', args: [{ trigger: 'scheduled-monthly' }], ...shared },
      policies: { pauseOnFailure: false },
      memo: { purpose: 'Monthly isolated restore rehearsal', policy: 'docs/backup-retention.md', cron: '0 4 1 * *' },
    },
    {
      scheduleId: 'pc-erwin-cleanup-daily',
      spec: { cronExpressions: ['0 5 * * *'] },
      action: { type: 'startWorkflow', workflowType: 'maintenanceCleanupWorkflow', args: [{ trigger: 'scheduled-daily' }], ...shared },
      policies: { pauseOnFailure: false },
      memo: { purpose: 'Daily retention enforcement', policy: 'docs/backup-retention.md', cron: '0 5 * * *' },
    },
  ];
}

async function ensureSchedules(client: ScheduleClient): Promise<void> {
  for (const options of scheduleOptions()) {
    try {
      await client.create(options);
    } catch (error) {
      if (!(error instanceof ScheduleAlreadyRunning)) throw error;
    }
  }
}

async function main(): Promise<void> {
  await applyMigration(process.env);
  const temporalAddress = process.env.TEMPORAL_ADDRESS;
  const writerPool = new Pool({ connectionString: required(process.env.MAINTENANCE_WRITER_DATABASE_URL, 'MAINTENANCE_WRITER_DATABASE_URL') });
  const readerPool = new Pool({ connectionString: required(process.env.MAINTENANCE_READER_DATABASE_URL, 'MAINTENANCE_READER_DATABASE_URL') });
  writerPool.on('error', (error: Error) => console.error('Idle maintenance writer connection lost', error));
  readerPool.on('error', (error: Error) => console.error('Idle maintenance reader connection lost', error));
  const nativeConnection = await NativeConnection.connect({ address: temporalAddress });
  const connection = await Connection.connect({ address: temporalAddress });
  const temporal = new Client({ connection });
  const scheduleClient = new ScheduleClient({ connection });
  try {
    if (process.env.MAINTENANCE_SCHEDULES_DISABLED !== '1') await ensureSchedules(scheduleClient);
    const worker = await Worker.create({
      connection: nativeConnection,
      taskQueue: maintenanceTaskQueue,
      workflowsPath: require.resolve('./maintenance-workflows'),
      activities: createMaintenanceActivities({
        writerPool,
        readerPool,
        backupRoot: process.env.MAINTENANCE_BACKUP_ROOT ?? '/backups',
        memoryRepositories: memoryRepositories(process.env),
        temporal,
      }),
    });
    await worker.run();
  } finally {
    await Promise.all([writerPool.end(), readerPool.end(), nativeConnection.close(), connection.close()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
