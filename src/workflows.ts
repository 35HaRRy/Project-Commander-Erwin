import { reviewDiscussionRequest } from './independent-review';
import {fallbackDenialProof} from './provider-fallback-policy';
import { providerCapacityRetryDelay } from './provider-capacity-retry';
import {
  allHandlersFinished, ApplicationFailure, CancellationScope, condition, defineQuery, defineSignal, defineUpdate, executeChild, isCancellation, log, patched, sleep,
  proxyActivities, setHandler, startChild, workflowInfo, type ChildWorkflowHandle,
} from '@temporalio/workflow';
import type { createActivities, ProducedTaskPlan } from './activities';
import { jiraDeliverySignal, steps, type RunIdentity, type RunKey, type SimulatedTaskInput, type Simulation, type Step } from './contracts';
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
import {
  isMeaningfulDescriptionChange,
  jiraEditSignalName,
  recoveryUpdateName,
  waitForRecoveryResolution,
  waitForBudgetHoldResolution,
  validateBudgetHoldCommand,
  type BudgetHold,
  type JiraEditSignal,
  type RecoveryCommandInput,
  type RecoveryCommandResult,
  type RunCheckpoint,
} from './run-recovery';
import {
  resolveWorkflowVersionInfo,
  WORKFLOW_UPGRADE_PATCH_ID,
  WORKFLOW_VERSION_V2,
  workflowVersionQueryName,
  type WorkflowVersionInfo,
} from './workflow-versioning';
import { extractAcceptanceCriteria } from './jira-task-input';
import type { ReviewPolicyNotice } from './review-consent-store';
import { ReviewHoldRestart, reviewPolicyChangedSignalName, waitForReviewHoldResume } from './review-consent';
import type { createEmergencyControlActivities } from './emergency-controls-activities';
import {
  EMERGENCY_PAUSE_PATCH_ID,
  emergencyPauseQueryName,
  emergencyPauseSignalName,
  emergencyResumeSignalName,
  type EmergencyPauseSignal,
  type EmergencyPauseWorkflowState,
  type EmergencyResumeSignal,
} from './emergency-controls';

const workflowVersionQuery = defineQuery<WorkflowVersionInfo>(workflowVersionQueryName);
const emergencyPauseSignal = defineSignal<[EmergencyPauseSignal]>(emergencyPauseSignalName);
const emergencyResumeSignal = defineSignal<[EmergencyResumeSignal]>(emergencyResumeSignalName);
const emergencyPauseStateQuery = defineQuery<EmergencyPauseWorkflowState>(emergencyPauseQueryName);

const {
  recordChildSafeCheckpoint,
  recordRunSafeCheckpointPaused,
} = proxyActivities<ReturnType<typeof createEmergencyControlActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 5 },
});

const {prepareNativeProviderFallback,applyNativeProviderFallback}=proxyActivities<ReturnType<typeof createActivities>>({startToCloseTimeout:'30 seconds',retry:{maximumAttempts:3}});

const { checkWorkflowStep, abandonWorkflowStep } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 seconds',
  scheduleToCloseTimeout: '1 day',
  retry: { initialInterval: '2 seconds', maximumInterval: '1 minute' },
});

const { evaluateClarity, failClarity, finishClarity, pinRunAssignments, processAgentTaskProposals, recordJiraIntakeStep, recordRunWorkflowVersion, recheckTaskDescription, simulateStep } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  heartbeatTimeout: '20 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { cleanupCancelledRun, cleanupFailedRunArtifacts } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
});

const {
  approveBudgetViaRecoveryContinue,
  notifyRecoveryReminder,
  openRecoveryCheckpoint,
  recordRecoveryCommandOutcome,
  recordRecoveryEvent,
  resolveRecoveryCheckpoint,
} = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '60 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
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

const { claimScheduledPlanFiles, finishScheduledRun, startScheduledRun } = proxyActivities<ReturnType<typeof createActivities>>({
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

const { validateReviewDiscussionDecision } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 2 },
});

const {
  prepareNativePrApproval, recordNativePrApprovalDecision, finishNativePrApproval, validateNativePrApproval,
  invalidateNativePrApproval,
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
const { recordHumanDecisionRequest, recordToolPermissionDecision } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '30 seconds' },
});

const { notifyIndependentReviewEscalation } = proxyActivities<ReturnType<typeof createSlackActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

