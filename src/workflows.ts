import {
  allHandlersFinished, ApplicationFailure, condition, defineSignal, defineUpdate, log, patched, proxyActivities,
  setHandler, workflowInfo,
} from '@temporalio/workflow';
import type { createActivities } from './activities';
import { jiraDeliverySignal, steps, type RunIdentity, type RunKey, type Simulation, type Step } from './contracts';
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

// Ledger and terminal timeline mutations are idempotent; retry transient infrastructure failures rather than losing them.
const { reserveStepBudget, settleStepBudget, recordTaskBudgetDecision, recordUnstartedStepFailure } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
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

type DecisionGate = ReturnType<typeof createDecisionGate>;

function installDecisionHandler(run: RunIdentity) {
  const decisions = new Map<string, { gate: DecisionGate; recording?: Promise<void> }>();
  const key = (request: { gate: string; revision: string }) => `${request.gate}/${request.revision}`;
  setHandler(submitHumanDecision, async (reply) => {
    const registration = decisions.get(key(reply));
    if (!registration) return { status: 'stale' as const, current: null };
    const result = registration.gate.submit(reply);
    if (result.status === 'accepted' && result.current) {
      registration.recording = recordHumanDecision(run, result.current);
    }
    if ('current' in result && result.current) await registration.recording;
    return result;
  });
  return {
    register(request: DecisionRequest, gate: DecisionGate) {
      const bindingKey = key(request);
      if (decisions.has(bindingKey)) {
        throw ApplicationFailure.nonRetryable(`Duplicate human decision binding ${bindingKey}`, 'DuplicateDecisionBinding');
      }
      decisions.set(bindingKey, { gate });
    },
    async recording(request: DecisionRequest) {
      await decisions.get(key(request))?.recording;
    },
  };
}

async function resolveHumanDecision(
  run: RunIdentity,
  request: DecisionRequest,
  supervisor: string,
  registry: ReturnType<typeof installDecisionHandler>,
) {
  const gate = createDecisionGate(run, request, supervisor, Date.now);
  registry.register(request, gate);
  const outcome = await waitForDecision(gate, (reminder) => {
    void notifyHumanDecision({ run, request, supervisor, reminder }).catch(() => {
      log.warn('Could not deliver human decision notification; the decision remains pending', { reminder });
    });
  }, (timeout) => condition(() => gate.current() !== null, timeout), Date.now);
  await registry.recording(request);
  await condition(allHandlersFinished);
  return outcome;
}

async function failUnstartedStep(
  identity: RunIdentity,
  index: number,
  step: Step,
  detail: string,
  type: string,
): Promise<never> {
  await recordUnstartedStepFailure(identity, index, step, detail);
  throw ApplicationFailure.nonRetryable(detail, type);
}

async function reserveWithBudgetApproval(
  input: Simulation,
  identity: RunIdentity,
  index: number,
  step: Step,
  supervisor: string | undefined,
  registry: ReturnType<typeof installDecisionHandler>,
): Promise<void> {
  for (;;) {
    const reservation = await reserveStepBudget(identity, index, step, input.budget);
    if (reservation.status === 'reserved') {
      if (reservation.warning) {
        log.warn('Task budget warning threshold reached', {
          step, warnings: reservation.warnings.map(({ scope, committedMicros, effectiveCeilingMicros }) => ({
            scope, committedMicros, effectiveCeilingMicros,
          })),
        });
      }
      return;
    }
    if (reservation.status === 'blocked') {
      return await failUnstartedStep(
        identity, index, step,
        `Step ${step} cannot start: ${reservation.blockedScope} budget ceiling would be exceeded`,
        'ParentBudgetExceeded',
      );
    }

    const evidenceUrl = input.budget?.approvalEvidenceUrl;
    if (!supervisor || !evidenceUrl) {
      return await failUnstartedStep(
        identity, index, step,
        `Step ${step} cannot start until the Task budget is explicitly increased by ${reservation.requiredIncreaseMicros} micro-USD`,
        'TaskBudgetApprovalRequired',
      );
    }
    const increaseMicros = Math.max(
      reservation.requiredIncreaseMicros,
      input.budget?.approvalIncreaseMicros ?? 0,
    );
    const decision = await resolveHumanDecision(identity, {
      gate: 'task-budget',
      revision: `${index}-${increaseMicros}-${reservation.committedMicros}`,
      reason: `Task budget limit reached before ${step}; approve an exact increase of ${increaseMicros} micro-USD or refuse it`,
      evidenceUrl,
      actions: ['approve', 'reject'],
    }, supervisor, registry);
    await recordTaskBudgetDecision(identity, index, decision, increaseMicros, input.budget);
    if (decision.action === 'reject') {
      return await failUnstartedStep(
        identity, index, step,
        `Task budget increase of ${increaseMicros} micro-USD was refused by ${decision.actor}`,
        'TaskBudgetIncreaseRefused',
      );
    }
  }
}

async function runBudgetedStep(
  input: Simulation,
  identity: RunIdentity,
  index: number,
  step: Step,
  supervisor: string | undefined,
  registry: ReturnType<typeof installDecisionHandler>,
): Promise<'continue' | 'rejected'> {
  const scenario = input.scenario ?? 'success';
  await reserveWithBudgetApproval(input, identity, index, step, supervisor, registry);
  try {
    if (step === 'human-approval' && input.decision && supervisor) {
      await startSimulatedDecision(identity, index);
      const decision = await resolveHumanDecision(identity, input.decision, supervisor, registry);
      await finishSimulatedDecision(identity, index, decision);
      await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
      return decision.action === 'reject' ? 'rejected' : 'continue';
    }
    await simulateStep(identity, index, step, scenario, input.task, input.plan);
  } catch (error) {
    await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
    throw error;
  }
  await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
  return 'continue';
}

async function runUnbudgetedStep(
  input: Simulation,
  identity: RunIdentity,
  index: number,
  step: Step,
  supervisor: string | undefined,
  registry: ReturnType<typeof installDecisionHandler>,
): Promise<'continue' | 'rejected'> {
  if (step === 'human-approval' && input.decision && supervisor) {
    await startSimulatedDecision(identity, index);
    const decision = await resolveHumanDecision(identity, input.decision, supervisor, registry);
    await finishSimulatedDecision(identity, index, decision);
    return decision.action === 'reject' ? 'rejected' : 'continue';
  }
  await simulateStep(identity, index, step, input.scenario ?? 'success', input.task, input.plan);
  return 'continue';
}

export async function lead(input: Simulation, supervisor?: string): Promise<void> {
  const { workflowId, runId } = workflowInfo();
  const identity = { jiraKey: input.jiraKey, run: input.run, workflowId, executionId: runId };
  const registry = installDecisionHandler(identity);
  const budgeted = patched('task-step-budget-reservations');
  for (const [index, step] of steps.entries()) {
    const stepNumber = index + 1;
    const result = budgeted
      ? await runBudgetedStep(input, identity, stepNumber, step, supervisor, registry)
      : await runUnbudgetedStep(input, identity, stepNumber, step, supervisor, registry);
    if (result === 'rejected') return;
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
