import { ApplicationFailure, defineSignal, proxyActivities, setHandler, workflowInfo } from '@temporalio/workflow';
import type { createActivities } from './activities';
import { jiraDeliverySignal, steps, type RunKey, type Simulation } from './contracts';
import type { createJiraActivities } from './jira-activities';

const { simulateStep } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  heartbeatTimeout: '20 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

export async function lead(input: Simulation): Promise<void> {
  const { workflowId, runId } = workflowInfo();
  const identity = { jiraKey: input.jiraKey, run: input.run, workflowId, executionId: runId };
  for (const [index, step] of steps.entries()) {
    await simulateStep(identity, index + 1, step, input.scenario ?? 'success', input.task, input.plan);
  }
}

const { admitJiraRun, projectJiraIntake } = proxyActivities<ReturnType<typeof createJiraActivities>>({
  startToCloseTimeout: '90 seconds',
  scheduleToCloseTimeout: '1 day',
  retry: { initialInterval: '2 seconds', maximumInterval: '5 minutes' },
});

export async function jiraLead(input: RunKey): Promise<void> {
  const { workflowId, runId, namespace } = workflowInfo();
  const identity = { ...input, workflowId, executionId: runId };
  let deliveries = 0;
  setHandler(defineSignal(jiraDeliverySignal), () => { deliveries++; });
  for (;;) {
    const checkedThrough = deliveries;
    const pilot = await admitJiraRun(identity);
    if (pilot) {
      await projectJiraIntake(identity, pilot, namespace);
      return;
    }
    if (deliveries === checkedThrough) {
      throw ApplicationFailure.nonRetryable('Task is not eligible for Jira intake', 'JiraIntakeNotAdmitted');
    }
  }
}
