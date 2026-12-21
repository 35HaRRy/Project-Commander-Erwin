import { proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { createMaintenanceActivities, MaintenanceJobInput } from './maintenance';
import type { createMemoryConsolidationActivities } from './memory-consolidation-activities';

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
