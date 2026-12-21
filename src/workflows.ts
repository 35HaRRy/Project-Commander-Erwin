import {
  allHandlersFinished, ApplicationFailure, CancellationScope, condition, defineSignal, defineUpdate, executeChild, isCancellation, log, patched, sleep,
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
import { nativeImplementationPermitted, planApprovalProblem, testWriterRequired } from './risk-gate';
import type { DependencyChange } from './implementation-store';
import type { NativeImplementationResult } from './implementation';
import { triageTaskForScheduledFiles } from './scheduler-scope';
import type { SchedulerTerminalOutcome } from './task-scheduler';
import { resolvePrApprovalMergeReadiness } from './pr-approval';
import { reviewFollowUpProposals } from './agent-task-proposal-review';
import { groupSubtasks, subagentActivityMaximumAttempts, subagentWorkflowId, type SubagentScheduleItem } from './subagent-execution';
import { mergeConflictHandoff, runNativeMergeQueueLoop, type MergeQueueMergeResult } from './merge-queue';
import { implementationBranch } from './implementation-branch';
import { costForStep } from './budget';

const { evaluateClarity, failClarity, finishClarity, pinRunAssignments, processAgentTaskProposals, recordJiraIntakeStep, simulateStep } = proxyActivities<ReturnType<typeof createActivities>>({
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

const { writeAcceptanceTests } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '2 hours',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { failNativeImplementation, implementNativeChange } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const {
  executeSubagentChild, finishSubagentExecution, prepareSubagentExecution, reviewSubagentChild,
} = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: subagentActivityMaximumAttempts },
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

const {
  prepareNativePrApproval, recordNativePrApprovalDecision, finishNativePrApproval, validateNativePrApproval,
} =
  proxyActivities<ReturnType<typeof createActivities>>({
    startToCloseTimeout: '60 seconds',
    retry: { initialInterval: '1 second', maximumAttempts: 3 },
  });

const { watchNativePrApprovalRevision } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 days',
  heartbeatTimeout: '20 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
});

const { correctHumanRejectedNativeChange } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { finishNativeMergeQueue, mergeNativeApprovedPr } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
});

const { correctMergeQueueConflict } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { completePostMerge } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '1 day',
  heartbeatTimeout: '2 minutes',
  retry: { initialInterval: '5 seconds', maximumInterval: '5 minutes', maximumAttempts: 5 },
});

const {
  deployConfirmedMerge,
  executeApprovedRollback,
  recordRollbackRejection,
  recordDeploymentIntervention,
} = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '2 seconds', maximumInterval: '1 minute', maximumAttempts: 5 },
});

const { captureRetroLessons, consolidateMemoryOnTaskClose } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '2 minutes',
  retry: { initialInterval: '1 second', maximumInterval: '15 seconds', maximumAttempts: 5 },
});

const { closeMergedRun } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '90 seconds',
  heartbeatTimeout: '2 seconds',
  // Keep retries available after the ten-minute close reservation expires; earlier retries
  // collide with that reservation while a timed-out Jira write may still be running.
  retry: { initialInterval: '2 seconds', maximumInterval: '5 minutes', maximumAttempts: 11 },
});
const { recordHumanDecisionRequest } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '30 seconds' },
});

const { notifyIndependentReviewEscalation } = proxyActivities<ReturnType<typeof createSlackActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { notifyMergeProtectionEscalation, notifyDeploymentIntervention } = proxyActivities<ReturnType<typeof createSlackActivities>>({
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
  const key = (request: { gate: string; revision: string; decisionRound?: number }) => `${request.gate}/${request.revision}/${request.decisionRound ?? 1}`;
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
    invalidate(request: DecisionRequest) {
      decisions.delete(key(request));
    },
  };
}

async function resolveHumanDecision(
  run: RunIdentity,
  request: DecisionRequest,
  supervisor: string,
  registry: ReturnType<typeof installDecisionHandler>,
  recordRequest = false,
) {
  const gate = createDecisionGate(run, request, supervisor, Date.now);
  registry.register(request, gate);
  if (recordRequest) await recordHumanDecisionRequest(run, request);
  const outcome = await waitForDecision(gate, (reminder) => {
    void notifyHumanDecision({ run, request, supervisor, reminder }).catch(() => {
      log.warn('Could not deliver human decision notification; the decision remains pending', { reminder });
    });
  }, (timeout) => condition(() => gate.current() !== null, timeout), Date.now);
  await registry.recording(request);
  await condition(allHandlersFinished);
  return outcome;
}


