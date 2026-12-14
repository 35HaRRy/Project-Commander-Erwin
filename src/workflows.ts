import { proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { createActivities } from './activities';
import { steps, type Simulation } from './contracts';

const { simulateStep } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  heartbeatTimeout: '20 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

export async function lead(input: Simulation): Promise<void> {
  const { workflowId, runId } = workflowInfo();
  const identity = { jiraKey: input.jiraKey, run: input.run, workflowId, executionId: runId };
  for (const [index, step] of steps.entries()) {
    await simulateStep(identity, index + 1, step, input.scenario ?? 'success');
  }
}
