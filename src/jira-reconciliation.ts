import { agentTaskIntakeEligible } from './agent-task-proposals';
import type { Step } from './contracts';
import { descriptionSha256, matchesDescriptionSha256 } from './description-hash';
import { isRunNumber } from './jira-webhook';
import type { CheckpointKind } from './run-recovery';
import type { JiraPriority, JiraTaskStatus } from './task-scheduler';

export const JIRA_RECONCILIATION_SCHEDULE_ID = 'pc-erwin-jira-reconciliation-15m';
export const JIRA_RECONCILIATION_CRON = '*/15 * * * *';

export const canonicalJiraStatuses = [
  'Ready',
  'In Progress',
  'Awaiting Human',
  'Waiting',
  'Blocked',
  'Failed',
  'Done',
  'Cancelled',
] as const;

export type CanonicalJiraStatus = (typeof canonicalJiraStatuses)[number];

export type TemporalWorkflowStatusName =
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TERMINATED'
  | 'CONTINUED_AS_NEW'
  | 'TIMED_OUT'
  | 'UNSPECIFIED';

export interface DeliveryEvidence {
  deployRequired: boolean;
  deployment: 'none' | 'succeeded' | 'pending' | 'rollback-pending' | 'rolled-back' | 'intervention';
  attemptsExhausted: boolean;
}

const noDelivery: DeliveryEvidence = { deployRequired: false, deployment: 'none', attemptsExhausted: false };

export interface EndedRunEvidence {
  cancelledInDb?: boolean;
  rejectedInDb?: boolean;
  /** The merge was confirmed and the close step finished for this Run. */
  closedMerged: boolean;
  intakeOnly?: boolean;
  delivery?: DeliveryEvidence;
}

export interface TemporalRunState {
  exists: boolean;
  workflowId: string;
  executionId: string;
  workflowStatus: TemporalWorkflowStatusName;
  currentStep: Step | null;
  cancelledInDb: boolean;
  admittedInDb?: boolean;
  rejectedInDb?: boolean;
  openRecoveryCheckpointKind: CheckpointKind | null;
  awaitingHuman: boolean;
  closedMerged: boolean;
  intakeOnly: boolean;
  delivery?: DeliveryEvidence;
}

export interface ReconciliationIssueSnapshot {
  jiraKey: string;
  projectKey: string;
  statusName: string;
  schedulerStatus?: JiraTaskStatus | null;
  labels: string[];
  run: unknown;
  step: string | null;
  description: string | null;
  priority?: JiraPriority;
  readyAt?: string;
  blockedBy?: string[];
  blockerStatuses?: { jiraKey: string; status: JiraTaskStatus }[];
}

export interface IssueReconciliationInput {
  projectReady: boolean;
  issue: ReconciliationIssueSnapshot;
  temporalState: TemporalRunState | null;
  cancelledInDb: boolean;
  killSwitchActive: boolean;
  admittedExecutionId: string | null;
  lastKnownDescriptionSha256: string | null;
  /** Durable evidence used when Temporal no longer retains the workflow. */
  endedRun?: EndedRunEvidence;
  approvedRepair?: { repairId: string; toStatus: string } | null;
}

export type PlannedReconciliationAction =
  | { action: 'intake-started'; jiraKey: string; run: number }
  | {
    action: 'status-corrected';
    jiraKey: string;
    run: number;
    workflowId: string | null;
    executionId: string | null;
    fromStatus: string;
    toStatus: CanonicalJiraStatus;
    targetStep: Step | null;
    repairId?: string;
  }
  | {
    action: 'historical-done-discrepancy';
    jiraKey: string;
    run: number;
    workflowId: string | null;
    executionId: string | null;
    fromStatus: string;
    toStatus: CanonicalJiraStatus;
    targetStep: Step | null;
  }
  | { action: 'jira-cancel-synced'; jiraKey: string; run: number; workflowId: string; reason: string }
  | {
    action: 'description-edit-synced';
    jiraKey: string;
    run: number;
    workflowId: string;
    eventId: string;
    description: string;
    descriptionSha256: string;
  }
  | { action: 'skipped-disengaged'; reason: string }
  | { action: 'skipped-project-not-ready'; reason: string }
  | { action: 'skipped-cancelled'; reason: string }
  | { action: 'skipped-ineligible'; reason: string }
  | { action: 'already-in-sync' };

