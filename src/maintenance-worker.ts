import { readFile } from 'node:fs/promises';
import {
  Client, Connection, ScheduleAlreadyRunning, ScheduleClient, ScheduleOverlapPolicy, type ScheduleOptions,
} from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createBoundedPool } from './db-pool';
import { assertProductionRuntimeConfig, isProductionMode } from './deployment-security';
import { configuredPublicOrigin } from './public-origin';
import {
  createMaintenanceActivities, maintenanceDatabaseConfig, maintenanceTaskQueue, observeMaintenance,
  type MemoryRepositorySource,
} from './maintenance';
import {
  createMemoryConsolidationActivities,
  WEEKLY_MEMORY_CONSOLIDATION_SCHEDULE_ID,
} from './memory-consolidation-activities';
import { createRoleScorecardActivities, MONTHLY_ROLE_SCORECARD_SCHEDULE_ID } from './role-scorecard-activities';
import { JIRA_RECONCILIATION_CRON, JIRA_RECONCILIATION_SCHEDULE_ID } from './jira-reconciliation';
import { createJiraReconciliationActivities, type JiraReconciliationConfig } from './jira-reconciliation-activities';
import { pgJiraReconciliationStore } from './jira-reconciliation-store';
import { jiraFieldPattern } from './jira-webhook';
import { pgTaskSchedulerStore } from './task-scheduler-store';
import { ensureBackgroundSchedules } from './background-schedules';
import { createBackgroundWorkActivities } from './background-work-activities';
import { telemetryFromEnv } from './telemetry';
import { backupAlertIntervalMs, scanBackupHealth } from './maintenance-alerts';
import { backupKeyFromEnv } from './backup-artifact';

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

function jiraReconciliationConfig(env: NodeJS.ProcessEnv): JiraReconciliationConfig | null {
  const { JIRA_RUN_FIELD, JIRA_STEP_FIELD, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_CLOUD_ID, TEMPORAL_UI_URL } = env;
  const publicOrigin = isProductionMode(env) ? configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true) : undefined;
  if (!JIRA_RUN_FIELD || !JIRA_STEP_FIELD || !JIRA_EMAIL || !JIRA_API_TOKEN || (!publicOrigin && !TEMPORAL_UI_URL)) {
    return null;
  }
  if (!jiraFieldPattern.test(JIRA_RUN_FIELD) || !jiraFieldPattern.test(JIRA_STEP_FIELD) || JIRA_STEP_FIELD === JIRA_RUN_FIELD) {
    throw new Error('Jira reconciliation requires distinct valid JIRA_RUN_FIELD and JIRA_STEP_FIELD IDs.');
  }
  const ui = TEMPORAL_UI_URL ? URL.parse(TEMPORAL_UI_URL) : null;
  if (!publicOrigin && (!ui || !['https:', 'http:'].includes(ui.protocol) || ui.username || ui.password || ui.search || ui.hash)) {
    throw new Error('TEMPORAL_UI_URL must be an HTTP(S) URL without credentials, query or fragment.');
  }
  return {
    runField: JIRA_RUN_FIELD,
    stepField: JIRA_STEP_FIELD,
    temporalUi: publicOrigin ? '' : ui!.href.replace(/\/$/, ''),
    publicOrigin,
    authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'),
    ...(JIRA_CLOUD_ID ? { cloudId: JIRA_CLOUD_ID } : {}),
    supervisor: env.SLACK_SUPERVISOR_ID || undefined,
    evidenceBaseUrl: env.PC_ERWIN_PUBLIC_API_URL || undefined,
  };
}

function legacyPilotReader(env: NodeJS.ProcessEnv): () => Promise<unknown> {
  const path = env.JIRA_PILOT_RECORD;
  return async () => {
    if (!path) return null;
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return null;
    }
  };
}

