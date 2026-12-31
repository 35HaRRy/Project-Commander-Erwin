import { ScheduleAlreadyRunning, ScheduleOverlapPolicy, type ScheduleClient, type ScheduleOptions } from '@temporalio/client';
import { maintenanceTaskQueue } from './maintenance';
import { stuckWorkConfigFromEnv } from './stuck-work';

export const TASK_SCHEDULER_SCHEDULE_ID = 'pc-erwin-task-scheduler';
export const STUCK_WORK_SCHEDULE_ID = 'pc-erwin-stuck-work';

export function backgroundScheduleOptions(env: NodeJS.ProcessEnv): ScheduleOptions[] {
  const pollMs = Number(env.SCHEDULER_POLL_MS?.trim() || '5000');
  if (!Number.isInteger(pollMs) || pollMs < 1000 || pollMs > 60_000) {
    throw new Error('SCHEDULER_POLL_MS must be an integer between 1000 and 60000.');
  }
  const stuckMs = stuckWorkConfigFromEnv(env).checkIntervalMs;
  return [
    { id: TASK_SCHEDULER_SCHEDULE_ID, workflow: 'taskSchedulerTickWorkflow', interval: pollMs },
    { id: STUCK_WORK_SCHEDULE_ID, workflow: 'stuckWorkTickWorkflow', interval: stuckMs },
  ].map(({ id, workflow, interval }) => ({
    scheduleId: id,
    spec: { intervals: [{ every: interval }] },
    action: {
      type: 'startWorkflow', workflowType: workflow, taskQueue: maintenanceTaskQueue,
      workflowExecutionTimeout: '10 minutes',
    },
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '1 minute', pauseOnFailure: false },
    memo: { purpose: workflow, policy: 'docs/background-work.md' },
  }));
}

/** Schedule IDs are installation-wide, not worker-instance IDs. A restart or
 * another registrar never unpauses, duplicates, or rewrites an existing schedule. */
export async function ensureBackgroundSchedules(client: Pick<ScheduleClient, 'create'>, env: NodeJS.ProcessEnv): Promise<void> {
  for (const options of backgroundScheduleOptions(env)) {
    try {
      await client.create(options);
    } catch (error) {
      if (!(error instanceof ScheduleAlreadyRunning)) throw error;
    }
  }
}