export { descriptionSha256 };

function normalizeStatusName(value: string): string {
  return value.trim().toLowerCase();
}

function isJiraCancelledStatus(statusName: string): boolean {
  return /cancel/i.test(statusName);
}

/** Status of a Run whose workflow has ended, from durable evidence only. */
function deriveEndedRunStatus(run: EndedRunEvidence): CanonicalJiraStatus {
  const { deployRequired, deployment, attemptsExhausted } = run.delivery ?? noDelivery;
  if (run.cancelledInDb) return 'Cancelled';
  if (run.closedMerged && (!deployRequired || deployment === 'succeeded')) return 'Done';
  if (deployment === 'rollback-pending') return 'Awaiting Human';
  if (deployment === 'rolled-back') return 'Failed';
  if (deployment === 'intervention' || run.closedMerged || attemptsExhausted) return 'Blocked';
  if (!run.rejectedInDb && run.intakeOnly) return 'In Progress';
  return 'Failed';
}

export function deriveAuthoritativeJiraStatus(state: TemporalRunState | null): CanonicalJiraStatus | null {
  if (!state || !state.exists) return null;
  switch (state.workflowStatus) {
    case 'CANCELLED':
      return 'Cancelled';
    case 'COMPLETED':
      return deriveEndedRunStatus(state);
    case 'FAILED':
    case 'TIMED_OUT':
    case 'TERMINATED':
      return deriveEndedRunStatus({ ...state, intakeOnly: false });
    case 'RUNNING':
    case 'CONTINUED_AS_NEW':
      if (state.openRecoveryCheckpointKind) return 'Blocked';
      if (state.awaitingHuman) return 'Awaiting Human';
      return state.closedMerged ? deriveEndedRunStatus(state) : 'In Progress';
    default:
      return null;
  }
}

function withLabelledDeployment<T extends { delivery?: DeliveryEvidence }>(evidence: T, labels: string[]): T {
  const delivery = evidence.delivery ?? noDelivery;
  const labelled = labels.some((label) => label.trim().toLowerCase() === 'deploy');
  return { ...evidence, delivery: { ...delivery, deployRequired: delivery.deployRequired || labelled } };
}

