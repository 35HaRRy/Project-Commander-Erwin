import {
  allHandlersFinished, ApplicationFailure, CancellationScope, condition, defineSignal, defineUpdate, isCancellation, log, patched,
  proxyActivities, setHandler, workflowInfo,
} from '@temporalio/workflow';
import type { createActivities, ProducedTaskPlan } from './activities';
import { jiraDeliverySignal, steps, type RunIdentity, type RunKey, type Simulation, type Step } from './contracts';
import type { decisionStore } from './decision-store';
import {
  createDecisionGate, decisionUpdateName, waitForDecision, type DecisionNotification, type DecisionOutcome,
  type DecisionReply, type DecisionRequest, type DecisionResult,
} from './human-decision';
import type { createJiraActivities } from './jira-activities';
import type { createSlackActivities } from './slack-decision';
import type { ReadinessAssessment } from './readiness';
import type { TriageOutcome } from './triage';
import type { DependencyChange } from './implementation-store';
import type { NativeImplementationResult } from './implementation';
import { triageTaskForScheduledFiles } from './scheduler-scope';
import type { SchedulerTerminalOutcome } from './task-scheduler';

const { evaluateClarity, failClarity, finishClarity, simulateStep } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  heartbeatTimeout: '20 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { cleanupCancelledRun, cleanupFailedRunArtifacts } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
});

const { failTaskPlan, finishTaskPlan, produceTaskPlan } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '5 minutes',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { failNativeImplementation, implementNativeChange } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { runSimulatedVerification, verifyNativeChange } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '2 hours',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { finishScheduledRun, startScheduledRun } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
});