const { claimPendingReviewNotices, confirmReviewNotice } = proxyActivities<ReturnType<typeof createActivities>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});
const { notifyReviewPolicy } = proxyActivities<ReturnType<typeof createSlackActivities>>({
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

interface ReviewHoldController {
  stepGate?: StepGate;
  changes: number;
  emergencyPause?: EmergencyPauseController;
}

function installReviewHoldHandler(): ReviewHoldController {
  const controller: ReviewHoldController = { changes: 0 };
  setHandler(defineSignal(reviewPolicyChangedSignalName), () => { controller.changes++; });
  return controller;
}

async function deliverReviewNotices(
  notices: ReviewPolicyNotice[],
  supervisor: string | undefined,
  evidenceBaseUrl: string | undefined,
): Promise<void> {
  if (!supervisor) return;
  for (const notice of notices) {
    try {
      await notifyReviewPolicy({ notice, supervisor, evidenceBaseUrl });
      await confirmReviewNotice(notice.noticeId);
    } catch (error) {
      if (isCancellation(error)) throw error;
      log.warn('Review policy notice was not delivered; it stays pending', { noticeId: notice.noticeId });
    }
  }
}

/** Repeats an attempt until it is no longer held. Continue wakes it at once; provider restoration is found by polling. */
async function untilReviewPermitted<T>(
  controller: ReviewHoldController,
  attempt: () => Promise<{ held: boolean; result: T; notices: ReviewPolicyNotice[] }>,
  supervisor: string | undefined,
  evidenceBaseUrl: string | undefined,
  interruptOnRestart = false,
): Promise<T> {
  for (let waits = 0; ; waits++) {
    const seen = controller.changes;
    const { held, result, notices } = await attempt();
    await deliverReviewNotices(notices, supervisor, evidenceBaseUrl);
    if (!held) return result;
    const interrupt = interruptOnRestart && patched('interrupt-held-review-on-emergency-restart');
    await condition(
      () => controller.changes !== seen || Boolean(controller.emergencyPause?.isPauseRequested())
        || (interrupt && Boolean(controller.emergencyPause?.isRestartRequested())),
      Math.min(2 ** waits, 15) * 60_000,
    );
    await waitForReviewHoldResume(controller.emergencyPause, interrupt);
  }
}

async function pinUnderPolicy(
  controller: ReviewHoldController,
  identity: RunIdentity,
  task: Simulation['task'],
  supervisor: string | undefined,
  evidenceBaseUrl: string | undefined,
  requirePolicy = false,
): Promise<void> {
  if (!patched('scoped-review-consent')) {
    await pinRunAssignments(identity, task);
    return;
  }
  await untilReviewPermitted(controller, async () => {
    const pinned = await pinRunAssignments(identity, task, { holdSupported: true, requirePolicy });
    return { held: pinned.status === 'held', result: undefined, notices: pinned.notices };
  }, supervisor, evidenceBaseUrl);
}

type NativeReview = Awaited<ReturnType<typeof reviewNativeChange>>;
type ReviewWaiting = Extract<NativeReview, { status: 'held' | 'reselect-reviewer' }>;

async function reviewUnderPolicy(
  controller: ReviewHoldController,
  supervisor: string | undefined,
  evidenceBaseUrl: string | undefined,
  review: () => Promise<NativeReview>,
  identity: RunIdentity,
  initialAlreadyAdmitted = false,
): Promise<Exclude<NativeReview, ReviewWaiting>> {
  const waiting = (outcome: NativeReview): outcome is ReviewWaiting =>
    outcome.status === 'held' || outcome.status === 'reselect-reviewer';
  const guardedReview = async () => {
    await controller.stepGate?.('independent-review');
    return review();
  };
  const first = initialAlreadyAdmitted ? await review() : await guardedReview();
  if (!waiting(first)) {
    if (patched('scoped-review-consent')) {
      await deliverReviewNotices(await claimPendingReviewNotices(identity), supervisor, evidenceBaseUrl);
    }
    return first;
  }
  let pending: NativeReview | null = first;
  return untilReviewPermitted(controller, async () => {
    let outcome = pending ?? await guardedReview();
    pending = null;
    while (outcome.status === 'reselect-reviewer') outcome = await guardedReview();
    return {
      held: outcome.status === 'held',
      result: outcome as Exclude<NativeReview, ReviewWaiting>,
      notices: await claimPendingReviewNotices(identity),
    };
  }, supervisor, evidenceBaseUrl, true);
}

type DecisionGate = ReturnType<typeof createDecisionGate>;

function installDecisionHandler(run: RunIdentity) {
  const decisions = new Map<string, { gate: DecisionGate; recording?: Promise<void>; validate?: () => Promise<boolean>; supervisor?: string }>();
  const key = (request: { gate: string; revision: string; decisionRound?: number }) => `${request.gate}/${request.revision}/${request.decisionRound ?? 1}`;
  setHandler(submitHumanDecision, async (reply) => {
    // A live host-mediated ask is registered by the running activity, so it
    // uses a durable one-shot lease rather than an in-memory workflow gate.
    // The existing #147 authenticated update remains the sole decision entry.
    if (reply.gate === 'tool-permission') return recordToolPermissionDecision(run, reply);
    const registration = decisions.get(key(reply));
    if (!registration) return { status: 'stale' as const, current: null };
    if (registration.validate && !reply.verifiedByServer && reply.actor !== registration.supervisor) return { status: 'unauthorized' as const };
    if (!registration.gate.current() && registration.validate && !(await registration.validate())) {
      return { status: 'stale' as const, current: null };
    }
    // A registration may have been invalidated while an async validation ran.
    if (decisions.get(key(reply)) !== registration) return { status: 'stale' as const, current: null };
    const result = registration.gate.submit(reply);
    if (result.status === 'accepted' && result.current) {
      registration.recording = recordHumanDecision(run, result.current);
    }
    if ('current' in result && result.current) await registration.recording;
    return result;
  });
  return {
    register(request: DecisionRequest, gate: DecisionGate, validate?: () => Promise<boolean>, supervisor?: string) {
      const bindingKey = key(request);
      if (decisions.has(bindingKey)) {
        throw ApplicationFailure.nonRetryable(`Duplicate human decision binding ${bindingKey}`, 'DuplicateDecisionBinding');
      }
      decisions.set(bindingKey, { gate, validate, supervisor });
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
  validate?: () => Promise<boolean>,
) {
  const gate = createDecisionGate(run, request, supervisor, Date.now);
  registry.register(request, gate, validate, supervisor);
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


/** Discussion is a distinct authorized decision, never an approval. The activity
 * validates the durable answer and exact head again before any correction. */
async function reviewWithDiscussion(
  controller: ReviewHoldController,
  supervisor: string | undefined,
  evidenceBaseUrl: string | undefined,
  review: (decision?: DecisionOutcome) => Promise<NativeReview>,
  identity: RunIdentity,
  registry: ReturnType<typeof installDecisionHandler>,
  initialAlreadyAdmitted = false,
): Promise<Exclude<NativeReview, ReviewWaiting>> {
  let result = await reviewUnderPolicy(controller, supervisor, evidenceBaseUrl, () => review(), identity, initialAlreadyAdmitted);
  while (result.status === 'blocked' && result.supervisorEscalation?.reason === 'needs-discussion' && supervisor) {
    if (!patched('review-discussion-v1')) return result;
    const request = reviewDiscussionRequest(result, `${decisionEvidenceBase(evidenceBaseUrl)}/dashboard/tasks/${encodeURIComponent(identity.jiraKey)}/${identity.run}`);
    if (!request) return result;
    const decision = await resolveHumanDecision(identity, request, supervisor, registry, true,
      () => validateReviewDiscussionDecision(identity, request));
    registry.invalidate(request);
    if (decision.action === 'grill') await controller.stepGate?.('implement');
    result = await reviewUnderPolicy(controller, supervisor, evidenceBaseUrl, () => review(decision), identity);
  }
  return result;
}


/** Exact new patched workflow boundary, after the failed attempt settled. Never
 * changes an active session or retries an explicitly rejected fallback proposal. */
async function resolveCapacityFallback(error:unknown,step:Step,run:RunIdentity,supervisor:string|undefined,registry:ReturnType<typeof installDecisionHandler>,evidenceBaseUrl:string|undefined):Promise<'applied'|'hold'|'wait-reset'> {
  const proof=fallbackDenialProof(error,step);
  if(!proof||!patched('provider-fallback-policy-v1'))return 'wait-reset';
  const prepared=await prepareNativeProviderFallback(run,proof,`${decisionEvidenceBase(evidenceBaseUrl)}/dashboard/tasks/${encodeURIComponent(run.jiraKey)}/${run.run}`);
  if(!prepared.proposal)return 'wait-reset';
  if(prepared.proposal.mode==='controlled'){
    if(!supervisor)return 'hold';
    const decision=await resolveHumanDecision(run,prepared.proposal.request,supervisor,registry,true);
    registry.invalidate(prepared.proposal.request);
    if(decision.action!=='approve')return 'hold';
  }
  return await applyNativeProviderFallback(run,proof)?'applied':'hold';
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

function installRecoveryAndEditHandlers(identity: RunIdentity) {
  let activeCheckpoint: RunCheckpoint | null = null;
  let expectingCheckpointId: string | null = null;
  let checkpointSequence = 0;
  let pendingCommand: RecoveryCommandInput | null = null;
  let budgetReminderAt: number | null = null;
  let pendingReplan: JiraEditSignal | null = null;
  const seenJiraEditEventIds = new Set<string>();
  const resolvedCheckpointIds = new Set<string>();
  const acceptedCommands = new Map<string, RecoveryCommandResult>();
  const processedCommands = new Map<string, RecoveryCommandResult>();

  setHandler(defineSignal<[JiraEditSignal]>(jiraEditSignalName), (signal) => {
    if (!signal?.eventId || seenJiraEditEventIds.has(signal.eventId)) return;
    seenJiraEditEventIds.add(signal.eventId);
    pendingReplan = signal;
  });

  setHandler(defineUpdate<RecoveryCommandResult, [RecoveryCommandInput]>(recoveryUpdateName), async (cmd) => {
    const existing = acceptedCommands.get(cmd.commandId);
    if (existing) {
      return { ...existing, status: 'duplicate' };
    }
    if (cmd.executionId && cmd.executionId !== identity.executionId) {
      const detail = 'Execution ID does not match the active Run execution';
      await recordRecoveryCommandOutcome({
        commandId: cmd.commandId,
        jiraKey: identity.jiraKey,
        run: identity.run,
        checkpointId: cmd.checkpointId ?? null,
        command: cmd.command,
        actor: cmd.actor,
        channel: cmd.channel,
        outcome: 'stale',
        detail,
      });
      return { status: 'stale', command: cmd.command, checkpoint: activeCheckpoint, detail };
    }
    if (cmd.checkpointId && resolvedCheckpointIds.has(cmd.checkpointId)) {
      const detail = `Checkpoint ${cmd.checkpointId} was already resolved`;
      await recordRecoveryCommandOutcome({
        commandId: cmd.commandId,
        jiraKey: identity.jiraKey,
        run: identity.run,
        checkpointId: cmd.checkpointId,
        command: cmd.command,
        actor: cmd.actor,
        channel: cmd.channel,
        outcome: 'stale',
        detail,
      });
      return { status: 'stale', command: cmd.command, checkpoint: activeCheckpoint, detail };
    }
    if (!activeCheckpoint && expectingCheckpointId && (!cmd.checkpointId || cmd.checkpointId === expectingCheckpointId)) {
      await condition(() => activeCheckpoint !== null || expectingCheckpointId === null);
    }
    if (!activeCheckpoint || pendingCommand !== null) {
      const detail = 'No recovery checkpoint is currently waiting for a command';
      await recordRecoveryCommandOutcome({
        commandId: cmd.commandId,
        jiraKey: identity.jiraKey,
        run: identity.run,
        checkpointId: cmd.checkpointId ?? null,
        command: cmd.command,
        actor: cmd.actor,
        channel: cmd.channel,
        outcome: 'stale',
        detail,
      });
      return { status: 'stale', command: cmd.command, checkpoint: activeCheckpoint, detail };
    }
    if (cmd.checkpointId && cmd.checkpointId !== activeCheckpoint.checkpointId) {
      const detail = `Checkpoint ${cmd.checkpointId} does not match active checkpoint ${activeCheckpoint.checkpointId}`;
      await recordRecoveryCommandOutcome({
        commandId: cmd.commandId,
        jiraKey: identity.jiraKey,
        run: identity.run,
        checkpointId: cmd.checkpointId,
        command: cmd.command,
        actor: cmd.actor,
        channel: cmd.channel,
        outcome: 'stale',
        detail,
      });
      return { status: 'stale', command: cmd.command, checkpoint: activeCheckpoint, detail };
    }

    const targetCheckpoint = activeCheckpoint;
    if (targetCheckpoint.budgetHold) {
      const validated = validateBudgetHoldCommand(targetCheckpoint.budgetHold, cmd);
      if (validated.error) return { status: 'invalid', command: cmd.command, checkpoint: targetCheckpoint, detail: validated.error };
      if (cmd.budgetAction === 'remind') {
        budgetReminderAt = Date.now() + 15 * 60 * 1000;
        const result: RecoveryCommandResult = {status: 'accepted', command: cmd.command, checkpoint: targetCheckpoint, detail: 'Task remains blocked; reminder scheduled in 15 minutes'};
        acceptedCommands.set(cmd.commandId, result);
        await recordRecoveryCommandOutcome({
          commandId: cmd.commandId, jiraKey: identity.jiraKey, run: identity.run, checkpointId: targetCheckpoint.checkpointId,
          command: cmd.command, actor: cmd.actor, channel: cmd.channel, outcome: 'accepted', detail: result.detail,
        });
        return result;
      }
      if (validated.increaseMicros !== undefined) cmd = { ...cmd, extraBudgetMicros: validated.increaseMicros };
    } else if (cmd.budgetAction) {
      return { status: 'invalid', command: cmd.command, checkpoint: targetCheckpoint, detail: 'This checkpoint does not support budget actions' };
    }
    resolvedCheckpointIds.add(targetCheckpoint.checkpointId);
    pendingCommand = { ...cmd, checkpointId: targetCheckpoint.checkpointId };
    await condition(() => processedCommands.has(cmd.commandId));
    const finalResult = processedCommands.get(cmd.commandId)!;
    acceptedCommands.set(cmd.commandId, finalResult);
    return finalResult;
  });

  return {
    nextCheckpointId(prefix: string, stepNumber: number): string {
      checkpointSequence++;
      return `${prefix}:${stepNumber}:${checkpointSequence}`;
    },
    prepareCheckpoint(checkpointId: string) {
      expectingCheckpointId = checkpointId;
    },
    async waitForCheckpoint(
      checkpoint: RunCheckpoint,
      options?: { supervisor?: string; enableReminders?: boolean },
    ): Promise<RecoveryCommandInput> {
      activeCheckpoint = checkpoint;
      expectingCheckpointId = null;
      pendingCommand = null;
      if (checkpoint.budgetHold) {
        budgetReminderAt = null;
        await waitForBudgetHoldResolution({
          now: Date.now,
          isResolved: () => pendingCommand !== null,
          manualReminderAt: () => budgetReminderAt,
          clearManualReminder: () => { budgetReminderAt = null; },
          periodic: options?.enableReminders === true,
          waitForChange: (requested, waitMs) => waitMs === undefined
            ? condition(() => pendingCommand !== null || budgetReminderAt !== requested).then(() => true)
            : condition(() => pendingCommand !== null || budgetReminderAt !== requested, waitMs),
          onReminder: async (reminder) => {
            try {
              await notifyRecoveryReminder({run: identity, checkpoint, supervisor: options?.supervisor, reminder});
            } catch {
              log.warn('Could not deliver budget reminder; Task remains blocked', {checkpointId: checkpoint.checkpointId});
            }
          },
        });
      } else if (options?.enableReminders) {
        await waitForRecoveryResolution({
          isResolved: () => pendingCommand !== null,
          wait: (ms) => condition(() => pendingCommand !== null, ms),
          onReminder: async (reminder) => {
            try {
              await notifyRecoveryReminder({
                run: identity,
                checkpoint,
                supervisor: options.supervisor,
                reminder,
              });
            } catch {
              log.warn('Could not deliver recovery checkpoint reminder; checkpoint remains waiting', {
                checkpointId: checkpoint.checkpointId,
                reminder,
              });
            }
          },
        });
      } else {
        await condition(() => pendingCommand !== null);
      }
      const command = pendingCommand!;
      activeCheckpoint = null;
      pendingCommand = null;
      return command;
    },
    markProcessed(commandId: string, result: RecoveryCommandResult) {
      processedCommands.set(commandId, result);
      acceptedCommands.set(commandId, result);
    },
    hasPendingReplan() {
      return pendingReplan !== null;
    },
    consumePendingReplan(): JiraEditSignal | null {
      const next = pendingReplan;
      pendingReplan = null;
      return next;
    },
  };
}

function restartTargetIndex(stepIdx: number, planningEnabled: boolean, hasClarity: boolean): number {
  const planIdx = steps.indexOf('plan');
  if (stepIdx < planIdx) {
    return stepIdx;
  }
  if (planningEnabled && !hasClarity) {
    return steps.indexOf('clarity-gate');
  }
  return planIdx;
}

type RecoveryController = ReturnType<typeof installRecoveryAndEditHandlers>;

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
  recoveryController?: RecoveryController,
  runRecoveryEnabled = false,
  budgetAttempt?: number,
  enableRecoveryReminders = false,
  stepGate?: StepGate,
): Promise<{ reservedCostMicros: number; action?: 'restart-from-plan' | 'cancel'; replanBudgetMicros?: number }> {
  for (;;) {
    // Every attempt, including a retry after human budget approval, must
    // obtain admission before reserving shared capacity.
    await stepGate?.(step);
    const reservation = budgetAttempt !== undefined
      ? await reserveStepBudget(identity, index, step, input.budget, budgetAttempt)
      : await reserveStepBudget(identity, index, step, input.budget);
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
    const approvedHoldActions = patched('approved-budget-hold-actions-140');
    if (reservation.status === 'blocked' && approvedHoldActions && runRecoveryEnabled && recoveryController && (input.recovery?.budgetBlockViaRecovery || input.recovery?.enabled)) {
      const scope = reservation.blockedScope;
      const period = reservation.currentPeriod;
      const [year, month] = period ? period.split('-').map(Number) : [0, 0];
      const resetAt = period && (scope === 'project' || scope === 'global')
        ? new Date(Date.UTC(year, month, 1)).toISOString() : null;
      const budgetHold: BudgetHold = { scope, ceilingMicros: reservation.ceilingMicros, requiredIncreaseMicros: null, resetAt, remainingMicros: reservation.remainingMicros };
      const checkpointId = recoveryController.nextCheckpointId('budget', index);
      recoveryController.prepareCheckpoint(checkpointId);
      const checkpoint = await openRecoveryCheckpoint({run: identity, checkpointId, kind: 'budget-block', stepNumber: index, step,
        detail: `Step ${step} cannot start: ${scope} budget ceiling would be exceeded`, budgetHold, supervisor});
      const command = await recoveryController.waitForCheckpoint(checkpoint, {supervisor, enableReminders: enableRecoveryReminders});
      const detail = command.budgetAction === 'wait-reset' ? 'Waiting for renewable budget reset before checking admission again'
        : command.command === 'restart-from-plan' ? 'Replanning within remaining budget' : 'Task cancelled from budget hold';
      const resolved = await resolveRecoveryCheckpoint({run: identity, checkpointId, command: command.command,
        actor: command.actor, channel: command.channel, commandId: command.commandId, detail});
      recoveryController.markProcessed(command.commandId, {status: 'accepted', command: command.command, checkpoint: resolved.checkpoint ?? checkpoint, detail});
      if (command.budgetAction === 'wait-reset' && resetAt) {
        const delay = Date.parse(resetAt) - Date.now();
        await sleep(delay > 0 ? delay : 15 * 60 * 1000);
        continue;
      }
      return {reservedCostMicros: 0, action: command.command === 'restart-from-plan' ? 'restart-from-plan' : 'cancel', replanBudgetMicros: budgetHold.remainingMicros};
    }
    if (reservation.status === 'blocked') {
      return await failUnstartedStep(
        identity, index, step,
        `Step ${step} cannot start: ${reservation.blockedScope} budget ceiling would be exceeded`,
        'ParentBudgetExceeded',
      );
    }

    const increaseMicros = Math.max(
      reservation.requiredIncreaseMicros,
      input.budget?.approvalIncreaseMicros ?? 0,
    );
    if (runRecoveryEnabled && recoveryController && (input.recovery?.budgetBlockViaRecovery || input.recovery?.enabled)) {
      const checkpointId = recoveryController.nextCheckpointId('budget', index);
      recoveryController.prepareCheckpoint(checkpointId);
      const checkpoint = await openRecoveryCheckpoint({
        run: identity,
        checkpointId,
        kind: 'budget-block',
        stepNumber: index,
        step,
        detail: `Task budget limit reached before ${step}; extra ${increaseMicros} micro-USD required`,
        requiredBudgetIncreaseMicros: increaseMicros,
        ...(approvedHoldActions ? {budgetHold: {scope: 'task' as const, ceilingMicros: reservation.effectiveCeilingMicros, requiredIncreaseMicros: increaseMicros, maxIncreaseMicros: reservation.maxIncreaseMicros, remainingMicros: reservation.remainingMicros, resetAt: null}} : {}),
        supervisor,
      });
      const command = await recoveryController.waitForCheckpoint(checkpoint, {
        supervisor,
        enableReminders: enableRecoveryReminders,
      });
      if (command.command === 'continue') {
        const effectiveIncrease = checkpoint.budgetHold ? command.extraBudgetMicros! : Math.max(increaseMicros, command.extraBudgetMicros ?? 0);
        const approval = await approveBudgetViaRecoveryContinue({
          run: identity,
          stepNumber: index,
          checkpointId,
          actor: command.actor,
          channel: command.channel,
          commandId: command.commandId,
          increaseMicros: effectiveIncrease,
          budget: input.budget,
        });
        const resolved = await resolveRecoveryCheckpoint({
          run: identity,
          checkpointId,
          command: 'continue',
          actor: command.actor,
          channel: command.channel,
          commandId: command.commandId,
          budgetDecisionId: approval.decisionId,
          detail: `Approved extra budget of ${effectiveIncrease} micro-USD via continue`,
        });
        recoveryController.markProcessed(command.commandId, {
          status: 'accepted',
          command: 'continue',
          checkpoint: resolved.checkpoint ?? checkpoint,
          budgetDecisionId: approval.decisionId,
          detail: `Extra budget of ${effectiveIncrease} micro-USD explicitly approved; continuing at ${step}`,
        });
        continue;
      }
      const resolved = await resolveRecoveryCheckpoint({
        run: identity,
        checkpointId,
        command: command.command,
        actor: command.actor,
        channel: command.channel,
        commandId: command.commandId,
        detail: command.command === 'restart-from-plan'
          ? `Restarting from plan after budget block at ${step}`
          : `Cancelled Run from budget block at ${step}`,
      });
      recoveryController.markProcessed(command.commandId, {
        status: 'accepted',
        command: command.command,
        checkpoint: resolved.checkpoint ?? checkpoint,
        budgetDecisionId: null,
        detail: command.command === 'restart-from-plan'
          ? `Restarting Run from plan after budget block at ${step}`
          : `Cancelling Run from budget block at ${step}`,
      });
      return { reservedCostMicros: 0, action: command.command, replanBudgetMicros: checkpoint.budgetHold?.remainingMicros };
    }

    const evidenceUrl = input.budget?.approvalEvidenceUrl;
    if (!supervisor || !evidenceUrl) {
      return await failUnstartedStep(
        identity, index, step,
        `Step ${step} cannot start until the Task budget is explicitly increased by ${reservation.requiredIncreaseMicros} micro-USD`,
        'TaskBudgetApprovalRequired',
      );
    }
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
  let pauseRequested: EmergencyPauseSignal | null = null;
  let resumeDirective: EmergencyResumeSignal | null = null;

  setHandler(emergencyPauseSignal, (signal) => {
    pauseRequested = signal;
    resumeDirective = null;
  });
  setHandler(emergencyResumeSignal, (signal) => {
    resumeDirective = signal;
    pauseRequested = null;
  });

  const pauseIfNeeded = async (stage: string): Promise<boolean> => {
    if (!pauseRequested) return false;
    await recordChildSafeCheckpoint({
      parentJiraKey: input.parent.jiraKey,
      parentRun: input.parent.run,
      childWorkflowId: workflowId,
      subtaskId: input.item.id,
      status: 'paused',
      checkpointDetail: `Subagent child '${input.item.id}' paused safely before ${stage}`,
    });
    await condition(() => resumeDirective !== null);
    const directive = resumeDirective;
    resumeDirective = null;
    await recordChildSafeCheckpoint({
      parentJiraKey: input.parent.jiraKey,
      parentRun: input.parent.run,
      childWorkflowId: workflowId,
      subtaskId: input.item.id,
      status: 'resumed',
      checkpointDetail: `Subagent child '${input.item.id}' resumed before ${stage}`,
    });
    return directive?.choice === 'restart-from-plan' || directive?.choice === 'restart-from-beginning';
  };

  if (await pauseIfNeeded('implementation')) {
    return { subtaskId: input.item.id, implementationStatus: 'implemented', reviewStatus: 'not-required' };
  }
  const implementation = await executeSubagentChild(
    input.parent,
    input.item,
    { workflowId, executionId: runId },
    input.transientFailureOnce,
  );
  let reviewStatus: 'not-required' | 'approved' | 'rejected' = 'not-required';
  if (input.item.requiresReview) {
    if (await pauseIfNeeded('subtask-review')) {
      return { subtaskId: input.item.id, implementationStatus: implementation.status, reviewStatus: 'not-required' };
    }
    const review = await reviewSubagentChild(input.parent, input.item);
    reviewStatus = review.status;
  }
  return { subtaskId: input.item.id, implementationStatus: implementation.status, reviewStatus };
}

interface EmergencyPauseController {
  isPauseRequested: () => boolean;
  isRestartRequested: () => boolean;
  registerChild: (childId: string, handle: ChildWorkflowHandle<typeof subagentImplementation>) => void;
  unregisterChild: (childId: string) => void;
  waitIfPaused: (stepNumber: number, step: Step) => Promise<EmergencyResumeSignal | null>;
  /** Pauses without consuming the resume choice, so a restart still applies before the next step. */
  waitWithinStep: () => Promise<void>;
}

function installEmergencyPauseController(identity: RunIdentity): EmergencyPauseController {
  let pauseRequested: EmergencyPauseSignal | null = null;
  let paused = false;
  let checkpointStep: string | null = null;
  let checkpointStepNumber: number | null = null;
  let resumeDirective: EmergencyResumeSignal | null = null;
  let currentStepNumber = 1;
  let currentStep: Step = 'intake';
  const activeChildren = new Map<string, ChildWorkflowHandle<typeof subagentImplementation>>();

  setHandler(emergencyPauseStateQuery, () => ({
    paused,
    pausing: Boolean(pauseRequested) && !paused,
    checkpointStep,
    checkpointStepNumber,
    reason: pauseRequested?.reason ?? null,
  }));

  setHandler(emergencyPauseSignal, async (signal) => {
    pauseRequested = signal;
    resumeDirective = null;
    for (const handle of activeChildren.values()) {
      try {
        await handle.signal(emergencyPauseSignal, signal);
      } catch {
        // Child may have already completed.
      }
    }
    if (activeChildren.size > 0 && !paused) {
      paused = true;
      checkpointStep = 'implement';
      checkpointStepNumber = steps.indexOf('implement') + 1;
      await recordRunSafeCheckpointPaused({
        run: identity,
        checkpointStep,
        checkpointStepNumber,
        checkpointDetail: 'Parent Run paused while awaiting subagent children at safe checkpoints',
        holdScope: signal.scope,
        holdScopeKey: signal.scopeKey,
        actor: signal.actor,
        reason: signal.reason ?? null,
      });
    }
  });

  setHandler(emergencyResumeSignal, async (signal) => {
    resumeDirective = signal;
    pauseRequested = null;
    paused = false;
    for (const handle of activeChildren.values()) {
      try {
        await handle.signal(emergencyResumeSignal, signal);
      } catch {
        // Child may have already completed.
      }
    }
  });

  return {
    isPauseRequested: () => Boolean(pauseRequested),
    isRestartRequested: () => resumeDirective?.choice === 'restart-from-plan' || resumeDirective?.choice === 'restart-from-beginning',
    registerChild(childId, handle) {
      activeChildren.set(childId, handle);
      if (pauseRequested) {
        void handle.signal(emergencyPauseSignal, pauseRequested).catch(() => undefined);
      }
    },
    unregisterChild(childId) {
      activeChildren.delete(childId);
    },
    async waitWithinStep(): Promise<void> {
      if (!pauseRequested) return;
      const activeSignal = pauseRequested;
      paused = true;
      checkpointStep = currentStep;
      checkpointStepNumber = currentStepNumber;
      await recordRunSafeCheckpointPaused({
        run: identity,
        checkpointStep: currentStep,
        checkpointStepNumber: currentStepNumber,
        checkpointDetail: `Paused safely while step ${currentStepNumber} (${currentStep}) waits for a permitted review; no review will start while paused`,
        holdScope: activeSignal.scope,
        holdScopeKey: activeSignal.scopeKey,
        actor: activeSignal.actor,
        reason: activeSignal.reason ?? null,
      });
      await condition(() => pauseRequested === null);
    },
    async waitIfPaused(stepNumber: number, step: Step): Promise<EmergencyResumeSignal | null> {
      currentStepNumber = stepNumber;
      currentStep = step;
      if (resumeDirective !== null) {
        const directive = resumeDirective;
        resumeDirective = null;
        pauseRequested = null;
        paused = false;
        return directive;
      }
      if (!pauseRequested) return null;
      const activeSignal = pauseRequested;
      paused = true;
      checkpointStep = step;
      checkpointStepNumber = stepNumber;
      resumeDirective = null;
      await recordRunSafeCheckpointPaused({
        run: identity,
        checkpointStep: step,
        checkpointStepNumber: stepNumber,
        checkpointDetail: `Paused safely before step ${stepNumber} (${step}); no further model calls, merges, or deployments will start while paused`,
        holdScope: activeSignal.scope,
        holdScopeKey: activeSignal.scopeKey,
        actor: activeSignal.actor,
        reason: activeSignal.reason ?? null,
      });
      await condition(() => resumeDirective !== null);
      const directive = resumeDirective!;
      resumeDirective = null;
      pauseRequested = null;
      paused = false;
      return directive;
    },
  };
}

type StepGate = (step: Step) => Promise<void>;

/** A step admission point is durable in Temporal history. Polling only while
 * held makes enabling independent of worker uptime and signal delivery. */
function createStepGate(identity: RunIdentity, emergencyPause: EmergencyPauseController): StepGate {
  let sequence = 0;
  return async step => {
    if (!patched('durable-workflow-step-controls-v1')) return;
    const checkpoint = ++sequence;
    const stepNumber = steps.indexOf(step) + 1;
    const assertNotRestarting = async () => {
      if (!emergencyPause.isRestartRequested()) return;
      await abandonWorkflowStep(identity, stepNumber, step, checkpoint);
      throw new ReviewHoldRestart();
    };
    for (;;) {
      const reasons = await checkWorkflowStep(identity, stepNumber, step, checkpoint);
      if (emergencyPause.isPauseRequested()) {
        await emergencyPause.waitWithinStep();
        await assertNotRestarting();
        continue; // Recheck every applicable restriction after broader resume.
      }
      await assertNotRestarting();
      if (reasons.length === 0) return;
      await sleep('15 seconds');
    }
  };
}

async function runOneSubagentChild(
  input: Simulation,
  identity: RunIdentity,
  item: SubagentScheduleItem,
  replanGeneration?: number,
  emergencyPause?: EmergencyPauseController,
  emergencyControlsEnabled = false,
): Promise<{ status: 'succeeded' | 'failed'; detail: string }> {
  const childWorkflowId = replanGeneration && replanGeneration > 0
    ? subagentWorkflowId(identity.workflowId, item, replanGeneration)
    : subagentWorkflowId(identity.workflowId, item);
  try {
    let result: { subtaskId: string; implementationStatus: 'implemented'; reviewStatus: 'not-required' | 'approved' | 'rejected' };
    if (emergencyControlsEnabled && emergencyPause) {
      const handle = await startChild(subagentImplementation, {
        workflowId: childWorkflowId,
        args: [{
          parent: identity,
          item,
          transientFailureOnce: input.subagent?.transientFailureSubtaskId === item.id,
        }],
      });
      emergencyPause.registerChild(childWorkflowId, handle);
      try {
        result = await handle.result();
      } finally {
        emergencyPause.unregisterChild(childWorkflowId);
      }
    } else {
      result = await executeChild(subagentImplementation, {
        workflowId: childWorkflowId,
        args: [{
          parent: identity,
          item,
          transientFailureOnce: input.subagent?.transientFailureSubtaskId === item.id,
        }],
      });
    }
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
  overwrite = false,
  replanGeneration?: number,
  emergencyPause?: EmergencyPauseController,
  emergencyControlsEnabled = false,
) {
  const prepared = overwrite || (replanGeneration !== undefined && replanGeneration > 0)
    ? await prepareSubagentExecution(identity, index, produced, parentBudgetMicros, requiresReview, overwrite, replanGeneration)
    : await prepareSubagentExecution(identity, index, produced, parentBudgetMicros, requiresReview);
  for (const group of groupSubtasks(prepared.schedule)) {
    if (emergencyPause?.isRestartRequested()) break;
    const outcomes = await Promise.all(
      group.map((item) => runOneSubagentChild(input, identity, item, replanGeneration, emergencyPause, emergencyControlsEnabled)),
    );
    const failure = outcomes.find((outcome) => outcome.status === 'failed');
    if (failure) return finishSubagentExecution(identity, index, failure.detail);
  }
  return finishSubagentExecution(identity, index);
}

interface PlanningState {
  reviewHolds: ReviewHoldController;
  clarity?: { assessment: ReadinessAssessment; decision?: DecisionOutcome };
  triageOutcome?: TriageOutcome;
  plan?: ProducedTaskPlan;
  planApproval?: DecisionOutcome;
  approvedPlanSha256?: string;
  lastPlanApproval?: DecisionOutcome;
  planApprovalRound?: number;
  planRejectionReasons?: string[];
  descriptionRecheck?: boolean;
  /** Labels last read from Jira around the merge; a `deploy` label added after intake still applies. */
  liveLabels?: string[];
  previousPlanSha256?: string;
  forceReplan?: boolean;
  forceReimplement?: boolean;
  forceVerify?: boolean;
  forceReview?: boolean;
  replanGeneration?: number;
  implementation?: {
    pullRequest: NativeImplementationResult['pullRequest'];
    branch?: string;
    agentTaskProposals?: NativeImplementationResult['agentTaskProposals'];
  };
  independentReview?: Parameters<typeof reviewFollowUpProposals>[0];
}

type StepExecution = {
  status: 'continue' | 'rejected' | 'restart-from-plan' | 'cancelled' | 'emergency-review-restart';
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
  descriptionEdit?: JiraEditSignal;
};

class DescriptionChangedBeforeMerge extends Error {
  constructor(readonly edit: JiraEditSignal) {
    super('The Task description changed before merge');
  }
}

/** Throws when the live Task description no longer matches the one the approved PR was planned from. */
async function assertDescriptionCurrent(
  identity: RunIdentity,
  description: string | undefined,
  recoveryController: RecoveryController | undefined,
): Promise<string[] | undefined> {
  const live = await recheckTaskDescription(identity, description);
  const pending = recoveryController?.consumePendingReplan() ?? null;
  if (live.status === 'changed') {
    throw new DescriptionChangedBeforeMerge({
      kind: 'description-changed',
      eventId: `pre-merge:${identity.jiraKey}:${identity.run}:${live.descriptionSha256.slice(0, 16)}`,
      description: live.description,
      descriptionSha256: live.descriptionSha256,
      actor: 'pre-merge-recheck',
      occurredAt: new Date().toISOString(),
    });
  }
  if (live.status === 'unavailable') {
    if (pending) throw new DescriptionChangedBeforeMerge(pending);
    if (identity.workflowId.startsWith('jira-lead/')) {
      throw ApplicationFailure.nonRetryable(
        'The Task description could not be confirmed in Jira before merge', 'TaskDescriptionRecheckUnavailable',
      );
    }
    return undefined;
  }
  return live.labels;
}

/** Merge checks can take a while; the labels known before them stay in use when Jira cannot be read. */
async function refreshLiveLabels(identity: RunIdentity, description: string | undefined, planning: PlanningState): Promise<void> {
  try {
    const live = await recheckTaskDescription(identity, description);
    if (live.status !== 'unavailable') planning.liveLabels = live.labels;
  } catch (error) {
    if (isCancellation(error)) throw error;
    log.warn('Could not refresh the Task labels after merge; using the labels read before merge');
  }
}

function withLiveLabels(task: SimulatedTaskInput | undefined, planning: PlanningState): SimulatedTaskInput | undefined {
  return task && planning.liveLabels ? { ...task, labels: planning.liveLabels } : task;
}

function requireReplan(planning: PlanningState): void {
  planning.previousPlanSha256 = planning.plan?.record.planSha256;
  planning.plan = undefined;
  planning.planApproval = undefined;
  planning.implementation = undefined;
  planning.independentReview = undefined;
  planning.forceReplan = true;
  planning.forceReimplement = true;
  planning.replanGeneration = (planning.replanGeneration ?? 0) + 1;
}

async function invalidatePrApprovalForEdit(identity: RunIdentity, edit: JiraEditSignal): Promise<void> {
  if (!patched('invalidate-pr-approval-on-description-edit')) return;
  await invalidateNativePrApproval(identity, `The Task description changed (${edit.descriptionSha256.slice(0, 12)})`);
}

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
  decisionRound?: number,
): DecisionRequest {
  return {
    gate: 'plan-approval',
    revision: produced.record.planSha256,
    reason: `Risk-labelled Task plan ${produced.record.planSha256.slice(0, 12)} is ready. Approval is required before implementation.`,
    evidenceUrl: `${decisionEvidenceBase(evidenceBaseUrl)}/runs/${encodeURIComponent(identity.jiraKey)}/${identity.run}/plan`,
    actions: ['approve', 'reject'],
    ...(decisionRound !== undefined && decisionRound > 1 ? { decisionRound } : {}),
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

function verifyWithPrerequisite(
  supervisor: string | undefined, ...args: Parameters<typeof verifyNativeChange>
) {
  if (patched('confirmed-build-prerequisite-proposals-v1')) {
    const [run, index, task, produced, effort, force] = args;
    return verifyNativeChange(run, index, task, produced, effort, force ?? false, { supervisor });
  }
  return verifyNativeChange(...args);
}

function reviewWithPrerequisite(
  supervisor: string | undefined, ...args: Parameters<typeof reviewNativeChange>
) {
  if (patched('confirmed-build-prerequisite-proposals-v1')) {
    const [run, index, task, produced, tier, security, force, decision] = args;
    return reviewNativeChange(run, index, task, produced, tier, security, force ?? false, decision, { supervisor });
  }
  return reviewNativeChange(...args);
}

async function refreshReviewedNativePr(
  input: Simulation,
  identity: RunIdentity,
  supervisor: string | undefined,
  registry: ReturnType<typeof installDecisionHandler>,
  planning: PlanningState,
  evidenceBaseUrl: string | undefined,
): Promise<{ status: 'approved' | 'rejected'; detail: string }> {
  if (!planning.plan) {
    throw ApplicationFailure.nonRetryable('The Task plan is required to refresh PR approval evidence', 'PrApprovalPlanMissing');
  }
  const verifyIndex = steps.indexOf('verify') + 1;
  await planning.reviewHolds.stepGate?.('verify');
  const verification = await verifyWithPrerequisite(supervisor,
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
  const review = await reviewWithDiscussion(planning.reviewHolds, supervisor, evidenceBaseUrl, (decision) => decision ? reviewWithPrerequisite(supervisor,
    identity, reviewIndex, input.task, planning.plan!, planning.triageOutcome?.routing.tier ?? 'mid',
    planning.triageOutcome?.risk.isRisky === true, false, decision,
  ) : reviewWithPrerequisite(supervisor,
    identity,
    reviewIndex,
    input.task,
    planning.plan!,
    planning.triageOutcome?.routing.tier ?? 'mid',
    planning.triageOutcome?.risk.isRisky === true,
  ), identity, registry);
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
  initialAlreadyAdmitted = false,
): Promise<{ status: 'approved' | 'rejected'; detail: string; approvedRevision?: string | null; approvedBy?: string | null }> {
  if (!supervisor) {
    throw ApplicationFailure.nonRetryable('A supervisor is required for native PR approval', 'PrApprovalSupervisorUnavailable');
  }
  if (!planning.plan) {
    throw ApplicationFailure.nonRetryable('The Task plan is required for native PR approval', 'PrApprovalPlanMissing');
  }
  const evidenceBase = decisionEvidenceBase(evidenceBaseUrl);
  let first = true;
  for (;;) {
    if (!first || !initialAlreadyAdmitted) await planning.reviewHolds.stepGate?.('human-approval');
    first = false;
    const prepared = await prepareNativePrApproval(identity, index, evidenceBase);
    if (prepared.status === 'unavailable') {
      throw ApplicationFailure.nonRetryable(prepared.detail, 'PrApprovalEvidenceUnavailable');
    }
    if (prepared.status === 'stale') {
      const refreshed = await refreshReviewedNativePr(input, identity, supervisor, registry, planning, evidenceBaseUrl);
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

    await planning.reviewHolds.stepGate?.('implement');
    const correction = await correctHumanRejectedNativeChange(
      identity,
      index,
      input.task,
      planning.plan,
      decision,
      planning.triageOutcome?.routing.effort ?? 'medium',
      ...(patched('confirmed-build-prerequisite-proposals-v1') ? [{ supervisor }] : []),
    );
    if (correction.status === 'stale') {
      const staleRefresh = await refreshReviewedNativePr(input, identity, supervisor, registry, planning, evidenceBaseUrl);
      if (staleRefresh.status === 'rejected') return staleRefresh;
      continue;
    }
    if (correction.status !== 'corrected') {
      return { status: 'rejected', detail: correction.detail };
    }
    const refreshed = await refreshReviewedNativePr(input, identity, supervisor, registry, planning, evidenceBaseUrl);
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
  recoveryController?: RecoveryController,
  runRecoveryEnabled = false,
  stepAttempt = 1,
  enableRecoveryReminders = false,
  emergencyPause?: EmergencyPauseController,
  emergencyControlsEnabled = false,
): Promise<StepExecution> {
  const scenario = input.scenario ?? 'success';
  const budgetAttempt = runRecoveryEnabled && stepAttempt > 1 ? stepAttempt : undefined;
  const settleCurrentStep = (
    terminalOutcome: 'succeeded' | 'failed',
    minimumActualCostMicros?: number,
  ) => (budgetAttempt !== undefined
    ? settleStepBudget(identity, index, step, input.budget, scenario, terminalOutcome, minimumActualCostMicros, budgetAttempt)
    : minimumActualCostMicros !== undefined
      ? settleStepBudget(identity, index, step, input.budget, scenario, terminalOutcome, minimumActualCostMicros)
      : settleStepBudget(identity, index, step, input.budget, scenario, terminalOutcome));
  let budgetReservation: Awaited<ReturnType<typeof reserveWithBudgetApproval>>;
  try {
    budgetReservation = await reserveWithBudgetApproval(
      input,
      identity,
      index,
      step,
      supervisor,
      registry,
      postMergeCloseEnabled,
      recoveryController,
      runRecoveryEnabled,
      budgetAttempt,
      enableRecoveryReminders,
      planning.reviewHolds.stepGate,
    );
  } catch (error) {
    // The admission gate has not reserved anything. Restart at the outer
    // workflow boundary without attempting to settle a nonexistent reservation.
    if (error instanceof ReviewHoldRestart) return { status: 'emergency-review-restart' };
    throw error;
  }
  if (budgetReservation.action === 'restart-from-plan') {
    if (budgetReservation.replanBudgetMicros !== undefined) {
      planning.planRejectionReasons = [...(planning.planRejectionReasons ?? []),
        `Replan within the existing remaining approved budget of ${budgetReservation.replanBudgetMicros} micro-USD. Do not increase Task or parent limits; reduce/split scope or defer work that cannot fit.`];
    }
    return { status: 'restart-from-plan' };
  }
  if (budgetReservation.action === 'cancel') {
    return { status: 'cancelled' };
  }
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
        true,
      );
      await finishNativePrApproval(identity, index, approval.status, approval.detail);
      await settleCurrentStep('succeeded');
      return { status: approval.status === 'rejected' ? 'rejected' : 'continue' };
    }

    if (step === 'human-approval' && input.decision && supervisor) {
      await startSimulatedDecision(identity, index);
      const decision = await resolveHumanDecision(identity, input.decision, supervisor, registry, postMergeCloseEnabled);
      await finishSimulatedDecision(identity, index, decision);
      await settleCurrentStep('succeeded');
      return { status: decision.action === 'reject' ? 'rejected' : 'continue' };
    }

    if (planningEnabled && step === 'clarity-gate') {
      const evaluated = await evaluateClarity(identity, index, input.task);
      if (!evaluated.waiting) {
        await settleCurrentStep('succeeded');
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
      await settleCurrentStep('succeeded');
      return { status: 'continue', clarity };
    }

    if (planningEnabled && step === 'plan') {
      if (!planning.clarity) {
        throw ApplicationFailure.nonRetryable('The clarity gate did not produce a planning context', 'PlanningContextMissing');
      }
      const forceReplan = planning.forceReplan === true;
      const produced = forceReplan
        ? planning.planRejectionReasons?.length
          ? await produceTaskPlan(
              identity, index, input.task, input.plan, planning.clarity, input.schedulerCapacity?.plannedFiles, true, planning.planRejectionReasons,
            )
          : await produceTaskPlan(
              identity, index, input.task, input.plan, planning.clarity, input.schedulerCapacity?.plannedFiles, true,
            )
        : input.schedulerCapacity?.plannedFiles
          ? await produceTaskPlan(identity, index, input.task, input.plan, planning.clarity, input.schedulerCapacity.plannedFiles)
          : await produceTaskPlan(identity, index, input.task, input.plan, planning.clarity);
      planning.forceReplan = false;
      if (planning.descriptionRecheck && planning.previousPlanSha256 === produced.record.planSha256) {
        // The edit left the plan unchanged, so its implementation still applies.
        planning.forceReimplement = false;
      }
      planning.previousPlanSha256 = undefined;
      let approval: DecisionOutcome | undefined;
      if (planning.triageOutcome?.risk.requiresPlanApproval === true) {
        if (planning.approvedPlanSha256 === produced.record.planSha256 && planning.lastPlanApproval) {
          approval = planning.lastPlanApproval;
        } else {
          if (!supervisor) {
            const detail = 'Risk-labelled Task plan requires human approval, but no supervisor is configured';
            await failTaskPlan(identity, index, detail);
            throw ApplicationFailure.nonRetryable(detail, 'PlanApprovalSupervisorUnavailable');
          }
          approval = await resolveHumanDecision(
            identity,
            planApprovalRequest(identity, produced, evidenceBaseUrl, planning.planApprovalRound),
            supervisor,
            registry,
            postMergeCloseEnabled,
          );
          if (approval.action === 'approve') {
            planning.approvedPlanSha256 = produced.record.planSha256;
            planning.lastPlanApproval = approval;
          }
        }
      }
      await finishTaskPlan(identity, index, produced, approval);
      await settleCurrentStep('succeeded');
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
        if (patched('confirmed-build-prerequisite-proposals-v1')) {
          await writeAcceptanceTests(identity, index, producedPlan, input.task, { supervisor });
        } else await writeAcceptanceTests(identity, index, producedPlan, input.task);
      }
    }

    if (scenario === 'success' && planningEnabled && subagentChildWorkflowsEnabled && step === 'implement'
      && planning.plan?.reassessment.mode === 'subagent-driven') {
      const forceReimplement = planning.forceReimplement === true;
      planning.forceReimplement = false;
      const execution = await runSubagentExecution(
        input,
        identity,
        index,
        planning.plan,
        planning.triageOutcome?.risk.isRisky === true,
        budgetReservation.reservedCostMicros,
        forceReimplement,
        planning.replanGeneration,
        emergencyPause,
        emergencyControlsEnabled,
      );
      const childActualCostMicros = execution.children.reduce((sum, child) => sum + (child.actualCostMicros ?? 0), 0);
      await settleCurrentStep(execution.status === 'succeeded' ? 'succeeded' : 'failed', childActualCostMicros);
      return { status: execution.status === 'succeeded' ? 'continue' : 'rejected' };
    }

    if (scenario === 'success' && planningEnabled && nativeImplementationEnabled && step === 'implement' && planning.plan
      && (riskTestWriterEnabled
        ? nativeImplementationPermitted(planning.plan.reassessment.mode, planning.triageOutcome)
        : planning.plan.reassessment.mode === 'native')) {
      const forceReimplement = planning.forceReimplement === true;
      planning.forceReimplement = false;
      const confirmedPrerequisiteProposals = patched('confirmed-build-prerequisite-proposals-v1');
      let implementation = confirmedPrerequisiteProposals
        ? await implementNativeChange(identity, index, input.task, planning.plan, undefined, forceReimplement, { supervisor })
        : forceReimplement
          ? await implementNativeChange(identity, index, input.task, planning.plan, undefined, true)
          : await implementNativeChange(identity, index, input.task, planning.plan);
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
          const resumedImplementation = confirmedPrerequisiteProposals
            ? await implementNativeChange(identity, index, input.task, planning.plan, approval, false, { supervisor })
            : await implementNativeChange(identity, index, input.task, planning.plan, approval);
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
        await settleCurrentStep('succeeded');
        return { status: implementation.status === 'rejected' ? 'rejected' : 'continue', implementation: implementation.status === 'succeeded'
          ? { pullRequest: implementation.pullRequest, branch: implementation.branch, agentTaskProposals: implementation.agentTaskProposals }
          : undefined };
      }
    }

    if (verificationLoopEnabled && step === 'verify' && planning.implementation?.pullRequest) {
      const forceVerify = planning.forceVerify === true;
      planning.forceVerify = false;
      const verification = forceVerify
        ? await verifyWithPrerequisite(supervisor,
          identity,
          index,
          input.task,
          planning.plan!,
          planning.triageOutcome?.routing.effort ?? 'medium',
          true,
        )
        : await verifyWithPrerequisite(supervisor,
          identity,
          index,
          input.task,
          planning.plan!,
          planning.triageOutcome?.routing.effort ?? 'medium',
        );
      if (verification.status === 'unavailable') {
        const detail = 'Native CI verification became unavailable after implementation produced a PR';
        await settleCurrentStep('failed');
        throw ApplicationFailure.nonRetryable(detail, 'CiVerificationUnavailable');
      }
      const verified = verification.status === 'verified';
      if (!verified && supervisor && verification.supervisorEscalation) {
        await notifyVerificationEscalation({ run: identity, escalation: verification.supervisorEscalation, supervisor });
      }
      await settleCurrentStep(verified ? 'succeeded' : 'failed');
      return { status: verified ? 'continue' : 'rejected' };
    }

    if (step === 'verify' && input.verification) {
      const verification = await runSimulatedVerification(identity, index, input.verification);
      const verified = verification.status === 'verified';
      if (!verified && supervisor && verification.supervisorEscalation) {
        await notifyVerificationEscalation({ run: identity, escalation: verification.supervisorEscalation, supervisor });
      }
      await settleCurrentStep(verified ? 'succeeded' : 'failed');
      return { status: verified ? 'continue' : 'rejected' };
    }

    if (patched('independent-review-loop') && step === 'independent-review' && planning.implementation?.pullRequest) {
      const forceReview = planning.forceReview === true;
      planning.forceReview = false;
      const review = await reviewWithDiscussion(planning.reviewHolds, supervisor, evidenceBaseUrl, (decision) => decision ? reviewWithPrerequisite(supervisor,
        identity, index, input.task, planning.plan!, planning.triageOutcome?.routing.tier ?? 'mid',
        planning.triageOutcome?.risk.isRisky === true, false, decision,
      ) : (forceReview
        ? reviewWithPrerequisite(supervisor,
          identity,
          index,
          input.task,
          planning.plan!,
          planning.triageOutcome?.routing.tier ?? 'mid',
          planning.triageOutcome?.risk.isRisky === true,
          true,
        )
        : reviewWithPrerequisite(supervisor,
          identity,
          index,
          input.task,
          planning.plan!,
          planning.triageOutcome?.routing.tier ?? 'mid',
          planning.triageOutcome?.risk.isRisky === true,
        )), identity, registry, true);
      if (review.status === 'unavailable') {
        const detail = review.detail ?? 'Independent review became unavailable after implementation produced a verified PR';
        await settleCurrentStep('failed');
        throw ApplicationFailure.nonRetryable(detail, 'IndependentReviewUnavailable');
      }
      const approved = review.status === 'approved';
      if (!approved && supervisor && review.supervisorEscalation) {
        await notifyIndependentReviewEscalation({ run: identity, escalation: review.supervisorEscalation, supervisor });
      }
      await settleCurrentStep(approved ? 'succeeded' : 'failed');
      return { status: approved ? 'continue' : 'rejected', independentReview: review.status === 'approved' ? review : undefined };
    }

    if (prApprovalEnabled && step === 'merge-and-deploy' && planning.implementation?.pullRequest) {
      const assertCurrent = async () => {
        if (planning.descriptionRecheck) {
          planning.liveLabels = await assertDescriptionCurrent(identity, input.task?.description, recoveryController);
        }
      };
      await assertCurrent();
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
        await settleCurrentStep('failed');
        return { status: 'rejected' };
      }
      if (readiness.status !== 'merge-ready') {
        const detail = readiness.detail || 'The approved PR revision is not merge-ready';
        await settleCurrentStep('failed');
        throw ApplicationFailure.nonRetryable(detail, 'PrApprovalNotMergeReady');
      }
      if (!planning.plan) {
        const detail = 'The Task plan is required before entering the native merge queue';
        await settleCurrentStep('failed');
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
            await assertCurrent();
            await planning.reviewHolds.stepGate?.('merge-and-deploy');
            const result = planning.descriptionRecheck
              ? await mergeNativeApprovedPr(identity, index, revision, conflictRound, input.task?.description)
              : await mergeNativeApprovedPr(identity, index, revision, conflictRound);
            if (result.status === 'stale') await assertCurrent();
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
          correctConflict: async (request) => {
            await planning.reviewHolds.stepGate?.('implement');
            return correctMergeQueueConflict(
              identity,
              input.task,
              planning.plan!,
              request,
              planning.triageOutcome?.routing.effort ?? 'medium',
              ...(patched('confirmed-build-prerequisite-proposals-v1') ? [{ supervisor }] : []),
            );
          },
          verifyAndReview: async () => refreshReviewedNativePr(input, identity, supervisor, registry, planning, evidenceBaseUrl),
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
          if (planning.descriptionRecheck) await refreshLiveLabels(identity, input.task?.description, planning);
          if (deployEnabled) {
            let activeTarget = 'configured deployment target';
            let activeEvidenceUrl = `${decisionEvidenceBase(evidenceBaseUrl)}/runs/${encodeURIComponent(identity.jiraKey)}/${identity.run}/deployment`;
            try {
              const deployed = await deployConfirmedMerge(identity, index, withLiveLabels(input.task, planning), mergeResult.mergeCommitSha ?? null);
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
          await settleCurrentStep('succeeded');
          return { status: 'continue' };
        }
        const detail = mergeResult.detail || mergeConflictHandoff({ target, revision: readiness.approvedRevision, detail: 'The native merge queue did not merge the approved revision', round: 1 });
        if (mergeResult.status === 'rejected') {
          await finishNativeMergeQueue(identity, index, 'rejected', detail);
          await settleCurrentStep('failed');
          return { status: 'rejected' };
        }
        await finishNativeMergeQueue(identity, index, 'failed', detail);
        await settleCurrentStep('failed');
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
      const postMerge = await completePostMerge(identity, index, withLiveLabels(input.task, planning), { projectedPostCloseSpendMicros });
      if (postMerge.status === 'summarized') {
        if (retroMemoryProposalsEnabled) {
          try {
            await captureRetroLessons(identity, { projectKey: input.jiraKey.split('-')[0] });
          } catch {
            // Retro failure is recorded in retro_runs and can be retried via POST /runs/:jiraKey/:run/retro
            // without blocking Jira close or delaying unrelated Tasks.
          }
        }
        await settleCurrentStep('succeeded');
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
        await settleCurrentStep('succeeded');
        return { status: 'continue' };
      }
    }
    const output = subagentChildWorkflowsEnabled
      ? await simulateStep(identity, index, step, scenario, simulatedTask, input.plan, planning.plan?.reassessment.mode)
      : await simulateStep(identity, index, step, scenario, simulatedTask, input.plan);
    await settleCurrentStep('succeeded');
    return { status: 'continue', triageOutcome: output?.triageOutcome };
  } catch (error) {
    await settleCurrentStep('failed');
    if (error instanceof ReviewHoldRestart) return { status: 'emergency-review-restart' };
    if (error instanceof DescriptionChangedBeforeMerge) return { status: 'restart-from-plan', descriptionEdit: error.edit };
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
  const recoveryController = installRecoveryAndEditHandlers(identity);
  const budgeted = patched('task-step-budget-reservations');
  const planningEnabled = patched('clarity-gate-and-task-planning');
  const nativeImplementationEnabled = patched('native-implementation-pilot');
  const verificationLoopEnabled = patched('ci-verification-loop');
  const assignmentPinsEnabled = patched('agent-assignment-run-pins');
  const planning: PlanningState = {
    descriptionRecheck: patched('description-recheck-before-merge'),
    reviewHolds: installReviewHoldHandler(),
  };
  const prApprovalEnabled = patched('pr-approval-loop');
  const subagentChildWorkflowsEnabled = patched('subagent-child-workflows');
  const postMergeCloseEnabled = patched('post-merge-close');
  const retroMemoryProposalsEnabled = patched('retro-memory-proposals');
  const memoryConsolidationEnabled = patched('memory-consolidation');
  const deployEnabled = patched('labelled-deploy-and-rollback');
  const runRecoveryEnabled = patched('run-recovery-and-jira-edits');
  const workflowUpgradeV2 = patched(WORKFLOW_UPGRADE_PATCH_ID);
  const jiraRecoveryAndScopeV1 = patched('jira-run-recovery-and-scope-recheck');
  const emergencyControlsEnabled = patched(EMERGENCY_PAUSE_PATCH_ID);
  const emergencyPause = installEmergencyPauseController(identity);
  if (emergencyControlsEnabled) planning.reviewHolds.emergencyPause = emergencyPause;
  planning.reviewHolds.stepGate = createStepGate(identity, emergencyPause);
  setHandler(workflowVersionQuery, () => resolveWorkflowVersionInfo(workflowUpgradeV2));
  let currentStepNumber = 1;
  let currentStep: Step = 'intake';
  let schedulerOutcome: SchedulerTerminalOutcome = 'completed';
  let effectiveInput = input;
  let pauseAtStepConsumed = false;
  const stepAttempts = new Map<number, number>();
  const markReplanRequired = () => requireReplan(planning);
  try {
    if (workflowUpgradeV2) {
      await recordRunWorkflowVersion(identity, WORKFLOW_VERSION_V2, WORKFLOW_UPGRADE_PATCH_ID, effectiveInput.task?.description);
    }
    if (effectiveInput.schedulerCapacity) {
      await startScheduledRun(identity, effectiveInput.schedulerCapacity.leaseToken);
    }
    if (assignmentPinsEnabled) await pinUnderPolicy(planning.reviewHolds, identity, effectiveInput.task, supervisor, evidenceBaseUrl);
    let stepIdx = 0;
    while (stepIdx < steps.length) {
      const step = steps[stepIdx];
      const stepNumber = stepIdx + 1;
      currentStepNumber = stepNumber;
      currentStep = step;

      if (emergencyControlsEnabled) {
        const resumeDirective = await emergencyPause.waitIfPaused(stepNumber, step);
        if (resumeDirective?.choice === 'restart-from-plan') {
          markReplanRequired();
          stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
          continue;
        }
        if (resumeDirective?.choice === 'restart-from-beginning') {
          return;
        }
      }

      if (jiraRecoveryAndScopeV1 && step === 'merge-and-deploy' && recoveryController.hasPendingReplan()) {
        const edit = recoveryController.consumePendingReplan();
        if (edit) {
          if (isMeaningfulDescriptionChange(effectiveInput.task?.description, edit.description)) {
            effectiveInput = {
              ...effectiveInput,
              task: { ...effectiveInput.task, description: edit.description },
            };
            markReplanRequired();
            await recordRecoveryEvent({
              run: identity,
              eventType: 'scope-recheck-replan',
              stepNumber,
              step,
              actor: edit.actor,
              channel: 'jira',
              detail: {
                eventId: edit.eventId,
                descriptionSha256: edit.descriptionSha256,
                beforeStep: step,
              },
            });
            stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
            continue;
          }
          await recordRecoveryEvent({
            run: identity,
            eventType: 'replan-ignored-formatting',
            stepNumber,
            step,
            actor: edit.actor,
            channel: 'jira',
            detail: {
              eventId: edit.eventId,
              descriptionSha256: edit.descriptionSha256,
              beforeStep: step,
            },
          });
        }
      }
      if (runRecoveryEnabled && !pauseAtStepConsumed && effectiveInput.recovery?.pauseAtStep === step) {
        pauseAtStepConsumed = true;
        const checkpointId = recoveryController.nextCheckpointId('blocked', stepNumber);
        recoveryController.prepareCheckpoint(checkpointId);
        const checkpoint = await openRecoveryCheckpoint({
          run: identity,
          checkpointId,
          kind: 'blocked-step',
          stepNumber,
          step,
          detail: `Paused at ${step} awaiting supervisor recovery command`,
          supervisor,
        });
        const command = await recoveryController.waitForCheckpoint(checkpoint, {
          supervisor,
          enableReminders: jiraRecoveryAndScopeV1,
        });
        const resolved = await resolveRecoveryCheckpoint({
          run: identity,
          checkpointId,
          command: command.command,
          actor: command.actor,
          channel: command.channel,
          commandId: command.commandId,
          detail: `Supervisor issued ${command.command} at ${step}`,
        });
        recoveryController.markProcessed(command.commandId, {
          status: 'accepted',
          command: command.command,
          checkpoint: resolved.checkpoint ?? checkpoint,
          budgetDecisionId: null,
          detail: `Executed ${command.command} at ${step}`,
        });
        if (command.command === 'restart-from-plan') {
          markReplanRequired();
          await recordRecoveryEvent({
            run: identity,
            eventType: 'replan-executed',
            stepNumber,
            step,
            actor: command.actor,
            channel: command.channel,
            detail: { reason: 'restart-from-plan', fromStep: step },
          });
          stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
          continue;
        }
        if (command.command === 'cancel') {
          schedulerOutcome = 'cancelled';
          await CancellationScope.nonCancellable(async () => {
            await cleanupCancelledRun(identity, currentStepNumber, currentStep, effectiveInput.budget, effectiveInput.scenario ?? 'success');
          });
          throw ApplicationFailure.nonRetryable('Run cancelled by supervisor recovery command', 'RunCancelledByRecovery');
        }
      }

      if (!budgeted) {
        try { await planning.reviewHolds.stepGate?.(step); } catch (error) {
          if (error instanceof ReviewHoldRestart) continue;
          throw error;
        }
      }
      let execution: StepExecution;
      const stepAttempt = (stepAttempts.get(stepNumber) ?? 0) + 1;
      stepAttempts.set(stepNumber, stepAttempt);
      try {
        execution = budgeted
          ? await runBudgetedStep(
              effectiveInput,
              identity,
              stepNumber,
              step,
              supervisor,
              registry,
              planningEnabled,
              nativeImplementationEnabled,
              verificationLoopEnabled,
              prApprovalEnabled,
              subagentChildWorkflowsEnabled,
              planning,
              evidenceBaseUrl,
              postMergeCloseEnabled,
              retroMemoryProposalsEnabled,
              memoryConsolidationEnabled,
              deployEnabled,
              recoveryController,
              runRecoveryEnabled,
              stepAttempt,
              jiraRecoveryAndScopeV1,
              emergencyPause,
              emergencyControlsEnabled,
            )
          : { status: await runUnbudgetedStep(effectiveInput, identity, stepNumber, step, supervisor, registry) } as StepExecution;
      } catch (error) {
        const fallback = runRecoveryEnabled ? await resolveCapacityFallback(error,step,identity,supervisor,registry,evidenceBaseUrl) : 'wait-reset';
        if(fallback==='applied')continue;
        const providerDelay = runRecoveryEnabled && fallback==='wait-reset' ? providerCapacityRetryDelay(error,Date.now(),step) : null;
        if (providerDelay !== null && patched('provider-capacity-first-prompt-retry-v1')) {
          await sleep(providerDelay);
          continue; // Re-enter scheduler Run's step admission and fresh monetary reservation.
        }
        if (!isCancellation(error) && runRecoveryEnabled && (effectiveInput.recovery?.pauseOnFailure || effectiveInput.recovery?.enabled)) {
          const checkpointId = recoveryController.nextCheckpointId('failed', stepNumber);
          const message = error instanceof Error ? error.message : String(error);
          recoveryController.prepareCheckpoint(checkpointId);
          const checkpoint = await openRecoveryCheckpoint({
            run: identity,
            checkpointId,
            kind: 'failed-step',
            stepNumber,
            step,
            detail: message,
            supervisor,
          });
          const command = await recoveryController.waitForCheckpoint(checkpoint, {
            supervisor,
            enableReminders: jiraRecoveryAndScopeV1,
          });
          const resolved = await resolveRecoveryCheckpoint({
            run: identity,
            checkpointId,
            command: command.command,
            actor: command.actor,
            channel: command.channel,
            commandId: command.commandId,
            detail: `Supervisor issued ${command.command} after failure at ${step}`,
          });
          recoveryController.markProcessed(command.commandId, {
            status: 'accepted',
            command: command.command,
            checkpoint: resolved.checkpoint ?? checkpoint,
            budgetDecisionId: null,
            detail: `Executed ${command.command} after failure at ${step}`,
          });
          if (command.command === 'continue') {
            if (effectiveInput.scenario === 'fail') {
              effectiveInput = { ...effectiveInput, scenario: 'success' };
            }
            continue;
          }
          if (command.command === 'restart-from-plan') {
            markReplanRequired();
            if (effectiveInput.scenario === 'fail') {
              effectiveInput = { ...effectiveInput, scenario: 'success' };
            }
            await recordRecoveryEvent({
              run: identity,
              eventType: 'replan-executed',
              stepNumber,
              step,
              actor: command.actor,
              channel: command.channel,
              detail: { reason: 'restart-from-plan', fromStep: step },
            });
            stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
            continue;
          }
          schedulerOutcome = 'cancelled';
          await CancellationScope.nonCancellable(async () => {
            await cleanupCancelledRun(identity, currentStepNumber, currentStep, effectiveInput.budget, effectiveInput.scenario ?? 'success');
          });
          throw ApplicationFailure.nonRetryable('Run cancelled by supervisor recovery command', 'RunCancelledByRecovery');
        }
        throw error;
      }

      if (execution.status === 'emergency-review-restart') continue;
      if (execution.status === 'restart-from-plan') {
        markReplanRequired();
        const edit = execution.descriptionEdit;
        if (edit) {
          effectiveInput = { ...effectiveInput, task: { ...effectiveInput.task, description: edit.description } };
          await invalidatePrApprovalForEdit(identity, edit);
        }
        await recordRecoveryEvent({
          run: identity,
          eventType: 'replan-executed',
          stepNumber,
          step,
          actor: edit?.actor ?? supervisor ?? 'supervisor',
          channel: edit ? 'jira' : 'workflow',
          detail: edit
            ? { eventId: edit.eventId, descriptionSha256: edit.descriptionSha256, beforeStep: step }
            : { reason: 'restart-from-plan', fromStep: step },
        });
        stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
        continue;
      }
      if (execution.status === 'cancelled') {
        schedulerOutcome = 'cancelled';
        await CancellationScope.nonCancellable(async () => {
          await cleanupCancelledRun(identity, currentStepNumber, currentStep, effectiveInput.budget, effectiveInput.scenario ?? 'success');
        });
        throw ApplicationFailure.nonRetryable('Run cancelled by supervisor recovery command', 'RunCancelledByRecovery');
      }
      if (execution.clarity) planning.clarity = execution.clarity;
      if (execution.triageOutcome) planning.triageOutcome = execution.triageOutcome;
      if (execution.plan) planning.plan = execution.plan;
      if (execution.planApproval) planning.planApproval = execution.planApproval;
      if (execution.implementation) planning.implementation = execution.implementation;
      if (execution.independentReview) planning.independentReview = execution.independentReview;
      if (execution.runOutcome === 'failed') schedulerOutcome = 'failed';
      if (execution.status === 'rejected') {
        if (
          jiraRecoveryAndScopeV1
          && step === 'plan'
          && effectiveInput.recovery?.enabled
          && execution.planApproval?.action === 'reject'
          && execution.planApproval.reason?.trim()
        ) {
          const rejectionReason = execution.planApproval.reason.trim();
          planning.planRejectionReasons = [...(planning.planRejectionReasons ?? []), rejectionReason];
          planning.planApprovalRound = (planning.planApprovalRound ?? 1) + 1;
          planning.approvedPlanSha256 = undefined;
          planning.lastPlanApproval = undefined;
          markReplanRequired();
          await recordRecoveryEvent({
            run: identity,
            eventType: 'plan-rejection-replan',
            stepNumber,
            step,
            actor: execution.planApproval.actor,
            channel: 'workflow',
            detail: {
              reason: rejectionReason,
              round: planning.planApprovalRound,
              rejectedPlanSha256: execution.plan?.record.planSha256 ?? null,
            },
          });
          continue;
        }
        const isRecoverableBlock = step === 'verify' || step === 'independent-review';
        if (isRecoverableBlock && runRecoveryEnabled && (effectiveInput.recovery?.pauseOnFailure || effectiveInput.recovery?.enabled)) {
          const checkpointId = recoveryController.nextCheckpointId('blocked', stepNumber);
          recoveryController.prepareCheckpoint(checkpointId);
          const checkpoint = await openRecoveryCheckpoint({
            run: identity,
            checkpointId,
            kind: 'blocked-step',
            stepNumber,
            step,
            detail: `Step ${step} is blocked and requires supervisor recovery`,
            supervisor,
          });
          const command = await recoveryController.waitForCheckpoint(checkpoint, {
            supervisor,
            enableReminders: jiraRecoveryAndScopeV1,
          });
          const resolved = await resolveRecoveryCheckpoint({
            run: identity,
            checkpointId,
            command: command.command,
            actor: command.actor,
            channel: command.channel,
            commandId: command.commandId,
            detail: `Supervisor issued ${command.command} after block at ${step}`,
          });
          recoveryController.markProcessed(command.commandId, {
            status: 'accepted',
            command: command.command,
            checkpoint: resolved.checkpoint ?? checkpoint,
            budgetDecisionId: null,
            detail: `Executed ${command.command} after block at ${step}`,
          });
          if (command.command === 'continue') {
            continue;
          }
          if (command.command === 'restart-from-plan') {
            markReplanRequired();
            await recordRecoveryEvent({
              run: identity,
              eventType: 'replan-executed',
              stepNumber,
              step,
              actor: command.actor,
              channel: command.channel,
              detail: { reason: 'restart-from-plan', fromStep: step },
            });
            stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
            continue;
          }
          schedulerOutcome = 'cancelled';
          await CancellationScope.nonCancellable(async () => {
            await cleanupCancelledRun(identity, currentStepNumber, currentStep, effectiveInput.budget, effectiveInput.scenario ?? 'success');
          });
          throw ApplicationFailure.nonRetryable('Run cancelled by supervisor recovery command', 'RunCancelledByRecovery');
        }
        schedulerOutcome = 'failed';
        return;
      }

      if (runRecoveryEnabled && recoveryController.hasPendingReplan() && stepIdx < steps.indexOf('merge-and-deploy')) {
        const edit = recoveryController.consumePendingReplan();
        if (edit) {
          if (jiraRecoveryAndScopeV1 && !isMeaningfulDescriptionChange(effectiveInput.task?.description, edit.description)) {
            await recordRecoveryEvent({
              run: identity,
              eventType: 'replan-ignored-formatting',
              stepNumber,
              step,
              actor: edit.actor,
              channel: 'jira',
              detail: {
                eventId: edit.eventId,
                descriptionSha256: edit.descriptionSha256,
                afterStep: step,
              },
            });
          } else {
            effectiveInput = {
              ...effectiveInput,
              task: { ...effectiveInput.task, description: edit.description },
            };
            markReplanRequired();
            await invalidatePrApprovalForEdit(identity, edit);
            await recordRecoveryEvent({
              run: identity,
              eventType: 'replan-executed',
              stepNumber,
              step,
              actor: edit.actor,
              channel: 'jira',
              detail: {
                eventId: edit.eventId,
                descriptionSha256: edit.descriptionSha256,
                afterStep: step,
              },
            });
            if (stepIdx >= steps.indexOf('plan')) {
              stepIdx = restartTargetIndex(stepIdx, planningEnabled, Boolean(planning.clarity));
              continue;
            }
          }
        }
      }

      stepIdx++;
    }
    await condition(allHandlersFinished);
  } catch (error) {
    schedulerOutcome = isCancellation(error) ? 'cancelled' : 'failed';
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(async () => {
        await cleanupCancelledRun(identity, currentStepNumber, currentStep, effectiveInput.budget, effectiveInput.scenario ?? 'success');
      });
    } else if (!(error instanceof ApplicationFailure && error.type === 'RunCancelledByRecovery')) {
      await CancellationScope.nonCancellable(async () => {
        await cleanupFailedRunArtifacts(identity);
      });
    } else {
      schedulerOutcome = 'cancelled';
    }
    throw error;
  } finally {
    if (effectiveInput.schedulerCapacity) {
      await CancellationScope.nonCancellable(async () => {
        await finishScheduledRun(identity, effectiveInput.schedulerCapacity!.leaseToken, schedulerOutcome, `Lead workflow finished as ${schedulerOutcome}`);
      });
    }
  }
}

const { admitJiraRun, projectJiraIntake, recheckJiraTaskScope, releaseJiraRun } = proxyActivities<ReturnType<typeof createJiraActivities>>({
  startToCloseTimeout: '90 seconds',
  scheduleToCloseTimeout: '1 day',
  retry: { initialInterval: '2 seconds', maximumInterval: '5 minutes' },
});

export interface JiraLeadInput extends RunKey {
  schedulerCapacity?: { leaseToken: string; plannedFiles?: string[] };
}

export async function jiraLead(input: JiraLeadInput, supervisor?: string, evidenceBaseUrl?: string): Promise<void> {
  const { workflowId, runId, namespace } = workflowInfo();
  const identity = { jiraKey: input.jiraKey, run: input.run, workflowId, executionId: runId };
  const registry = installDecisionHandler(identity);
  const recoveryController = installRecoveryAndEditHandlers(identity);
  const reviewHolds = installReviewHoldHandler();
  const assignmentPinsEnabled = patched('agent-assignment-run-pins');
  const fullDeliveryEnabled = patched('jira-lead-full-delivery');
  const retroMemoryProposalsEnabled = patched('retro-memory-proposals');
  const memoryConsolidationEnabled = patched('memory-consolidation');
  const deployEnabled = patched('labelled-deploy-and-rollback');
  const workflowUpgradeV2 = patched(WORKFLOW_UPGRADE_PATCH_ID);
  const jiraRecoveryAndScopeV1 = patched('jira-run-recovery-and-scope-recheck');
  const emergencyControlsEnabled = patched(EMERGENCY_PAUSE_PATCH_ID);
  const emergencyPause = installEmergencyPauseController(identity);
  if (emergencyControlsEnabled) reviewHolds.emergencyPause = emergencyPause;
  reviewHolds.stepGate = createStepGate(identity, emergencyPause);
  setHandler(workflowVersionQuery, () => resolveWorkflowVersionInfo(workflowUpgradeV2));
  let deliveries = 0;
  let currentStepNumber = 1;
  let currentStep: Step = 'intake';
  let schedulerOutcome: SchedulerTerminalOutcome = 'completed';
  let schedulerTerminalReason: string | null = null;
  setHandler(defineSignal(jiraDeliverySignal), () => { deliveries++; });
  try {
    if (input.schedulerCapacity) {
      await startScheduledRun(identity, input.schedulerCapacity.leaseToken);
    }
    for (;;) {
      const checkedThrough = deliveries;
      try { await reviewHolds.stepGate?.('intake'); } catch (error) {
        if (!(error instanceof ReviewHoldRestart)) throw error;
        const directive = await emergencyPause.waitIfPaused(1, 'intake');
        if (directive?.choice === 'restart-from-beginning') return;
        continue;
      }
      const pilot = await admitJiraRun(identity);
      if (pilot) {
        if (workflowUpgradeV2) {
          await recordRunWorkflowVersion(identity, WORKFLOW_VERSION_V2, WORKFLOW_UPGRADE_PATCH_ID, pilot.task?.description);
        }
        if (assignmentPinsEnabled) {
          try {
            await pinUnderPolicy(reviewHolds, identity, pilot.task, supervisor, evidenceBaseUrl, fullDeliveryEnabled && Boolean(pilot.task));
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
        let simulation: Simulation = {
          jiraKey: input.jiraKey,
          run: input.run,
          task: pilot.task,
          budget: { projectAccountId: `project:${pilot.projectKey}` },
          ...(jiraRecoveryAndScopeV1
            ? { recovery: { enabled: true, budgetBlockViaRecovery: true, pauseOnFailure: true } }
            : {}),
        };
        const planning: PlanningState = { descriptionRecheck: patched('description-recheck-before-merge'), reviewHolds };
        const stepAttempts = new Map<number, number>();
        const markJiraReplanRequired = (forceNewImplementation = false) => {
          requireReplan(planning);
          if (jiraRecoveryAndScopeV1) {
            planning.approvedPlanSha256 = undefined;
            planning.lastPlanApproval = undefined;
            if (forceNewImplementation) planning.previousPlanSha256 = undefined;
          }
        };
        const applyPendingJiraEditBeforeRestart = async (stepNumber: number, step: Step) => {
          if (!jiraRecoveryAndScopeV1 || !recoveryController.hasPendingReplan()) return;
          const pendingEdit = recoveryController.consumePendingReplan();
          if (!pendingEdit) return;
          if (!isMeaningfulDescriptionChange(simulation.task?.description, pendingEdit.description)) {
            await recordRecoveryEvent({
              run: identity,
              eventType: 'replan-ignored-formatting',
              stepNumber,
              step,
              actor: pendingEdit.actor,
              channel: 'jira',
              detail: {
                eventId: pendingEdit.eventId,
                descriptionSha256: pendingEdit.descriptionSha256,
                afterStep: step,
              },
            });
            return;
          }
          simulation = {
            ...simulation,
            task: {
              ...simulation.task,
              description: pendingEdit.description,
              acceptanceCriteria: extractAcceptanceCriteria(pendingEdit.description),
            },
          };
          await invalidatePrApprovalForEdit(identity, pendingEdit);
        };
        const cancelJiraRunByRecovery = async () => {
          await CancellationScope.nonCancellable(async () => {
            await cleanupCancelledRun(identity, currentStepNumber, currentStep, simulation.budget, 'success');
          });
          throw ApplicationFailure.nonRetryable('Run cancelled by supervisor recovery command', 'RunCancelledByRecovery');
        };
        let stepIdx = 1;
        while (stepIdx < steps.length) {
          const step = steps[stepIdx];
          const stepNumber = stepIdx + 1;
          currentStepNumber = stepNumber;
          currentStep = step;

          if (emergencyControlsEnabled) {
            const resumeDirective = await emergencyPause.waitIfPaused(stepNumber, step);
            if (resumeDirective?.choice === 'restart-from-plan') {
              markJiraReplanRequired();
              stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
              continue;
            }
            if (resumeDirective?.choice === 'restart-from-beginning') {
              return;
            }
          }

          if (jiraRecoveryAndScopeV1 && step === 'merge-and-deploy') {
            if (recoveryController.hasPendingReplan()) {
              const edit = recoveryController.consumePendingReplan();
              if (edit) {
                if (isMeaningfulDescriptionChange(simulation.task?.description, edit.description)) {
                  simulation = {
                    ...simulation,
                    task: {
                      ...simulation.task,
                      description: edit.description,
                      acceptanceCriteria: extractAcceptanceCriteria(edit.description),
                    },
                  };
                  markJiraReplanRequired();
                  await invalidatePrApprovalForEdit(identity, edit);
                  await recordRecoveryEvent({
                    run: identity,
                    eventType: 'scope-recheck-replan',
                    stepNumber,
                    step,
                    actor: edit.actor,
                    channel: 'jira',
                    detail: {
                      source: 'pending-signal',
                      eventId: edit.eventId,
                      descriptionSha256: edit.descriptionSha256,
                      beforeStep: step,
                    },
                  });
                  await recordRecoveryEvent({
                    run: identity,
                    eventType: 'replan-executed',
                    stepNumber,
                    step,
                    actor: edit.actor,
                    channel: 'jira',
                    detail: {
                      source: 'pending-signal',
                      eventId: edit.eventId,
                      descriptionSha256: edit.descriptionSha256,
                      beforeStep: step,
                    },
                  });
                  stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
                  continue;
                }
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-ignored-formatting',
                  stepNumber,
                  step,
                  actor: edit.actor,
                  channel: 'jira',
                  detail: {
                    source: 'pending-signal',
                    eventId: edit.eventId,
                    descriptionSha256: edit.descriptionSha256,
                    beforeStep: step,
                  },
                });
              }
            }

            const scopeCheck = await recheckJiraTaskScope(identity, pilot);
            if (scopeCheck.available && scopeCheck.cancelled) {
              await recordRecoveryEvent({
                run: identity,
                eventType: 'jira-cancel-received',
                stepNumber,
                step,
                actor: 'jira-scope-recheck',
                channel: 'jira',
                detail: { reason: 'Jira Task status is Cancelled at pre-merge scope recheck' },
              });
              await cancelJiraRunByRecovery();
            }
            if (scopeCheck.available && scopeCheck.description !== null) {
              if (isMeaningfulDescriptionChange(simulation.task?.description, scopeCheck.description)) {
                simulation = {
                  ...simulation,
                  task: {
                    ...simulation.task,
                    description: scopeCheck.description,
                    acceptanceCriteria: extractAcceptanceCriteria(scopeCheck.description),
                  },
                };
                markJiraReplanRequired();
                await invalidatePrApprovalForEdit(identity, {
                  kind: 'description-changed',
                  eventId: `scope-recheck:${identity.jiraKey}:${identity.run}:${scopeCheck.descriptionSha256 ?? ''}`,
                  description: scopeCheck.description,
                  descriptionSha256: scopeCheck.descriptionSha256 ?? '',
                  actor: 'jira-scope-recheck',
                  occurredAt: new Date(Date.now()).toISOString(),
                });
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'scope-recheck-replan',
                  stepNumber,
                  step,
                  actor: 'jira-scope-recheck',
                  channel: 'jira',
                  detail: {
                    source: 'jira-live-recheck',
                    descriptionSha256: scopeCheck.descriptionSha256,
                    beforeStep: step,
                  },
                });
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-executed',
                  stepNumber,
                  step,
                  actor: 'jira-scope-recheck',
                  channel: 'jira',
                  detail: {
                    source: 'jira-live-recheck',
                    descriptionSha256: scopeCheck.descriptionSha256,
                    beforeStep: step,
                  },
                });
                stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
                continue;
              }
              if (scopeCheck.description !== (simulation.task?.description ?? '')) {
                simulation = {
                  ...simulation,
                  task: { ...simulation.task, description: scopeCheck.description },
                };
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-ignored-formatting',
                  stepNumber,
                  step,
                  actor: 'jira-scope-recheck',
                  channel: 'jira',
                  detail: {
                    source: 'jira-live-recheck',
                    descriptionSha256: scopeCheck.descriptionSha256,
                    beforeStep: step,
                  },
                });
              }
            }
          }

          let execution: StepExecution;
          const stepAttempt = (stepAttempts.get(stepNumber) ?? 0) + 1;
          stepAttempts.set(stepNumber, stepAttempt);
          try {
            execution = await runBudgetedStep(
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
              recoveryController,
              workflowUpgradeV2,
              stepAttempt,
              jiraRecoveryAndScopeV1,
              emergencyPause,
              emergencyControlsEnabled,
            );
          } catch (error) {
            const fallback = workflowUpgradeV2 ? await resolveCapacityFallback(error,step,identity,supervisor,registry,evidenceBaseUrl) : 'wait-reset';
            if(fallback==='applied')continue;
            const providerDelay = workflowUpgradeV2 && fallback==='wait-reset' ? providerCapacityRetryDelay(error,Date.now(),step) : null;
            if (providerDelay !== null && patched('provider-capacity-first-prompt-retry-v1')) {
              await sleep(providerDelay);
              continue; // Recheck quota, budget, active Run and step holds after the known reset.
            }
            if (!isCancellation(error) && jiraRecoveryAndScopeV1) {
              const checkpointId = recoveryController.nextCheckpointId('failed', stepNumber);
              const message = error instanceof Error ? error.message : String(error);
              recoveryController.prepareCheckpoint(checkpointId);
              const checkpoint = await openRecoveryCheckpoint({
                run: identity,
                checkpointId,
                kind: 'failed-step',
                stepNumber,
                step,
                detail: message,
                supervisor,
              });
              const command = await recoveryController.waitForCheckpoint(checkpoint, {
                supervisor,
                enableReminders: true,
              });
              const resolved = await resolveRecoveryCheckpoint({
                run: identity,
                checkpointId,
                command: command.command,
                actor: command.actor,
                channel: command.channel,
                commandId: command.commandId,
                detail: `Supervisor issued ${command.command} after failure at ${step}`,
              });
              recoveryController.markProcessed(command.commandId, {
                status: 'accepted',
                command: command.command,
                checkpoint: resolved.checkpoint ?? checkpoint,
                budgetDecisionId: null,
                detail: `Executed ${command.command} after failure at ${step}`,
              });
              if (command.command === 'continue') {
                continue;
              }
              if (command.command === 'restart-from-plan') {
                await applyPendingJiraEditBeforeRestart(stepNumber, step);
                markJiraReplanRequired(true);
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-executed',
                  stepNumber,
                  step,
                  actor: command.actor,
                  channel: command.channel,
                  detail: { reason: 'restart-from-plan', fromStep: step },
                });
                stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
                continue;
              }
              await cancelJiraRunByRecovery();
            }
            throw error;
          }

          if (execution.status === 'emergency-review-restart') continue;
          if (execution.status === 'restart-from-plan' && !execution.descriptionEdit) {
            await applyPendingJiraEditBeforeRestart(stepNumber, step);
            markJiraReplanRequired(true);
            await recordRecoveryEvent({
              run: identity,
              eventType: 'replan-executed',
              stepNumber,
              step,
              actor: supervisor ?? 'supervisor',
              channel: 'workflow',
              detail: { reason: 'restart-from-plan', fromStep: step },
            });
            stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
            continue;
          }
          if (execution.status === 'cancelled') {
            await cancelJiraRunByRecovery();
          }

          if (execution.clarity) planning.clarity = execution.clarity;
          if (execution.triageOutcome) planning.triageOutcome = execution.triageOutcome;
          if (execution.plan) planning.plan = execution.plan;
          if (execution.planApproval) planning.planApproval = execution.planApproval;
          if (execution.implementation) planning.implementation = execution.implementation;
          if (execution.independentReview) planning.independentReview = execution.independentReview;
          if (execution.status === 'rejected') {
            if (
              jiraRecoveryAndScopeV1
              && step === 'plan'
              && execution.planApproval?.action === 'reject'
              && execution.planApproval.reason?.trim()
            ) {
              const rejectionReason = execution.planApproval.reason.trim();
              planning.planRejectionReasons = [...(planning.planRejectionReasons ?? []), rejectionReason];
              planning.planApprovalRound = (planning.planApprovalRound ?? 1) + 1;
              markJiraReplanRequired();
              await recordRecoveryEvent({
                run: identity,
                eventType: 'plan-rejection-replan',
                stepNumber,
                step,
                actor: execution.planApproval.actor,
                channel: 'workflow',
                detail: {
                  reason: rejectionReason,
                  round: planning.planApprovalRound,
                  rejectedPlanSha256: execution.plan?.record.planSha256 ?? null,
                },
              });
              continue;
            }
            const isRecoverableBlock = step === 'verify' || step === 'independent-review';
            if (jiraRecoveryAndScopeV1 && isRecoverableBlock) {
              const checkpointId = recoveryController.nextCheckpointId('blocked', stepNumber);
              recoveryController.prepareCheckpoint(checkpointId);
              const checkpoint = await openRecoveryCheckpoint({
                run: identity,
                checkpointId,
                kind: 'blocked-step',
                stepNumber,
                step,
                detail: `Step ${step} is blocked and requires supervisor recovery`,
                supervisor,
              });
              const command = await recoveryController.waitForCheckpoint(checkpoint, {
                supervisor,
                enableReminders: true,
              });
              const resolved = await resolveRecoveryCheckpoint({
                run: identity,
                checkpointId,
                command: command.command,
                actor: command.actor,
                channel: command.channel,
                commandId: command.commandId,
                detail: `Supervisor issued ${command.command} after block at ${step}`,
              });
              recoveryController.markProcessed(command.commandId, {
                status: 'accepted',
                command: command.command,
                checkpoint: resolved.checkpoint ?? checkpoint,
                budgetDecisionId: null,
                detail: `Executed ${command.command} after block at ${step}`,
              });
              if (command.command === 'continue') {
                if (step === 'verify') planning.forceVerify = true;
                if (step === 'independent-review') planning.forceReview = true;
                continue;
              }
              if (command.command === 'restart-from-plan') {
                await applyPendingJiraEditBeforeRestart(stepNumber, step);
                markJiraReplanRequired(true);
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-executed',
                  stepNumber,
                  step,
                  actor: command.actor,
                  channel: command.channel,
                  detail: { reason: 'restart-from-plan', fromStep: step },
                });
                stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
                continue;
              }
              await cancelJiraRunByRecovery();
            }
            schedulerOutcome = 'failed';
            if (jiraRecoveryAndScopeV1) await condition(allHandlersFinished);
            return;
          }
          if (step === 'plan' && input.schedulerCapacity && planning.plan) {
            const plannedFiles = [
              ...new Set([
                ...planning.plan.record.plan.intendedFiles,
                ...planning.plan.record.plan.subtasks.flatMap((subtask) => subtask.files ?? []),
              ]),
            ];
            if (plannedFiles.length > 0) {
              for (;;) {
                const claim = await claimScheduledPlanFiles(
                  identity,
                  input.schedulerCapacity.leaseToken,
                  plannedFiles,
                  planning.plan.record.planSha256,
                );
                if (claim.acquired) break;
                await sleep('2 seconds');
              }
            }
          }
          const restarting = execution.status === 'restart-from-plan';
          if (restarting || (workflowUpgradeV2 && recoveryController.hasPendingReplan() && stepIdx < steps.indexOf('merge-and-deploy'))) {
            const edit = execution.descriptionEdit ?? recoveryController.consumePendingReplan();
            if (edit) {
              if (jiraRecoveryAndScopeV1 && !isMeaningfulDescriptionChange(simulation.task?.description, edit.description)) {
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-ignored-formatting',
                  stepNumber,
                  step,
                  actor: edit.actor,
                  channel: 'jira',
                  detail: {
                    eventId: edit.eventId,
                    descriptionSha256: edit.descriptionSha256,
                    afterStep: step,
                  },
                });
              } else {
                simulation = {
                  ...simulation,
                  task: {
                    ...simulation.task,
                    description: edit.description,
                    acceptanceCriteria: extractAcceptanceCriteria(edit.description),
                  },
                };
                markJiraReplanRequired();
                await invalidatePrApprovalForEdit(identity, edit);
                await recordRecoveryEvent({
                  run: identity,
                  eventType: 'replan-executed',
                  stepNumber,
                  step,
                  actor: edit.actor,
                  channel: 'jira',
                  detail: {
                    eventId: edit.eventId,
                    descriptionSha256: edit.descriptionSha256,
                    afterStep: step,
                  },
                });
                if (stepIdx >= steps.indexOf('plan')) {
                  stepIdx = restartTargetIndex(stepIdx, true, Boolean(planning.clarity));
                  continue;
                }
              }
            }
          }
          if (step === 'implement' && !planning.implementation?.pullRequest) {
            throw ApplicationFailure.nonRetryable(
              'Jira full delivery requires a native pull request before verification and merge',
              'JiraDeliveryPullRequestRequired',
            );
          }
          stepIdx++;
        }
        if (jiraRecoveryAndScopeV1) await condition(allHandlersFinished);
        return;
      }
      if (deliveries === checkedThrough) {
        schedulerTerminalReason = 'JiraIntakeNotAdmitted';
        throw ApplicationFailure.nonRetryable('Task is not eligible for Jira intake', 'JiraIntakeNotAdmitted');
      }
    }
  } catch (error) {
    const cancelledByRecovery = error instanceof ApplicationFailure && error.type === 'RunCancelledByRecovery';
    schedulerOutcome = isCancellation(error) || cancelledByRecovery ? 'cancelled' : 'failed';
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
  } finally {
    if (input.schedulerCapacity) {
      await CancellationScope.nonCancellable(async () => {
        await finishScheduledRun(
          identity,
          input.schedulerCapacity!.leaseToken,
          schedulerOutcome,
          schedulerTerminalReason ?? `Jira Lead workflow finished as ${schedulerOutcome}`,
        );
      });
    }
  }
}