async function resolveNativePrApprovalDecision(
  run: RunIdentity,
  request: DecisionRequest,
  supervisor: string,
  registry: ReturnType<typeof installDecisionHandler>,
  recordRequest = false,
): Promise<{ status: 'decided'; outcome: DecisionOutcome } | { status: 'stale'; detail: string }> {
  const gate = createDecisionGate(run, request, supervisor, Date.now);
  registry.register(request, gate);
  if (recordRequest) await recordHumanDecisionRequest(run, request);
  const dayMs = 24 * 60 * 60 * 1000;
  let reminder = 0;
  let nextReminderAt = Date.now();
  const watcherScope = new CancellationScope();
  const watcher = watcherScope.run(() => watchNativePrApprovalRevision(run, request.revision));
  let watcherStopped = false;
  const stopWatcher = async () => {
    if (watcherStopped) return;
    watcherStopped = true;
    watcherScope.cancel();
    try {
      await watcher;
    } catch (error) {
      if (!isCancellation(error)) throw error;
    }
  };
  try {
    for (;;) {
      const existing = gate.current();
      if (existing) {
        await stopWatcher();
        await registry.recording(request);
        await condition(allHandlersFinished);
        return { status: 'decided', outcome: existing };
      }
      const now = Date.now();
      if (now >= nextReminderAt) {
        void notifyHumanDecision({ run, request, supervisor, reminder }).catch(() => {
          log.warn('Could not deliver PR approval notification; the decision remains pending', { reminder });
        });
        reminder += 1;
        nextReminderAt = now + (reminder === 1 ? dayMs : 7 * dayMs);
      }
      const waitScope = new CancellationScope();
      const waited = waitScope.run(async () => ({
        type: 'decision' as const,
        decided: await condition(() => gate.current() !== null, Math.max(1, nextReminderAt - Date.now())),
      }));
      const watched = watcher.then((validation) => ({ type: 'watcher' as const, validation }));
      const result = await Promise.race([waited, watched]);
      waitScope.cancel();
      try {
        await waited;
      } catch (error) {
        if (!isCancellation(error)) throw error;
      }
      if (result.type === 'watcher') {
        if (gate.current()) continue;
        registry.invalidate(request);
        return {
          status: 'stale',
          detail: 'detail' in result.validation
            ? result.validation.detail
            : 'The pending PR approval watcher ended before a decision',
        };
      }
      if (result.decided) continue;
    }
  } finally {
    await stopWatcher();
  }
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
  recordDecisionRequests = false,
): Promise<{ reservedCostMicros: number }> {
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
      return { reservedCostMicros: reservation.reservation.reservedCostMicros };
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
    }, supervisor, registry, recordDecisionRequests);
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

interface SubagentImplementationInput {
  parent: RunIdentity;
  item: SubagentScheduleItem;
  transientFailureOnce: boolean;
}

export async function subagentImplementation(input: SubagentImplementationInput): Promise<{
  subtaskId: string;
  implementationStatus: 'implemented';
  reviewStatus: 'not-required' | 'approved' | 'rejected';
}> {
  const { workflowId, runId } = workflowInfo();
  const implementation = await executeSubagentChild(
    input.parent,
    input.item,
    { workflowId, executionId: runId },
    input.transientFailureOnce,
  );
  let reviewStatus: 'not-required' | 'approved' | 'rejected' = 'not-required';
  if (input.item.requiresReview) {
    const review = await reviewSubagentChild(input.parent, input.item);
    reviewStatus = review.status;
  }
  return { subtaskId: input.item.id, implementationStatus: implementation.status, reviewStatus };
}

