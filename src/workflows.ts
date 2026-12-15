import {
  allHandlersFinished, ApplicationFailure, condition, defineSignal, defineUpdate, log, proxyActivities,
  setHandler, workflowInfo,
} from '@temporalio/workflow';
import type { createActivities } from './activities';
import { jiraDeliverySignal, steps, type RunIdentity, type RunKey, type Simulation } from './contracts';
import type { decisionStore } from './decision-store';
import {
  createDecisionGate, decisionUpdateName, waitForDecision, type DecisionNotification, type DecisionReply,
  type DecisionRequest, type DecisionResult,
} from './human-decision';
import type { createJiraActivities } from './jira-activities';

const { simulateStep } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  heartbeatTimeout: '20 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { recordHumanDecision, startSimulatedDecision, finishSimulatedDecision } =
  proxyActivities<Pick<ReturnType<typeof decisionStore>, 'recordHumanDecision'> & ReturnType<typeof createActivities>>({
    startToCloseTimeout: '30 seconds',
    retry: { initialInterval: '2 seconds', maximumInterval: '5 minutes' },
  });
const { notifyHumanDecision } = proxyActivities<{ notifyHumanDecision(input: DecisionNotification): Promise<void> }>({
  startToCloseTimeout: '15 seconds',
  scheduleToCloseTimeout: '5 minutes',
  retry: { initialInterval: '2 seconds', maximumInterval: '1 minute' },
});
const submitHumanDecision = defineUpdate<DecisionResult, [DecisionReply]>(decisionUpdateName);

async function resolveHumanDecision(run: RunIdentity, request: DecisionRequest, supervisor: string) {
  const gate = createDecisionGate(run, request, supervisor, Date.now);
  let recording: Promise<void> | undefined;
  setHandler(submitHumanDecision, async (reply) => {
    const result = gate.submit(reply);
    if (result.status === 'accepted' && result.current) recording = recordHumanDecision(run, result.current);
    if ('current' in result && result.current) await recording;
    return result;
  });
  const outcome = await waitForDecision(gate, (reminder) => {
    void notifyHumanDecision({ run, request, supervisor, reminder }).catch(() => {
      log.warn('Could not deliver human decision notification; the decision remains pending', { reminder });
    });
  }, (timeout) => condition(() => gate.current() !== null, timeout), Date.now);
  await recording;
  await condition(allHandlersFinished);
  return outcome;
}

export async function lead(input: Simulation, supervisor?: string): Promise<void> {
  const { workflowId, runId } = workflowInfo();
  const identity = { jiraKey: input.jiraKey, run: input.run, workflowId, executionId: runId };
  for (const [index, step] of steps.entries()) {
    if (step === 'human-approval' && input.decision && supervisor) {
      await startSimulatedDecision(identity, index + 1);
      const decision = await resolveHumanDecision(identity, input.decision, supervisor);
      await finishSimulatedDecision(identity, index + 1, decision);
      if (decision.action === 'reject') return;
      continue;
    }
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
