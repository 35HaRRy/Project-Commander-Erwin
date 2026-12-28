import { createHash } from 'node:crypto';
import { agentTaskIntakeEligible } from './agent-task-proposals';
import type { Step } from './contracts';
import { isRunNumber } from './jira-webhook';
import type { CheckpointKind } from './run-recovery';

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

export interface TemporalRunState {
  exists: boolean;
  workflowId: string;
  executionId: string;
  workflowStatus: TemporalWorkflowStatusName;
  currentStep: Step | null;
  cancelledInDb: boolean;
  openRecoveryCheckpointKind: CheckpointKind | null;
  awaitingHuman: boolean;
  closedMerged: boolean;
  intakeOnly: boolean;
}

export interface ReconciliationIssueSnapshot {
  jiraKey: string;
  projectKey: string;
  statusName: string;
  labels: string[];
  run: unknown;
  step: string | null;
  description: string | null;
}

export interface IssueReconciliationInput {
  projectReady: boolean;
  issue: ReconciliationIssueSnapshot;
  temporalState: TemporalRunState | null;
  cancelledInDb: boolean;
  killSwitchActive: boolean;
  admittedExecutionId: string | null;
  lastKnownDescriptionSha256: string | null;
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

export function descriptionSha256(description: string): string {
  return createHash('sha256').update(description, 'utf8').digest('hex');
}

function normalizeStatusName(value: string): string {
  return value.trim().toLowerCase();
}

function isJiraCancelledStatus(statusName: string): boolean {
  return /cancel/i.test(statusName);
}

function hasCancelLabel(labels: string[]): boolean {
  return labels.some((label) => label.trim().toLowerCase() === 'erwin:cancel');
}

export function deriveAuthoritativeJiraStatus(state: TemporalRunState | null): CanonicalJiraStatus | null {
  if (!state || !state.exists) return null;
  if (state.workflowStatus === 'CANCELLED' || state.workflowStatus === 'TERMINATED') {
    return 'Cancelled';
  }
  if (state.workflowStatus === 'FAILED' || state.workflowStatus === 'TIMED_OUT') {
    return state.cancelledInDb ? 'Cancelled' : 'Failed';
  }
  if (state.workflowStatus === 'COMPLETED') {
    if (state.cancelledInDb) return 'Cancelled';
    if (state.closedMerged) return 'Done';
    if (state.intakeOnly) return 'In Progress';
    return 'Done';
  }
  if (state.workflowStatus === 'RUNNING' || state.workflowStatus === 'CONTINUED_AS_NEW') {
    if (state.openRecoveryCheckpointKind) return 'Blocked';
    if (state.awaitingHuman) return 'Awaiting Human';
    return 'In Progress';
  }
  return null;
}

export function planIssueReconciliation(input: IssueReconciliationInput): PlannedReconciliationAction {
  const { issue, temporalState } = input;
  if (issue.labels.includes('disengaged')) {
    return { action: 'skipped-disengaged', reason: 'Task carries the disengaged label' };
  }

  if (!isRunNumber(issue.run)) {
    return { action: 'skipped-ineligible', reason: 'Task does not have a valid positive integer Run number' };
  }
  const run = issue.run;

  const jiraCancelRequested = isJiraCancelledStatus(issue.statusName) || hasCancelLabel(issue.labels);

  if (temporalState?.exists) {
    const isRunning = temporalState.workflowStatus === 'RUNNING' || temporalState.workflowStatus === 'CONTINUED_AS_NEW';

    if (jiraCancelRequested) {
      if (isRunning && !input.cancelledInDb) {
        const reason = hasCancelLabel(issue.labels)
          ? 'Cancelled via Jira recovery label erwin:cancel during reconciliation'
          : `Task status is ${issue.statusName} in Jira during reconciliation`;
        return {
          action: 'jira-cancel-synced',
          jiraKey: issue.jiraKey,
          run,
          workflowId: temporalState.workflowId,
          reason,
        };
      }
      if (!isJiraCancelledStatus(issue.statusName) && input.cancelledInDb) {
        return {
          action: 'status-corrected',
          jiraKey: issue.jiraKey,
          run,
          workflowId: temporalState.workflowId,
          executionId: temporalState.executionId,
          fromStatus: issue.statusName,
          toStatus: 'Cancelled',
          targetStep: temporalState.currentStep,
        };
      }
      return { action: 'skipped-cancelled', reason: 'Run is already cancelled' };
    }

    const authoritative = deriveAuthoritativeJiraStatus(temporalState);
    const statusDrifted = authoritative !== null
      && normalizeStatusName(issue.statusName) !== normalizeStatusName(authoritative);
    const stepDrifted = temporalState.currentStep !== null
      && issue.step !== null
      && issue.step !== temporalState.currentStep;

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
      const currentSha = descriptionSha256(issue.description);
      if (currentSha !== input.lastKnownDescriptionSha256) {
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
  if (input.cancelledInDb) {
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