async function runOneSubagentChild(
  input: Simulation,
  identity: RunIdentity,
  item: SubagentScheduleItem,
): Promise<{ status: 'succeeded' | 'failed'; detail: string }> {
  try {
    const result = await executeChild(subagentImplementation, {
      workflowId: subagentWorkflowId(identity.workflowId, item),
      args: [{
        parent: identity,
        item,
        transientFailureOnce: input.subagent?.transientFailureSubtaskId === item.id,
      }],
    });
    if (result.reviewStatus === 'rejected') {
      return { status: 'failed', detail: `Subagent child '${item.id}' was rejected by its subtask review` };
    }
    return { status: 'succeeded', detail: `Subagent child '${item.id}' succeeded` };
  } catch (error) {
    if (isCancellation(error)) throw error;
    return {
      status: 'failed',
      detail: `Subagent child '${item.id}' failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function runSubagentExecution(
  input: Simulation,
  identity: RunIdentity,
  index: number,
  produced: ProducedTaskPlan,
  requiresReview: boolean,
  parentBudgetMicros: number,
) {
  const prepared = await prepareSubagentExecution(identity, index, produced, parentBudgetMicros, requiresReview);
  for (const group of groupSubtasks(prepared.schedule)) {
    const outcomes = await Promise.all(group.map((item) => runOneSubagentChild(input, identity, item)));
    const failure = outcomes.find((outcome) => outcome.status === 'failed');
    if (failure) return finishSubagentExecution(identity, index, failure.detail);
  }
  return finishSubagentExecution(identity, index);
}

interface PlanningState {
  clarity?: { assessment: ReadinessAssessment; decision?: DecisionOutcome };
  triageOutcome?: TriageOutcome;
  plan?: ProducedTaskPlan;
  planApproval?: DecisionOutcome;
  implementation?: {
    pullRequest: NativeImplementationResult['pullRequest'];
    branch?: string;
    agentTaskProposals?: NativeImplementationResult['agentTaskProposals'];
  };
  independentReview?: Parameters<typeof reviewFollowUpProposals>[0];
}

type StepExecution = {
  status: 'continue' | 'rejected';
  clarity?: PlanningState['clarity'];
  triageOutcome?: TriageOutcome;
  plan?: ProducedTaskPlan;
  planApproval?: DecisionOutcome;
  implementation?: {
    pullRequest: NativeImplementationResult['pullRequest'];
    branch?: string;
    agentTaskProposals?: NativeImplementationResult['agentTaskProposals'];
  };
  independentReview?: Parameters<typeof reviewFollowUpProposals>[0];
  runOutcome?: 'merged' | 'failed';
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

async function refreshReviewedNativePr(
  input: Simulation,
  identity: RunIdentity,
  supervisor: string | undefined,
  planning: PlanningState,
): Promise<{ status: 'approved' | 'rejected'; detail: string }> {
  if (!planning.plan) {
    throw ApplicationFailure.nonRetryable('The Task plan is required to refresh PR approval evidence', 'PrApprovalPlanMissing');
  }
  const verifyIndex = steps.indexOf('verify') + 1;
  const verification = await verifyNativeChange(
    identity,
    verifyIndex,
    input.task,
    planning.plan,
    planning.triageOutcome?.routing.effort ?? 'medium',
  );
  if (verification.status === 'unavailable') {
    throw ApplicationFailure.nonRetryable('Native CI verification became unavailable while refreshing PR approval evidence', 'CiVerificationUnavailable');
  }
  if (verification.status !== 'verified') {
    if (supervisor && verification.supervisorEscalation) {
      await notifyVerificationEscalation({ run: identity, escalation: verification.supervisorEscalation, supervisor });
    }
    return { status: 'rejected', detail: `CI did not verify the corrected PR revision: ${verification.detail}` };
  }

  const reviewIndex = steps.indexOf('independent-review') + 1;
  const review = await reviewNativeChange(
    identity,
    reviewIndex,
    input.task,
    planning.plan,
    planning.triageOutcome?.routing.tier ?? 'mid',
    planning.triageOutcome?.risk.isRisky === true,
  );
  if (review.status === 'unavailable') {
    throw ApplicationFailure.nonRetryable(
      review.detail ?? 'Independent review became unavailable while refreshing PR approval evidence',
      'IndependentReviewUnavailable',
    );
  }
  if (review.status !== 'approved') {
    if (supervisor && review.supervisorEscalation) {
      await notifyIndependentReviewEscalation({ run: identity, escalation: review.supervisorEscalation, supervisor });
    }
    return { status: 'rejected', detail: `Independent review did not approve the corrected PR revision: ${review.detail}` };
  }
  return { status: 'approved', detail: 'CI and independent review approved the current PR revision' };
}

async function runNativePrApprovalLoop(
  input: Simulation,
  identity: RunIdentity,
  index: number,
  supervisor: string | undefined,
  registry: ReturnType<typeof installDecisionHandler>,
  planning: PlanningState,
  evidenceBaseUrl: string | undefined,
  recordDecisionRequests = false,
): Promise<{ status: 'approved' | 'rejected'; detail: string; approvedRevision?: string | null; approvedBy?: string | null }> {
  if (!supervisor) {
    throw ApplicationFailure.nonRetryable('A supervisor is required for native PR approval', 'PrApprovalSupervisorUnavailable');
  }
  if (!planning.plan) {
    throw ApplicationFailure.nonRetryable('The Task plan is required for native PR approval', 'PrApprovalPlanMissing');
  }
  const evidenceBase = decisionEvidenceBase(evidenceBaseUrl);
  for (;;) {
    const prepared = await prepareNativePrApproval(identity, index, evidenceBase);
    if (prepared.status === 'unavailable') {
      throw ApplicationFailure.nonRetryable(prepared.detail, 'PrApprovalEvidenceUnavailable');
    }
    if (prepared.status === 'stale') {
      const refreshed = await refreshReviewedNativePr(input, identity, supervisor, planning);
      if (refreshed.status === 'rejected') return refreshed;
      continue;
    }

    const decisionWait = await resolveNativePrApprovalDecision(identity, prepared.request, supervisor, registry, recordDecisionRequests);
    if (decisionWait.status === 'stale') continue;
    const decision = decisionWait.outcome;
    const recorded = await recordNativePrApprovalDecision(identity, decision);
    if (recorded.status === 'stale') continue;
    if (decision.action === 'approve') {
      return { status: 'approved', detail: recorded.record.detail, approvedRevision: recorded.record.approvedRevision, approvedBy: recorded.record.approvedBy };
    }

    const correction = await correctHumanRejectedNativeChange(
      identity,
      index,
      input.task,
      planning.plan,
      decision,
      planning.triageOutcome?.routing.effort ?? 'medium',
    );
    if (correction.status === 'stale') {
      const staleRefresh = await refreshReviewedNativePr(input, identity, supervisor, planning);
      if (staleRefresh.status === 'rejected') return staleRefresh;
      continue;
    }
    if (correction.status !== 'corrected') {
      return { status: 'rejected', detail: correction.detail };
    }
    const refreshed = await refreshReviewedNativePr(input, identity, supervisor, planning);
    if (refreshed.status === 'rejected') return refreshed;
  }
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
  prApprovalEnabled: boolean,
  subagentChildWorkflowsEnabled: boolean,
  planning: PlanningState,
  evidenceBaseUrl: string | undefined,
  postMergeCloseEnabled: boolean,
  retroMemoryProposalsEnabled: boolean,
  memoryConsolidationEnabled: boolean,
  deployEnabled: boolean,
): Promise<StepExecution> {
  const scenario = input.scenario ?? 'success';
  const budgetReservation = await reserveWithBudgetApproval(input, identity, index, step, supervisor, registry, postMergeCloseEnabled);
  try {
    if (prApprovalEnabled && step === 'human-approval' && planning.implementation?.pullRequest) {
      const approval = await runNativePrApprovalLoop(
        input,
        identity,
        index,
        supervisor,
        registry,
        planning,
        evidenceBaseUrl,
        postMergeCloseEnabled,
      );
      await finishNativePrApproval(identity, index, approval.status, approval.detail);
      await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
      return { status: approval.status === 'rejected' ? 'rejected' : 'continue' };
    }

    if (step === 'human-approval' && input.decision && supervisor) {
      await startSimulatedDecision(identity, index);
      const decision = await resolveHumanDecision(identity, input.decision, supervisor, registry, postMergeCloseEnabled);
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
        identity, clarityDecisionRequest(identity, evaluated.assessment, evidenceBaseUrl), supervisor, registry, postMergeCloseEnabled,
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
        approval = await resolveHumanDecision(identity, planApprovalRequest(identity, produced, evidenceBaseUrl), supervisor, registry, postMergeCloseEnabled);
      }
      await finishTaskPlan(identity, index, produced, approval);
      await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
      return {
        status: approval?.action === 'reject' ? 'rejected' : 'continue',
        plan: produced,
        planApproval: approval,
      };
    }

    const riskTestWriterEnabled = step === 'implement' && patched('risk-plan-test-writer');
    if (riskTestWriterEnabled && planningEnabled && testWriterRequired(planning.triageOutcome)) {
      const producedPlan = planning.plan;
      if (!producedPlan) {
        await failUnstartedStep(identity, index, step, 'The risk-labelled Task has no stored plan for acceptance testing', 'AcceptanceTestPlanMissing');
      } else {
        const approvalProblem = planApprovalProblem(producedPlan.record.planSha256, planning.planApproval);
        if (approvalProblem) {
          await failUnstartedStep(identity, index, step, approvalProblem, 'PlanApprovalRevisionInvalid');
        }
        await writeAcceptanceTests(identity, index, producedPlan, input.task);
      }
    }

    if (scenario === 'success' && planningEnabled && subagentChildWorkflowsEnabled && step === 'implement'
      && planning.plan?.reassessment.mode === 'subagent-driven') {
      const execution = await runSubagentExecution(
        input,
        identity,
        index,
        planning.plan,
        planning.triageOutcome?.risk.isRisky === true,
        budgetReservation.reservedCostMicros,
      );
      const childActualCostMicros = execution.children.reduce((sum, child) => sum + (child.actualCostMicros ?? 0), 0);
      await settleStepBudget(
        identity, index, step, input.budget, scenario, execution.status === 'succeeded' ? 'succeeded' : 'failed',
        childActualCostMicros,
      );
      return { status: execution.status === 'succeeded' ? 'continue' : 'rejected' };
    }

    if (scenario === 'success' && planningEnabled && nativeImplementationEnabled && step === 'implement' && planning.plan
      && (riskTestWriterEnabled
        ? nativeImplementationPermitted(planning.plan.reassessment.mode, planning.triageOutcome)
        : planning.plan.reassessment.mode === 'native')) {
      let implementation = await implementNativeChange(identity, index, input.task, planning.plan);
      if (implementation.status !== 'unavailable') {
        if (implementation.status === 'dependency-approval-required') {
          const initialAgentTaskProposals = implementation.agentTaskProposals ?? [];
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
            postMergeCloseEnabled,
          );
          const resumedImplementation = await implementNativeChange(identity, index, input.task, planning.plan, approval);
          if (resumedImplementation.status !== 'unavailable' && initialAgentTaskProposals.length) {
            resumedImplementation.agentTaskProposals = [
              ...initialAgentTaskProposals,
              ...(resumedImplementation.agentTaskProposals ?? []),
            ];
          }
          implementation = resumedImplementation;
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
        return { status: implementation.status === 'rejected' ? 'rejected' : 'continue', implementation: implementation.status === 'succeeded'
          ? { pullRequest: implementation.pullRequest, branch: implementation.branch, agentTaskProposals: implementation.agentTaskProposals }
          : undefined };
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
      return { status: approved ? 'continue' : 'rejected', independentReview: review.status === 'approved' ? review : undefined };
    }

    if (prApprovalEnabled && step === 'merge-and-deploy' && planning.implementation?.pullRequest) {
      const readiness = await resolvePrApprovalMergeReadiness({
        validate: () => validateNativePrApproval(identity),
        renewApproval: () => runNativePrApprovalLoop(
          input,
          identity,
          steps.indexOf('human-approval') + 1,
          supervisor,
          registry,
          planning,
          evidenceBaseUrl,
          postMergeCloseEnabled,
        ),
      });
      if (readiness.status === 'rejected') {
        await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
        return { status: 'rejected' };
      }
      if (readiness.status !== 'merge-ready') {
        const detail = readiness.detail || 'The approved PR revision is not merge-ready';
        await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
        throw ApplicationFailure.nonRetryable(detail, 'PrApprovalNotMergeReady');
      }
      if (!planning.plan) {
        const detail = 'The Task plan is required before entering the native merge queue';
        await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
        throw ApplicationFailure.nonRetryable(detail, 'MergeQueuePlanMissing');
      }
      if (patched('native-merge-queue')) {
        const pullRequest = planning.implementation.pullRequest;
        const target = {
          ...pullRequest,
          // Histories written before the branch field can derive the deterministic implementation branch.
          branch: planning.implementation.branch ?? implementationBranch(identity.jiraKey, identity.run),
        };
        const runMergeLoop = (approvedRevision = readiness.approvedRevision, conflictRound = 0) => runNativeMergeQueueLoop({
          target,
          approvedRevision,
          initialConflictRound: conflictRound,
          mergeApprovedRevision: async ({ revision, conflictRound }): Promise<MergeQueueMergeResult> => {
            const result = await mergeNativeApprovedPr(identity, index, revision, conflictRound);
            if (result.status === 'merged') {
              return {
                status: 'merged',
                detail: result.detail,
                mergeCommitSha: result.mergeCommitSha,
                mergedAt: result.mergedAt,
              };
            }
            return {
              status: result.status,
              detail: result.detail,
              ...(result.handoff ? { handoff: result.handoff } : {}),
              ...(result.protectionBlocked ? { protectionBlocked: true } : {}),
            };
          },
          correctConflict: async (request) => correctMergeQueueConflict(
            identity,
            input.task,
            planning.plan!,
            request,
            planning.triageOutcome?.routing.effort ?? 'medium',
          ),
          verifyAndReview: async () => refreshReviewedNativePr(input, identity, supervisor, planning),
          renewApproval: async () => {
            const renewed = await runNativePrApprovalLoop(
              input,
              identity,
              steps.indexOf('human-approval') + 1,
              supervisor,
              registry,
              planning,
              evidenceBaseUrl,
              postMergeCloseEnabled,
            );
            if (renewed.status === 'rejected') return { status: 'rejected' as const, detail: renewed.detail };
            if (!renewed.approvedRevision) {
              return { status: 'rejected' as const, detail: 'Renewed approval did not bind a corrected PR revision' };
            }
            return {
              status: 'approved' as const,
              approvedRevision: renewed.approvedRevision,
              approvedBy: renewed.approvedBy ?? '',
              detail: renewed.detail,
            };
          },
        });
        let mergeResult = await runMergeLoop();
        let mergeLoopConflictRound = mergeResult.conflictRounds ?? 0;
        let protectionEscalated = false;
        while (mergeResult.status === 'blocked' && mergeResult.protectionBlocked && supervisor) {
          if (!protectionEscalated) {
            try {
              await notifyMergeProtectionEscalation({ run: identity, target, detail: mergeResult.detail, supervisor });
            } catch {
              log.warn('Merge protection escalation notification failed; continuing to poll for restored protection');
            }
            protectionEscalated = true;
          }
          await sleep('5 minutes');
          mergeResult = await runMergeLoop(mergeResult.approvedRevision ?? readiness.approvedRevision, mergeLoopConflictRound);
          mergeLoopConflictRound = mergeResult.conflictRounds ?? mergeLoopConflictRound;
        }
        if (mergeResult.status === 'merged') {
          if (deployEnabled) {
            let activeTarget = 'configured deployment target';
            let activeEvidenceUrl = `${decisionEvidenceBase(evidenceBaseUrl)}/runs/${encodeURIComponent(identity.jiraKey)}/${identity.run}/deployment`;
            try {
              const deployed = await deployConfirmedMerge(identity, index, input.task, mergeResult.mergeCommitSha ?? null);
              if ('record' in deployed && deployed.record.target) activeTarget = deployed.record.target;
              if (deployed.status === 'rollback-proposed' && deployed.record.rollbackProposal) {
                const proposal = deployed.record.rollbackProposal;
                activeTarget = proposal.target;
                activeEvidenceUrl = proposal.evidenceUrl;
                if (!supervisor) {
                  await recordDeploymentIntervention(
                    identity,
                    index,
                    `Rollback proposed for ${proposal.target} after failure (${proposal.reason}), but no supervisor is configured; operator intervention required`,
                  );
                } else {
                  const decision = await resolveHumanDecision(identity, {
                    gate: 'rollback-approval',
                    revision: proposal.revision,
                    decisionRound: 1,
                    reason: `Deployment or smoke check failed on ${proposal.target} (${proposal.reason}). Approve rollback to ${proposal.rollbackToRevision ?? 'previous healthy revision'} or reject for manual intervention.`,
                    evidenceUrl: proposal.evidenceUrl,
                    actions: ['approve', 'reject'],
                  }, supervisor, registry, true);
                  if (decision.action === 'approve') {
                    const rolledBack = await executeApprovedRollback(identity, index, decision);
                    if (rolledBack.status === 'rollback-failed') {
                      try {
                        await notifyDeploymentIntervention({
                          run: identity,
                          target: proposal.target,
                          detail: rolledBack.detail,
                          evidenceUrl: proposal.evidenceUrl,
                          supervisor,
                        });
                      } catch {
                        log.warn('Deployment intervention notification failed; intervention remains recorded');
                      }
                    }
                  } else {
                    const rejected = await recordRollbackRejection(identity, index, decision);
                    try {
                      await notifyDeploymentIntervention({
                        run: identity,
                        target: proposal.target,
                        detail: rejected.detail,
                        evidenceUrl: proposal.evidenceUrl,
                        supervisor,
                      });
                    } catch {
                      log.warn('Deployment intervention notification failed; intervention remains recorded');
                    }
                  }
                }
              }
            } catch (error) {
              const interventionReason = isCancellation(error)
                ? `Run was cancelled while deployment or rollback approval was pending on ${activeTarget}; operator intervention required`
                : `Deployment or rollback failed after exhausting retries on ${activeTarget}: ${error instanceof Error ? error.message : String(error)}; operator intervention required`;
              await CancellationScope.nonCancellable(async () => {
                try {
                  await recordDeploymentIntervention(identity, index, interventionReason);
                } catch {
                  log.warn('Failed to persist deployment intervention record after deployment error/cancellation');
                }
                if (supervisor) {
                  try {
                    await notifyDeploymentIntervention({
                      run: identity,
                      target: activeTarget,
                      detail: interventionReason,
                      evidenceUrl: activeEvidenceUrl,
                      supervisor,
                    });
                  } catch {
                    log.warn('Deployment intervention notification failed; intervention remains recorded');
                  }
                }
              });
              throw error;
            }
          }
          await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
          return { status: 'continue' };
        }
        const detail = mergeResult.detail || mergeConflictHandoff({ target, revision: readiness.approvedRevision, detail: 'The native merge queue did not merge the approved revision', round: 1 });
        if (mergeResult.status === 'rejected') {
          await finishNativeMergeQueue(identity, index, 'rejected', detail);
          await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
          return { status: 'rejected' };
        }
        await finishNativeMergeQueue(identity, index, 'failed', detail);
        await settleStepBudget(identity, index, step, input.budget, scenario, 'failed');
        throw ApplicationFailure.nonRetryable(detail, 'NativeMergeQueueNotMerged');
      }
    }

    const simulatedTask = triageTaskForScheduledFiles(input.task, input.schedulerCapacity?.plannedFiles);
    const proposals = step === 'post-merge' && patched('agent-task-proposals')
      ? [
          ...(input.agentTaskProposals ?? []),
          ...(planning.implementation?.agentTaskProposals ?? []),
          ...(planning.independentReview ? reviewFollowUpProposals(planning.independentReview) : []),
        ]
      : undefined;
    if (proposals?.length) await processAgentTaskProposals(identity, proposals, supervisor);
    if (postMergeCloseEnabled && step === 'post-merge' && planning.implementation?.pullRequest) {
      const projectedPostCloseSpendMicros = costForStep(input.budget, 'post-merge', 'actual', scenario, 'succeeded')
        + costForStep(input.budget, 'close', 'actual', scenario, 'succeeded');
      const postMerge = await completePostMerge(identity, index, input.task, { projectedPostCloseSpendMicros });
      if (postMerge.status === 'summarized') {
        if (retroMemoryProposalsEnabled) {
          try {
            await captureRetroLessons(identity, { projectKey: input.jiraKey.split('-')[0] });
          } catch {
            // Retro failure is recorded in retro_runs and can be retried via POST /runs/:jiraKey/:run/retro
            // without blocking Jira close or delaying unrelated Tasks.
          }
        }
        await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
        return { status: 'continue', runOutcome: postMerge.record.metrics.outcome };
      }
    }
    if (postMergeCloseEnabled && step === 'close' && planning.implementation?.pullRequest) {
      const close = await closeMergedRun(identity, index);
      if (close.status === 'closed') {
        if (memoryConsolidationEnabled) {
          try {
            await consolidateMemoryOnTaskClose(identity, { projectKey: input.jiraKey.split('-')[0] });
          } catch {
            // Consolidation failure is recorded in memory_consolidation_runs and retried on weekly schedule or via API.
          }
        }
        await settleStepBudget(identity, index, step, input.budget, scenario, 'succeeded');
        return { status: 'continue' };
      }
    }
    const output = subagentChildWorkflowsEnabled
      ? await simulateStep(identity, index, step, scenario, simulatedTask, input.plan, planning.plan?.reassessment.mode)
      : await simulateStep(identity, index, step, scenario, simulatedTask, input.plan);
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
  const assignmentPinsEnabled = patched('agent-assignment-run-pins');
  const planning: PlanningState = {};
  const prApprovalEnabled = patched('pr-approval-loop');
  const subagentChildWorkflowsEnabled = patched('subagent-child-workflows');
  const postMergeCloseEnabled = patched('post-merge-close');
  const retroMemoryProposalsEnabled = patched('retro-memory-proposals');
  const memoryConsolidationEnabled = patched('memory-consolidation');
  const deployEnabled = patched('labelled-deploy-and-rollback');
  let currentStepNumber = 1;
  let currentStep: Step = 'intake';
  let schedulerOutcome: SchedulerTerminalOutcome = 'completed';
  try {
    if (input.schedulerCapacity) {
      await startScheduledRun(identity, input.schedulerCapacity.leaseToken);
    }
    if (assignmentPinsEnabled) await pinRunAssignments(identity, input.task);
    for (const [index, step] of steps.entries()) {
      const stepNumber = index + 1;
      currentStepNumber = stepNumber;
      currentStep = step;
      const execution = budgeted
        ? await runBudgetedStep(input, identity, stepNumber, step, supervisor, registry, planningEnabled, nativeImplementationEnabled, verificationLoopEnabled, prApprovalEnabled, subagentChildWorkflowsEnabled, planning, evidenceBaseUrl, postMergeCloseEnabled, retroMemoryProposalsEnabled, memoryConsolidationEnabled, deployEnabled)
        : { status: await runUnbudgetedStep(input, identity, stepNumber, step, supervisor, registry) } as StepExecution;
      if (execution.clarity) planning.clarity = execution.clarity;
      if (execution.triageOutcome) planning.triageOutcome = execution.triageOutcome;
      if (execution.plan) planning.plan = execution.plan;
      if (execution.planApproval) planning.planApproval = execution.planApproval;
      if (execution.implementation) planning.implementation = execution.implementation;
      if (execution.independentReview) planning.independentReview = execution.independentReview;
      if (execution.runOutcome === 'failed') schedulerOutcome = 'failed';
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

const { admitJiraRun, projectJiraIntake, releaseJiraRun } = proxyActivities<ReturnType<typeof createJiraActivities>>({
  startToCloseTimeout: '90 seconds',
  scheduleToCloseTimeout: '1 day',
  retry: { initialInterval: '2 seconds', maximumInterval: '5 minutes' },
});

export async function jiraLead(input: RunKey, supervisor?: string, evidenceBaseUrl?: string): Promise<void> {
  const { workflowId, runId, namespace } = workflowInfo();
  const identity = { ...input, workflowId, executionId: runId };
  const registry = installDecisionHandler(identity);
  const assignmentPinsEnabled = patched('agent-assignment-run-pins');
  const fullDeliveryEnabled = patched('jira-lead-full-delivery');
  const retroMemoryProposalsEnabled = patched('retro-memory-proposals');
  const memoryConsolidationEnabled = patched('memory-consolidation');
  const deployEnabled = patched('labelled-deploy-and-rollback');
  let deliveries = 0;
  let currentStepNumber = 1;
  let currentStep: Step = 'intake';
  setHandler(defineSignal(jiraDeliverySignal), () => { deliveries++; });
  try {
    for (;;) {
      const checkedThrough = deliveries;
      const pilot = await admitJiraRun(identity);
      if (pilot) {
        if (assignmentPinsEnabled) {
          try {
            await pinRunAssignments(identity, pilot.task);
          } catch (error) {
            await releaseJiraRun(identity);
            throw error;
          }
        }
        await projectJiraIntake(identity, pilot, namespace);
        if (!fullDeliveryEnabled || !pilot.task) {
          return;
        }
        await recordJiraIntakeStep(identity, `Jira Task ${identity.jiraKey} admitted and projected to In Progress`);
        const simulation: Simulation = {
          jiraKey: input.jiraKey,
          run: input.run,
          task: pilot.task,
          budget: { projectAccountId: `project:${pilot.projectKey}` },
        };
        const planning: PlanningState = {};
        for (const [offset, step] of steps.slice(1).entries()) {
          const stepNumber = offset + 2;
          currentStepNumber = stepNumber;
          currentStep = step;
          const execution = await runBudgetedStep(
            simulation,
            identity,
            stepNumber,
            step,
            supervisor,
            registry,
            true,
            true,
            true,
            true,
            false,
            planning,
            evidenceBaseUrl,
            true,
            retroMemoryProposalsEnabled,
            memoryConsolidationEnabled,
            deployEnabled,
          );
          if (execution.clarity) planning.clarity = execution.clarity;
          if (execution.triageOutcome) planning.triageOutcome = execution.triageOutcome;
          if (execution.plan) planning.plan = execution.plan;
          if (execution.planApproval) planning.planApproval = execution.planApproval;
          if (execution.implementation) planning.implementation = execution.implementation;
          if (execution.independentReview) planning.independentReview = execution.independentReview;
          if (execution.status === 'rejected') {
            return;
          }
          if (step === 'implement' && !planning.implementation?.pullRequest) {
            throw ApplicationFailure.nonRetryable(
              'Jira full delivery requires a native pull request before verification and merge',
              'JiraDeliveryPullRequestRequired',
            );
          }
        }
        return;
      }
      if (deliveries === checkedThrough) {
        throw ApplicationFailure.nonRetryable('Task is not eligible for Jira intake', 'JiraIntakeNotAdmitted');
      }
    }
  } catch (error) {
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(async () => {
        await cleanupCancelledRun(identity, currentStepNumber, currentStep, undefined, 'success');
      });
    } else if (currentStepNumber > 1) {
      await CancellationScope.nonCancellable(async () => {
        await cleanupFailedRunArtifacts(identity);
      });
    }
    throw error;
  }
}