const { notifyVerificationEscalation } = proxyActivities<ReturnType<typeof createSlackActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { reviewNativeChange } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '2 hours',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { notifyIndependentReviewEscalation } = proxyActivities<ReturnType<typeof createSlackActivities>>({
  startToCloseTimeout: '30 seconds',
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
    if (reservation.status === 'cancelled') {
      await condition(() => false);
      throw ApplicationFailure.nonRetryable('Run cancellation was requested before the budget reservation', 'RunCancellationRequested');
    }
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

interface PlanningState {
  clarity?: { assessment: ReadinessAssessment; decision?: DecisionOutcome };
  triageOutcome?: TriageOutcome;
  plan?: ProducedTaskPlan;
  implementation?: { pullRequest: NativeImplementationResult['pullRequest'] };
}

type StepExecution = {
  status: 'continue' | 'rejected';
  clarity?: PlanningState['clarity'];
  triageOutcome?: TriageOutcome;
  plan?: ProducedTaskPlan;
  implementation?: { pullRequest: NativeImplementationResult['pullRequest'] };
};

function decisionEvidenceBase(evidenceBaseUrl: string | undefined): string {
  const base = evidenceBaseUrl?.trim().replace(/\/+$/, '');
  if (!base) {
    throw ApplicationFailure.nonRetryable(
      'PC_ERWIN_PUBLIC_API_URL is required before requesting clarity or plan approval evidence',
      'DecisionEvidenceBaseUnavailable',
    );
  }
  return base;
}

function clarityDecisionRequest(
  identity: RunIdentity,
  assessment: ReadinessAssessment,
  evidenceBaseUrl: string | undefined,
): DecisionRequest {
  const fields = assessment.missing.map(({ field }) => field);
  const questions = assessment.missing.map(({ question }) => question).join(' ');
  const reason = `Definition of Ready is missing ${fields.join(', ')}. Choose Grill to answer the readiness questions or Start as is. Questions: ${questions}`;
  return {
    gate: 'clarity-gate',
    revision: fields.join('-').slice(0, 120) || 'complete',
    reason: reason.slice(0, 500),
    evidenceUrl: `${decisionEvidenceBase(evidenceBaseUrl)}/simulated-runs/${encodeURIComponent(identity.jiraKey)}/${identity.run}/events`,
    actions: ['grill', 'start-as-is'],
  };
}

function planApprovalRequest(
  identity: RunIdentity,
  produced: ProducedTaskPlan,
  evidenceBaseUrl: string | undefined,
): DecisionRequest {
  return {
    gate: 'plan-approval',
    revision: produced.record.planSha256,
    reason: `Risk-labelled Task plan ${produced.record.planSha256.slice(0, 12)} is ready. Approval is required before implementation.`,
    evidenceUrl: `${decisionEvidenceBase(evidenceBaseUrl)}/runs/${encodeURIComponent(identity.jiraKey)}/${identity.run}/plan`,
    actions: ['approve', 'reject'],
  };
}

function dependencyApprovalRequest(
  identity: RunIdentity,
  revision: string,
  dependencies: DependencyChange[],
  evidenceBaseUrl: string | undefined,
): DecisionRequest {
  const names = dependencies.map((item) => `${item.name} (${item.manifest})`).join(', ');
  return {
    gate: 'dependency-approval',
    revision,
    reason: `Native implementation added new dependencies: ${names}. Approval is required before they are committed.`,
    evidenceUrl: `${decisionEvidenceBase(evidenceBaseUrl)}/runs/${encodeURIComponent(identity.jiraKey)}/${identity.run}/implementation`,
    actions: ['approve', 'reject'],
  };
}

async function runBudgetedStep(
  input: Simulation,
  identity: RunIdentity,
  index: number,
  step: Step,
  supervisor: string | undefined,
  registry: ReturnType<typeof installDecisionHandler>,
  planningEnabled: boolean,
  nativeImplementationEnabled: boolean,
  verificationLoopEnabled: boolean,
  planning: PlanningState,
  evidenceBaseUrl: string | undefined,
): Promise<StepExecution> {
  const scenario = input.scenario ?? 'success';
  await reserveWithBudgetApproval(input, identity, index, step, supervisor, registry);
  try {
    if (step === 'human-approval' && input.decision && supervisor) {
      await startSimulatedDecision(identity, index);
      const decision = await resolveHumanDecision(identity, input.decision, supervisor, registry);
      await finishSimulatedDecision(identity, index, decision);
      await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
      return { status: decision.action === 'reject' ? 'rejected' : 'continue' };
    }

    if (planningEnabled && step === 'clarity-gate') {
      const evaluated = await evaluateClarity(identity, index, input.task);
      if (!evaluated.waiting) {
        await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
        return { status: 'continue', clarity: { assessment: evaluated.assessment } };
      }
      if (!supervisor) {
        const detail = 'Definition of Ready is incomplete and no supervisor is configured to choose grilling or starting as is';
        await failClarity(identity, index, detail);
        throw ApplicationFailure.nonRetryable(detail, 'ClaritySupervisorUnavailable');
      }
      const decision = await resolveHumanDecision(
        identity, clarityDecisionRequest(identity, evaluated.assessment, evidenceBaseUrl), supervisor, registry,
      );
      const clarity = await finishClarity(identity, index, evaluated.assessment, decision);
      await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
      return { status: 'continue', clarity };
    }

    if (planningEnabled && step === 'plan') {
      if (!planning.clarity) {
        throw ApplicationFailure.nonRetryable('The clarity gate did not produce a planning context', 'PlanningContextMissing');
      }
      const produced = input.schedulerCapacity?.plannedFiles
        ? await produceTaskPlan(identity, index, input.task, input.plan, planning.clarity, input.schedulerCapacity.plannedFiles)
        : await produceTaskPlan(identity, index, input.task, input.plan, planning.clarity);
      let approval: DecisionOutcome | undefined;
      if (planning.triageOutcome?.risk.requiresPlanApproval === true) {
        if (!supervisor) {
          const detail = 'Risk-labelled Task plan requires human approval, but no supervisor is configured';
          await failTaskPlan(identity, index, detail);
          throw ApplicationFailure.nonRetryable(detail, 'PlanApprovalSupervisorUnavailable');
        }
        approval = await resolveHumanDecision(identity, planApprovalRequest(identity, produced, evidenceBaseUrl), supervisor, registry);
      }
      await finishTaskPlan(identity, index, produced, approval);
      await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
      return {
        status: approval?.action === 'reject' ? 'rejected' : 'continue',
        plan: produced,
      };
    }

    if (scenario === 'success' && planningEnabled && nativeImplementationEnabled && step === 'implement' && planning.plan?.reassessment.mode === 'native') {
      let implementation = await implementNativeChange(identity, index, input.task, planning.plan);
      if (implementation.status !== 'unavailable') {
        if (implementation.status === 'dependency-approval-required') {
          const fingerprint = implementation.dependency.fingerprint;
          if (!fingerprint) {
            const detail = 'Native implementation requested dependency approval without a dependency fingerprint';
            await failNativeImplementation(identity, index, detail);
            throw ApplicationFailure.nonRetryable(detail, 'DependencyApprovalFingerprintMissing');
          }
          if (!supervisor) {
            const detail = 'New dependencies require human approval, but no supervisor is configured';
            await failNativeImplementation(identity, index, detail);
            throw ApplicationFailure.nonRetryable(detail, 'DependencyApprovalSupervisorUnavailable');
          }
          const approval = await resolveHumanDecision(
            identity,
            dependencyApprovalRequest(identity, fingerprint, implementation.dependency.newDependencies ?? [], evidenceBaseUrl),
            supervisor,
            registry,
          );
          implementation = await implementNativeChange(identity, index, input.task, planning.plan, approval);
        }
        if (implementation.status === 'dependency-approval-required') {
          const detail = 'Native implementation still requires dependency approval after the recorded decision';
          await failNativeImplementation(identity, index, detail);
          throw ApplicationFailure.nonRetryable(detail, 'DependencyApprovalInvalid');
        }
        if (implementation.status === 'unavailable') {
          const detail = 'Native implementation became unavailable during dependency approval';
          await failNativeImplementation(identity, index, detail);
          throw ApplicationFailure.nonRetryable(detail, 'NativeImplementationUnavailable');
        }
        await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
        return { status: implementation.status === 'rejected' ? 'rejected' : 'continue', implementation: implementation.status === 'succeeded' ? { pullRequest: implementation.pullRequest } : undefined };
      }
    }

    if (verificationLoopEnabled && step === 'verify' && planning.implementation?.pullRequest) {
      const verification = await verifyNativeChange(
        identity,
        index,
        input.task,
        planning.plan!,
        planning.triageOutcome?.routing.effort ?? 'medium',
      );
      if (verification.status === 'unavailable') {
        const detail = 'Native CI verification became unavailable after implementation produced a PR';
        await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
        throw ApplicationFailure.nonRetryable(detail, 'CiVerificationUnavailable');
      }
      const verified = verification.status === 'verified';
      if (!verified && supervisor && verification.supervisorEscalation) {
        await notifyVerificationEscalation({ run: identity, escalation: verification.supervisorEscalation, supervisor });
      }
      await settleStepBudget(identity, index, step, input.budget, scenario, verified ? 'succeeded' : 'failed');
      return { status: verified ? 'continue' : 'rejected' };
    }

    if (step === 'verify' && input.verification) {
      const verification = await runSimulatedVerification(identity, index, input.verification);
      const verified = verification.status === 'verified';
      if (!verified && supervisor && verification.supervisorEscalation) {
        await notifyVerificationEscalation({ run: identity, escalation: verification.supervisorEscalation, supervisor });
      }
      await settleStepBudget(identity, index, step, input.budget, scenario, verified ? 'succeeded' : 'failed');
      return { status: verified ? 'continue' : 'rejected' };
    }

    if (patched('independent-review-loop') && step === 'independent-review' && planning.implementation?.pullRequest) {
      const review = await reviewNativeChange(
        identity,
        index,
        input.task,
        planning.plan!,
        planning.triageOutcome?.routing.tier ?? 'mid',
        planning.triageOutcome?.risk.isRisky === true,
      );
      if (review.status === 'unavailable') {
        const detail = review.detail ?? 'Independent review became unavailable after implementation produced a verified PR';
        await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
        throw ApplicationFailure.nonRetryable(detail, 'IndependentReviewUnavailable');
      }
      const approved = review.status === 'approved';
      if (!approved && supervisor && review.supervisorEscalation) {
        await notifyIndependentReviewEscalation({ run: identity, escalation: review.supervisorEscalation, supervisor });
      }
      await settleStepBudget(identity, index, step, input.budget, scenario, approved ? 'succeeded' : 'failed');
      return { status: approved ? 'continue' : 'rejected' };
    }

    const output = await simulateStep(identity, index, step, scenario, triageTaskForScheduledFiles(input.task, input.schedulerCapacity?.plannedFiles), input.plan);
    await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
    return { status: 'continue', triageOutcome: output?.triageOutcome };
  } catch (error) {
    await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
    throw error;
  }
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
  await simulateStep(identity, index, step, input.scenario ?? 'success', triageTaskForScheduledFiles(input.task, input.schedulerCapacity?.plannedFiles), input.plan);
  return 'continue';
}

export async function lead(input: Simulation, supervisor?: string, evidenceBaseUrl?: string): Promise<void> {
  const { workflowId, runId } = workflowInfo();
  const identity = { jiraKey: input.jiraKey, run: input.run, workflowId, executionId: runId };
  const registry = installDecisionHandler(identity);
  const budgeted = patched('task-step-budget-reservations');
  const planningEnabled = patched('clarity-gate-and-task-planning');
  const nativeImplementationEnabled = patched('native-implementation-pilot');
  const verificationLoopEnabled = patched('ci-verification-loop');
  const planning: PlanningState = {};
  let currentStepNumber = 1;
  let currentStep: Step = 'intake';
  let schedulerOutcome: SchedulerTerminalOutcome = 'completed';
  try {
    if (input.schedulerCapacity) {
      await startScheduledRun(identity, input.schedulerCapacity.leaseToken);
    }
    for (const [index, step] of steps.entries()) {
      const stepNumber = index + 1;
      currentStepNumber = stepNumber;
      currentStep = step;
      const execution = budgeted
        ? await runBudgetedStep(input, identity, stepNumber, step, supervisor, registry, planningEnabled, nativeImplementationEnabled, verificationLoopEnabled, planning, evidenceBaseUrl)
        : { status: await runUnbudgetedStep(input, identity, stepNumber, step, supervisor, registry) } as StepExecution;
      if (execution.clarity) planning.clarity = execution.clarity;
      if (execution.triageOutcome) planning.triageOutcome = execution.triageOutcome;
      if (execution.plan) planning.plan = execution.plan;
      if (execution.implementation) planning.implementation = execution.implementation;
      if (execution.status === 'rejected') {
        schedulerOutcome = 'failed';
        return;
      }
    }
  } catch (error) {
    schedulerOutcome = isCancellation(error) ? 'cancelled' : 'failed';
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(async () => {
        await cleanupCancelledRun(identity, currentStepNumber, currentStep, input.budget, input.scenario ?? 'success');
      });
    } else {
      await CancellationScope.nonCancellable(async () => {
        await cleanupFailedRunArtifacts(identity);
      });
    }
    throw error;
  } finally {
    if (input.schedulerCapacity) {
      await CancellationScope.nonCancellable(async () => {
        await finishScheduledRun(identity, input.schedulerCapacity!.leaseToken, schedulerOutcome, `Lead workflow finished as ${schedulerOutcome}`);
      });
    }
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
  try {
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
  } catch (error) {
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(async () => {
        await cleanupCancelledRun(identity, 1, 'intake', undefined, 'success');
      });
    }
    throw error;
  }
}