function scheduleOptions(): ScheduleOptions[] {
  const shared = {
    taskQueue: maintenanceTaskQueue,
    workflowExecutionTimeout: '45 minutes',
  } as const;
  return [
    {
      scheduleId: 'pc-erwin-backup-health',
      spec: { intervals: [{ every: backupAlertIntervalMs }] },
      action: { type: 'startWorkflow', workflowType: 'maintenanceBackupHealthWorkflow', args: [], ...shared },
      policies: { overlap: ScheduleOverlapPolicy.SKIP, pauseOnFailure: false },
      memo: { purpose: 'Monitor stale/failed backups', policy: 'docs/backup-retention.md' },
    },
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
    {
      scheduleId: WEEKLY_MEMORY_CONSOLIDATION_SCHEDULE_ID,
      spec: { cronExpressions: ['0 3 * * 0'] },
      action: {
        type: 'startWorkflow',
        workflowType: 'memoryConsolidationWeeklyWorkflow',
        args: [{ scheduleId: WEEKLY_MEMORY_CONSOLIDATION_SCHEDULE_ID }],
        ...shared,
      },
      policies: { pauseOnFailure: false },
      memo: { purpose: 'Weekly single-writer memory consolidation', policy: 'docs/memory-consolidation.md', cron: '0 3 * * 0' },
    },
    {
      scheduleId: MONTHLY_ROLE_SCORECARD_SCHEDULE_ID,
      spec: { cronExpressions: ['0 6 1 * *'] },
      action: { type: 'startWorkflow', workflowType: 'roleScorecardMonthlyWorkflow', args: [{}], ...shared },
      policies: { pauseOnFailure: false },
      memo: { purpose: 'Monthly role scorecard and routing proposal', policy: 'docs/role-scorecards.md', cron: '0 6 1 * *' },
    },
    {
      scheduleId: JIRA_RECONCILIATION_SCHEDULE_ID,
      spec: { cronExpressions: [JIRA_RECONCILIATION_CRON] },
      action: {
        type: 'startWorkflow',
        workflowType: 'jiraReconciliationWorkflow',
        args: [{ trigger: 'scheduled-15m', scheduleId: JIRA_RECONCILIATION_SCHEDULE_ID }],
        taskQueue: maintenanceTaskQueue,
        workflowExecutionTimeout: '10 minutes',
      },
      policies: { overlap: ScheduleOverlapPolicy.SKIP, pauseOnFailure: false },
      memo: {
        purpose: 'Reconcile missed Jira intake, edits, and Temporal-to-Jira status drift every 15 minutes',
        policy: 'docs/jira-reconciliation-workflow-upgrades.md',
        cron: JIRA_RECONCILIATION_CRON,
      },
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
  assertProductionRuntimeConfig('maintenance-worker', process.env);
  const backupKey = backupKeyFromEnv(process.env);
  const temporalAddress = process.env.TEMPORAL_ADDRESS;
  const writerPool = createBoundedPool(
    'maintenance-writer',
    maintenanceDatabaseConfig(process.env, 'MAINTENANCE_WRITER', 'maintenance_writer'),
    (error: Error) => console.error('Idle maintenance writer connection lost', error),
  );
  const readerPool = createBoundedPool(
    'maintenance-export',
    maintenanceDatabaseConfig(process.env, 'MAINTENANCE_READER', 'maintenance_reader'),
    (error: Error) => console.error('Idle maintenance reader connection lost', error),
  );
  const nativeConnection = await NativeConnection.connect({ address: temporalAddress });
  const connection = await Connection.connect({ address: temporalAddress });
  const temporal = new Client({ connection });
  const scheduleClient = new ScheduleClient({ connection });
  const telemetry = telemetryFromEnv(process.env);
  try {
    if (process.env.MAINTENANCE_SCHEDULES_DISABLED !== '1') {
      await ensureSchedules(scheduleClient);
      await ensureBackgroundSchedules(scheduleClient, process.env);
    }
    const worker = await Worker.create({
      connection: nativeConnection,
      taskQueue: maintenanceTaskQueue,
      workflowsPath: require.resolve('./maintenance-workflows'),
      activities: {
        async scanMaintenanceBackupHealth() {
          return observeMaintenance(telemetry,'backup-health',() => scanBackupHealth(writerPool,new Date(),{root:process.env.MAINTENANCE_BACKUP_ROOT??'/backups',key:backupKey}));
        },
        ...createBackgroundWorkActivities({ pool: writerPool, temporal, env: process.env, telemetry }),
        ...createMaintenanceActivities({
          writerPool,
          readerPool,
          backupRoot: process.env.MAINTENANCE_BACKUP_ROOT ?? '/backups',
          memoryRepositories: memoryRepositories(process.env),
          temporal,
          backupKey,
          telemetry,
        }),
        consolidateMemoryWeekly: createMemoryConsolidationActivities(writerPool).consolidateMemoryWeekly,
        generateRoleScorecard: createRoleScorecardActivities({ evidencePool: readerPool, writerPool }).generateRoleScorecard,
        reconcileJiraWithTemporal: createJiraReconciliationActivities({
          config: jiraReconciliationConfig(process.env),
          store: pgJiraReconciliationStore(writerPool, legacyPilotReader(process.env)),
          temporal,
          schedulerStore: pgTaskSchedulerStore(writerPool),
        }).reconcileJiraWithTemporal,
      },
    });
    await worker.run();
  } finally {
    await telemetry.flush();
    await Promise.all([writerPool.end(), readerPool.end(), nativeConnection.close(), connection.close()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