export function planIssueReconciliation(input: IssueReconciliationInput): PlannedReconciliationAction {
  const { issue } = input;
  const temporalState = input.temporalState && withLabelledDeployment(input.temporalState, issue.labels);
  const jiraDone = normalizeStatusName(issue.statusName) === 'done';
  const correctDone = (
    toStatus: CanonicalJiraStatus,
    run: number,
    workflow: { workflowId: string | null; executionId: string | null; targetStep: Step | null },
  ): PlannedReconciliationAction => {
    const correction = { jiraKey: issue.jiraKey, run, ...workflow, fromStatus: issue.statusName, toStatus };
    return input.approvedRepair?.toStatus === toStatus
      ? { action: 'status-corrected', ...correction, repairId: input.approvedRepair.repairId }
      : { action: 'historical-done-discrepancy', ...correction };
  };
  if (issue.labels.includes('disengaged')) {
    return { action: 'skipped-disengaged', reason: 'Task carries the disengaged label' };
  }

  if (!isRunNumber(issue.run)) {
    return { action: 'skipped-ineligible', reason: 'Task does not have a valid positive integer Run number' };
  }
  const run = issue.run;

  const jiraCancelRequested = isJiraCancelledStatus(issue.statusName);
  const failedBeforeAdmission = Boolean(
    temporalState?.exists
    && temporalState.workflowStatus === 'FAILED'
    && temporalState.admittedInDb === false,
  );

  if (temporalState?.exists && !failedBeforeAdmission) {
    const isRunning = temporalState.workflowStatus === 'RUNNING' || temporalState.workflowStatus === 'CONTINUED_AS_NEW';

    if (jiraCancelRequested) {
      if (isRunning) {
        return {
          action: 'jira-cancel-synced',
          jiraKey: issue.jiraKey,
          run,
          workflowId: temporalState.workflowId,
          reason: `Task status is ${issue.statusName} in Jira during reconciliation`,
        };
      }
      return { action: 'skipped-cancelled', reason: 'Run is already cancelled' };
    }

    const pendingJiraAdmission = isRunning
      && temporalState.workflowId.startsWith('jira-lead/')
      && temporalState.admittedInDb === false
      && normalizeStatusName(issue.statusName) === 'ready';
    if (pendingJiraAdmission) {
      return { action: 'already-in-sync' };
    }

    const authoritative = deriveAuthoritativeJiraStatus(temporalState);
    // Ready on an ended Run may be a reopen whose webhook was missed.
    // Without a durable reservation, do not overwrite the operator's intent.
    if (input.projectReady && !isRunning && normalizeStatusName(issue.statusName) === 'ready'
        && authoritative !== null && authoritative !== 'In Progress') {
      return { action: 'skipped-ineligible', reason: 'Ready after a terminal Run requires verified reopen allocation' };
    }
    const statusDrifted = authoritative !== null
      && normalizeStatusName(issue.statusName) !== normalizeStatusName(authoritative);
    const stepDrifted = temporalState.currentStep !== null
      && issue.step !== null
      && issue.step !== temporalState.currentStep;

    if (authoritative && jiraDone && statusDrifted && !isRunning) {
      return correctDone(authoritative, run, {
        workflowId: temporalState.workflowId, executionId: temporalState.executionId, targetStep: temporalState.currentStep,
      });
    }

    if (authoritative && (statusDrifted || (stepDrifted && isRunning))) {
      return {
        action: 'status-corrected',
        jiraKey: issue.jiraKey,
        run,
        workflowId: temporalState.workflowId,
        executionId: temporalState.executionId,
        fromStatus: issue.statusName,
        toStatus: authoritative,
        targetStep: temporalState.currentStep,
      };
    }

    if (isRunning && typeof issue.description === 'string' && input.lastKnownDescriptionSha256) {
      if (!matchesDescriptionSha256(issue.description, input.lastKnownDescriptionSha256)) {
        const currentSha = descriptionSha256(issue.description);
        return {
          action: 'description-edit-synced',
          jiraKey: issue.jiraKey,
          run,
          workflowId: temporalState.workflowId,
          eventId: `reconcile-desc:${issue.jiraKey}:${run}:${currentSha.slice(0, 16)}`,
          description: issue.description,
          descriptionSha256: currentSha,
        };
      }
    }

    return { action: 'already-in-sync' };
  }

  // No Temporal workflow exists for (jiraKey, run).
  if (jiraDone && (input.cancelledInDb || input.admittedExecutionId)) {
    const toStatus = deriveEndedRunStatus(withLabelledDeployment(
      { closedMerged: false, ...input.endedRun, cancelledInDb: input.cancelledInDb }, issue.labels,
    ));
    return toStatus === 'Done'
      ? { action: 'already-in-sync' }
      : correctDone(toStatus, run, { workflowId: null, executionId: null, targetStep: null });
  }

  if (input.cancelledInDb) {
    if (input.projectReady && normalizeStatusName(issue.statusName) === 'ready') {
      return { action: 'skipped-ineligible', reason: 'Ready after a terminal Run requires verified reopen allocation' };
    }
    if (!isJiraCancelledStatus(issue.statusName)) {
      return {
        action: 'status-corrected',
        jiraKey: issue.jiraKey,
        run,
        workflowId: null,
        executionId: null,
        fromStatus: issue.statusName,
        toStatus: 'Cancelled',
        targetStep: null,
      };
    }
    return { action: 'skipped-cancelled', reason: 'Run was previously cancelled' };
  }

  if (input.killSwitchActive) {
    return { action: 'skipped-cancelled', reason: 'Task has an unrecovered kill-switch cancellation' };
  }

  if (jiraCancelRequested) {
    return { action: 'skipped-cancelled', reason: 'Task is cancelled in Jira' };
  }

  if (input.admittedExecutionId) {
    return { action: 'already-in-sync' };
  }

  if (!agentTaskIntakeEligible({ status: issue.statusName, labels: issue.labels })) {
    return { action: 'skipped-ineligible', reason: `Task status '${issue.statusName}' or labels are not eligible for intake` };
  }

  if (!input.projectReady) {
    return { action: 'skipped-project-not-ready', reason: `Project ${issue.projectKey} is not ready for intake` };
  }

  return {
    action: 'intake-started',
    jiraKey: issue.jiraKey,
    run,
  };
}
