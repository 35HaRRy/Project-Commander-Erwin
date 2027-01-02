import { proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { createBackgroundWorkActivities } from './background-work-activities';
import type { createMaintenanceActivities, MaintenanceJobInput } from './maintenance';
import type { createMemoryConsolidationActivities } from './memory-consolidation-activities';
import type { createRoleScorecardActivities } from './role-scorecard-activities';
import type { createJiraReconciliationActivities, JiraReconciliationInput } from './jira-reconciliation-activities';

const {
  runMaintenanceBackup,
  rehearseMaintenanceRestore,
  runMaintenanceCleanup,
} = proxyActivities<ReturnType<typeof createMaintenanceActivities>>({
  startToCloseTimeout: '30 minutes',
  retry: { initialInterval: '5 seconds', maximumAttempts: 2 },
});

const { consolidateMemoryWeekly } = proxyActivities<ReturnType<typeof createMemoryConsolidationActivities>>({
  startToCloseTimeout: '10 minutes',
  retry: { initialInterval: '5 seconds', maximumAttempts: 3 },
});

const { generateRoleScorecard } = proxyActivities<ReturnType<typeof createRoleScorecardActivities>>({
  startToCloseTimeout: '10 minutes',
  retry: { initialInterval: '5 seconds', maximumAttempts: 3 },
});

const { reconcileJiraWithTemporal } = proxyActivities<ReturnType<typeof createJiraReconciliationActivities>>({
  startToCloseTimeout: '5 minutes',
  retry: { initialInterval: '5 seconds', maximumInterval: '1 minute', maximumAttempts: 5 },
});

export async function maintenanceBackupWorkflow(input: MaintenanceJobInput = {}): Promise<unknown> {
  return runMaintenanceBackup({ ...input, workflowId: workflowInfo().workflowId });
}

export async function maintenanceRestoreRehearsalWorkflow(input: MaintenanceJobInput = {}): Promise<unknown> {
  return rehearseMaintenanceRestore({ ...input, workflowId: workflowInfo().workflowId });
}

export async function maintenanceCleanupWorkflow(input: MaintenanceJobInput = {}): Promise<unknown> {
  return runMaintenanceCleanup({ ...input, workflowId: workflowInfo().workflowId });
}

export async function memoryConsolidationWeeklyWorkflow(input: { scheduleId?: string } = {}): Promise<unknown> {
  return consolidateMemoryWeekly(input);
}

export async function roleScorecardMonthlyWorkflow(input: { month?: string } = {}): Promise<unknown> {
  const { searchAttributes, startTime } = workflowInfo();
  const scheduledAt = searchAttributes.TemporalScheduledStartTime?.[0];
  const reference = scheduledAt instanceof Date ? scheduledAt : startTime;
  return generateRoleScorecard({ month: input.month, referenceTime: reference.toISOString(), actor: 'schedule' });
}

export async function jiraReconciliationWorkflow(input: JiraReconciliationInput = {}): Promise<unknown> {
  return reconcileJiraWithTemporal({
    ...input,
    workflowId: workflowInfo().workflowId,
  });
}

const { scanTaskScheduler, scanStuckWork } = proxyActivities<ReturnType<typeof createBackgroundWorkActivities>>({
  startToCloseTimeout: '5 minutes',
  retry: { initialInterval: '5 seconds', maximumAttempts: 2 },
});

export async function taskSchedulerTickWorkflow(): Promise<unknown> {
  return scanTaskScheduler();
}

export async function stuckWorkTickWorkflow(): Promise<unknown> {
  return scanStuckWork();
}

const { scanMaintenanceBackupHealth } = proxyActivities<{ scanMaintenanceBackupHealth(): Promise<unknown> }>({
  startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 2 },
});
export async function maintenanceBackupHealthWorkflow(): Promise<unknown> {
  return scanMaintenanceBackupHealth();
}
