import type { RunKey } from './contracts';
import type { JiraTaskStatus } from './task-scheduler';

export const controlScopes = ['global', 'project'] as const;
export type ControlScope = (typeof controlScopes)[number];

export const holdTypes = ['pause-intake', 'emergency-pause', 'emergency-stop'] as const;
export type HoldType = (typeof holdTypes)[number];

export const controlActions = ['pause-intake', 'emergency-pause', 'emergency-stop', 'resume'] as const;
export type ControlAction = (typeof controlActions)[number];

export const holdStatuses = ['active', 'pausing', 'paused', 'lifted'] as const;
export type HoldStatus = (typeof holdStatuses)[number];

export const pausedRunStatuses = ['pausing', 'paused', 'resumed', 'restarted'] as const;
export type PausedRunStatus = (typeof pausedRunStatuses)[number];

export const pausedChildStatuses = ['pausing', 'paused', 'resumed'] as const;
export type PausedChildStatus = (typeof pausedChildStatuses)[number];

export const resumeChoices = [
  'resume-from-checkpoint',
  'restart-from-plan',
  'restart-from-beginning',
  'keep-paused',
] as const;
export type ResumeChoice = (typeof resumeChoices)[number];

export const intakeQueueSources = [
  'jira-webhook',
  'jira-reconciliation',
  'simulated-run',
  'scheduler',
] as const;
export type IntakeQueueSource = (typeof intakeQueueSources)[number];

export const intakeQueueStatuses = [
  'queued',
  'admitted',
  'deferred',
  'skipped-cancelled',
  'skipped-ineligible',
] as const;
export type IntakeQueueStatus = (typeof intakeQueueStatuses)[number];

export type EffectiveDisplayState =
  | 'normal'
  | 'intake-paused'
  | 'pausing'
  | 'paused'
  | 'emergency-stop';

export const EMERGENCY_PAUSE_PATCH_ID = 'durable-intake-and-emergency-controls';
export const emergencyPauseSignalName = 'emergencyPause';
export const emergencyResumeSignalName = 'emergencyResume';
export const emergencyPauseQueryName = 'emergencyPauseState';

export interface EmergencyPauseSignal {
  scope: ControlScope;
  scopeKey: string;
  actor: string;
  reason?: string;
  requestedAt: string;
}

export interface EmergencyResumeSignal {
  choice: Exclude<ResumeChoice, 'keep-paused'>;
  actor: string;
  reason?: string;
  restartedRun?: number;
  resumedAt: string;
}

export interface EmergencyPauseWorkflowState {
  paused: boolean;
  pausing: boolean;
  checkpointStep: string | null;
  checkpointStepNumber: number | null;
  reason: string | null;
}

export interface ControlHold {
  scope: ControlScope;
  scopeKey: string;
  holdType: HoldType;
  status: HoldStatus;
  actor: string;
  reason: string | null;
  activatedAt: string;
  pausedAt: string | null;
  liftedAt: string | null;
  liftedBy: string | null;
  liftReason: string | null;
  updatedAt: string;
}

export interface ControlHoldEvent {
  eventId: number;
  scope: ControlScope;
  scopeKey: string;
  controlAction: ControlAction | 'drain-completed';
  actor: string;
  reason: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface PausedRunChild {
  parentJiraKey: string;
  parentRun: number;
  childWorkflowId: string;
  subtaskId: string;
  status: PausedChildStatus;
  checkpointDetail: string | null;
  requestedAt: string;
  pausedAt: string | null;
  resumedAt: string | null;
  updatedAt: string;
}

export interface PausedRunRecord extends RunKey {
  projectKey: string;
  workflowId: string;
  executionId: string | null;
  holdScope: ControlScope;
  holdScopeKey: string;
  status: PausedRunStatus;
  checkpointStep: string | null;
  checkpointStepNumber: number | null;
  checkpointDetail: string | null;
  pausedBy: string;
  pauseReason: string | null;
  requestedAt: string;
  pausedAt: string | null;
  resumedAt: string | null;
  resumedBy: string | null;
  resumeChoice: ResumeChoice | null;
  restartedRun: number | null;
  updatedAt: string;
  children?: PausedRunChild[];
}

export interface QueuedIntakeTask extends RunKey {
  projectKey: string;
  source: IntakeQueueSource;
  priority: string;
  priorityRank: number;
  blockedBy: string[];
  payload: Record<string, unknown>;
  status: IntakeQueueStatus;
  holdReason: string;
  lastEligibilityReason: string | null;
  enqueuedAt: string;
  admittedAt: string | null;
  admittedWorkflowId: string | null;
  admittedExecutionId: string | null;
  updatedAt: string;
}

export interface EffectiveProjectControlState {
  projectKey: string;
  displayState: EffectiveDisplayState;
  intakeOpen: boolean;
  overriddenByGlobal: boolean;
  activeHold: ControlHold | null;
  globalHold: ControlHold | null;
  projectHold: ControlHold | null;
  visibleReason: string | null;
}

export interface ResumeTaskOverride extends RunKey {
  choice: ResumeChoice;
}

export interface ResolvedRunResumeAction extends RunKey {
  projectKey: string;
  workflowId: string;
  choice: ResumeChoice;
}

export interface ResumePlan {
  actions: ResolvedRunResumeAction[];
  preservedByProjectHold: Array<RunKey & { projectKey: string; workflowId: string }>;
  rejectedCancelled: Array<RunKey & { reason: string }>;
}

export interface QueuedIntakeCandidate extends RunKey {
  projectKey: string;
  priority: string;
  priorityRank: number;
  blockedBy: string[];
  enqueuedAt: string;
}

export interface QueuedIntakeAdmissionContext {
  globalHold: ControlHold | null;
  activeProjectHoldKeys: ReadonlySet<string>;
  cancelledRunKeys: ReadonlySet<string>;
  unrecoveredKillSwitchTasks: ReadonlySet<string>;
  readyProjects: ReadonlySet<string>;
  blockerStatuses: Readonly<Record<string, JiraTaskStatus>>;
  activeGlobalWip: number;
  globalWipLimit: number;
  activeProjectWip: Readonly<Record<string, number>>;
  projectWipLimits: Readonly<Record<string, number>>;
  defaultProjectWipLimit?: number;
  budgetExhaustedScopes: ReadonlySet<string>;
  providerQuotaBlocked: boolean;
  admissionBatchSize: number;
}

export interface QueuedIntakeAdmissionEvaluation<T extends QueuedIntakeCandidate = QueuedIntakeCandidate> {
  toAdmit: T[];
  remaining: Array<{
    task: T;
    status: Exclude<IntakeQueueStatus, 'admitted'>;
    reason: string;
  }>;
}

const holdSeverity: Record<HoldType, number> = {
  'pause-intake': 1,
  'emergency-pause': 2,
  'emergency-stop': 3,
};

export function runIdentityKey(key: RunKey): string {
  return `${key.jiraKey}#${key.run}`;
}

export function normalizeScopeKey(scope: ControlScope, projectKey?: string | null): string {
  if (scope === 'global') return 'global';
  const normalized = projectKey?.trim().toUpperCase();
  if (!normalized || !/^[A-Z][A-Z0-9_]{0,39}$/.test(normalized)) {
    throw new Error('Project-scoped controls require a valid Project key');
  }
  return normalized;
}

export function controlConfirmationPhrase(action: ControlAction, scope: ControlScope, scopeKey: string): string {
  const key = scope === 'global' ? 'global' : scopeKey.trim().toUpperCase();
  return `${action}:${key}`;
}

export function isValidConfirmation(
  action: ControlAction,
  scope: ControlScope,
  scopeKey: string,
  confirmation: string | undefined | null,
): boolean {
  if (typeof confirmation !== 'string') return false;
  return confirmation.trim() === controlConfirmationPhrase(action, scope, scopeKey);
}

export function validateResumeChoice(value: unknown): value is ResumeChoice {
  return typeof value === 'string' && (resumeChoices as readonly string[]).includes(value);
}

export function isActiveHold(hold: ControlHold | null | undefined): hold is ControlHold {
  return Boolean(hold && hold.status !== 'lifted');
}

export function holdDisplayState(hold: ControlHold | null | undefined): EffectiveDisplayState {
  if (!isActiveHold(hold)) return 'normal';
  if (hold.holdType === 'emergency-stop') return 'emergency-stop';
  if (hold.holdType === 'pause-intake') return 'intake-paused';
  return hold.status === 'pausing' ? 'pausing' : 'paused';
}

export function formatHoldReason(hold: ControlHold): string {
  const scopeLabel = hold.scope === 'global' ? 'Global' : `Project ${hold.scopeKey}`;
  const stateLabel = hold.holdType === 'pause-intake'
    ? 'Pause Intake'
    : hold.holdType === 'emergency-stop'
      ? 'Emergency Stop'
      : hold.status === 'pausing'
        ? 'Emergency Pause (Pausing)'
        : 'Emergency Pause (Paused)';
  return hold.reason ? `${scopeLabel} ${stateLabel} hold active: ${hold.reason}` : `${scopeLabel} ${stateLabel} hold active`;
}

export function resolveEffectiveProjectControl(
  projectKey: string,
  globalHold: ControlHold | null,
  projectHold: ControlHold | null,
): EffectiveProjectControlState {
  const activeGlobal = isActiveHold(globalHold) ? globalHold : null;
  const activeProject = isActiveHold(projectHold) ? projectHold : null;

  if (!activeGlobal && !activeProject) {
    return {
      projectKey,
      displayState: 'normal',
      intakeOpen: true,
      overriddenByGlobal: false,
      activeHold: null,
      globalHold: null,
      projectHold: null,
      visibleReason: null,
    };
  }

  if (activeGlobal && !activeProject) {
    return {
      projectKey,
      displayState: holdDisplayState(activeGlobal),
      intakeOpen: false,
      overriddenByGlobal: true,
      activeHold: activeGlobal,
      globalHold: activeGlobal,
      projectHold: null,
      visibleReason: formatHoldReason(activeGlobal),
    };
  }

  if (!activeGlobal && activeProject) {
    return {
      projectKey,
      displayState: holdDisplayState(activeProject),
      intakeOpen: false,
      overriddenByGlobal: false,
      activeHold: activeProject,
      globalHold: null,
      projectHold: activeProject,
      visibleReason: formatHoldReason(activeProject),
    };
  }

  // Both global and project holds are active. Global hold always applies; strictest severity wins display.
  const dominant = holdSeverity[activeGlobal!.holdType] >= holdSeverity[activeProject!.holdType]
    ? activeGlobal!
    : activeProject!;
  return {
    projectKey,
    displayState: holdDisplayState(dominant),
    intakeOpen: false,
    overriddenByGlobal: true,
    activeHold: dominant,
    globalHold: activeGlobal,
    projectHold: activeProject,
    visibleReason: `${formatHoldReason(activeGlobal!)}; ${formatHoldReason(activeProject!)}`,
  };
}

export function canResumeScope(
  scope: ControlScope,
  scopeKey: string,
  globalHold: ControlHold | null,
  projectHold: ControlHold | null,
  pausedRunCount = 0,
): { allowed: boolean; reason: string } {
  const activeGlobal = isActiveHold(globalHold);
  const activeProject = isActiveHold(projectHold);

  if (scope === 'project') {
    if (activeGlobal && globalHold?.holdType !== 'pause-intake') {
      return {
        allowed: false,
        reason: `Project ${scopeKey} cannot override an active global hold (${globalHold!.holdType}). Resume the global hold first.`,
      };
    }
    if (!activeProject && pausedRunCount === 0) {
      return {
        allowed: false,
        reason: `No active hold or paused Runs exist for Project ${scopeKey}.`,
      };
    }
    return { allowed: true, reason: 'ok' };
  }

  if (!activeGlobal && pausedRunCount === 0) {
    return {
      allowed: false,
      reason: 'No active global hold or globally paused Runs exist to resume.',
    };
  }
  return { allowed: true, reason: 'ok' };
}

export function resolveEmergencyPauseDisplayStatus(
  hold: ControlHold,
  runs: ReadonlyArray<{ status: PausedRunStatus }>,
  children: ReadonlyArray<{ status: PausedChildStatus }>,
): HoldStatus {
  if (hold.status === 'lifted' || hold.holdType !== 'emergency-pause') {
    return hold.status;
  }
  const anyRunPausing = runs.some((run) => run.status === 'pausing');
  const anyChildPausing = children.some((child) => child.status === 'pausing');
  return anyRunPausing || anyChildPausing ? 'pausing' : 'paused';
}

export function resolveResumeChoicesForRuns(input: {
  scope: ControlScope;
  scopeKey: string;
  pausedRuns: ReadonlyArray<{
    jiraKey: string;
    run: number;
    projectKey: string;
    workflowId: string;
    status: PausedRunStatus;
  }>;
  defaultChoice?: ResumeChoice;
  taskOverrides?: ReadonlyArray<ResumeTaskOverride>;
  activeProjectHoldKeys?: ReadonlySet<string>;
  cancelledRunKeys?: ReadonlySet<string>;
}): ResumePlan {
  const defaultChoice: ResumeChoice = input.defaultChoice ?? 'resume-from-checkpoint';
  const activeProjectHoldKeys = input.activeProjectHoldKeys ?? new Set<string>();
  const cancelledRunKeys = input.cancelledRunKeys ?? new Set<string>();

  const overrideMap = new Map<string, ResumeChoice>();
  const rejectedCancelled: Array<RunKey & { reason: string }> = [];

  for (const override of input.taskOverrides ?? []) {
    const key = runIdentityKey(override);
    if (cancelledRunKeys.has(key)) {
      rejectedCancelled.push({
        jiraKey: override.jiraKey,
        run: override.run,
        reason: 'Cancelled Runs cannot be restarted through Resume; use deliberate per-Task recovery instead.',
      });
      continue;
    }
    overrideMap.set(key, override.choice);
  }

  const actions: ResolvedRunResumeAction[] = [];
  const preservedByProjectHold: Array<RunKey & { projectKey: string; workflowId: string }> = [];

  for (const run of input.pausedRuns) {
    if (run.status !== 'paused' && run.status !== 'pausing') continue;
    const key = runIdentityKey(run);
    if (cancelledRunKeys.has(key)) {
      rejectedCancelled.push({
        jiraKey: run.jiraKey,
        run: run.run,
        reason: 'Cancelled Runs cannot be restarted through Resume.',
      });
      continue;
    }
    if (input.scope === 'project' && run.projectKey !== input.scopeKey) continue;
    if (input.scope === 'global' && activeProjectHoldKeys.has(run.projectKey)) {
      preservedByProjectHold.push({
        jiraKey: run.jiraKey,
        run: run.run,
        projectKey: run.projectKey,
        workflowId: run.workflowId,
      });
      continue;
    }
    const choice = overrideMap.get(key) ?? defaultChoice;
    actions.push({
      jiraKey: run.jiraKey,
      run: run.run,
      projectKey: run.projectKey,
      workflowId: run.workflowId,
      choice,
    });
  }

  return { actions, preservedByProjectHold, rejectedCancelled };
}

export function evaluateQueuedIntakeAdmission<T extends QueuedIntakeCandidate>(
  candidates: ReadonlyArray<T>,
  context: QueuedIntakeAdmissionContext,
): QueuedIntakeAdmissionEvaluation<T> {
  const sorted = [...candidates].sort((a, b) => (
    a.priorityRank - b.priorityRank
    || Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt)
    || a.jiraKey.localeCompare(b.jiraKey)
    || a.run - b.run
  ));

  const toAdmit: T[] = [];
  const remaining: QueuedIntakeAdmissionEvaluation<T>['remaining'] = [];
  let globalWip = context.activeGlobalWip;
  const projectWip: Record<string, number> = { ...context.activeProjectWip };
  const batchLimit = Math.max(1, context.admissionBatchSize);
  const globalActiveHold = isActiveHold(context.globalHold) ? context.globalHold : null;

  for (const task of sorted) {
    const key = runIdentityKey(task);

    if (context.cancelledRunKeys.has(key) || context.unrecoveredKillSwitchTasks.has(task.jiraKey)) {
      remaining.push({
        task,
        status: 'skipped-cancelled',
        reason: 'Run was cancelled or awaits deliberate per-Task kill-switch recovery',
      });
      continue;
    }

    if (globalActiveHold) {
      remaining.push({
        task,
        status: 'queued',
        reason: formatHoldReason(globalActiveHold),
      });
      continue;
    }

    if (context.activeProjectHoldKeys.has(task.projectKey)) {
      remaining.push({
        task,
        status: 'queued',
        reason: `Project ${task.projectKey} hold remains active`,
      });
      continue;
    }

    if (context.readyProjects.size > 0 && !context.readyProjects.has(task.projectKey)) {
      remaining.push({
        task,
        status: 'queued',
        reason: `Project ${task.projectKey} is not ready for intake`,
      });
      continue;
    }

    const unresolvedBlockers = task.blockedBy.filter((dep) => context.blockerStatuses[dep] !== 'done');
    if (unresolvedBlockers.length > 0) {
      remaining.push({
        task,
        status: 'queued',
        reason: `Waiting on dependencies: ${unresolvedBlockers.join(', ')}`,
      });
      continue;
    }

    if (context.budgetExhaustedScopes.has('global') || context.budgetExhaustedScopes.has(`project:${task.projectKey}`)) {
      remaining.push({
        task,
        status: 'queued',
        reason: context.budgetExhaustedScopes.has('global')
          ? 'Waiting: global budget limit or buffer reached'
          : `Waiting: Project ${task.projectKey} budget limit or buffer reached`,
      });
      continue;
    }

    if (context.providerQuotaBlocked) {
      remaining.push({
        task,
        status: 'queued',
        reason: 'Waiting: provider quota or weekly pace limit reached',
      });
      continue;
    }

    if (globalWip >= context.globalWipLimit) {
      remaining.push({
        task,
        status: 'deferred',
        reason: `Deferred: global WIP limit (${context.globalWipLimit}) reached`,
      });
      continue;
    }

    const projectLimit = context.projectWipLimits[task.projectKey] ?? context.defaultProjectWipLimit ?? context.globalWipLimit;
    const currentProjectWip = projectWip[task.projectKey] ?? 0;
    if (currentProjectWip >= projectLimit) {
      remaining.push({
        task,
        status: 'deferred',
        reason: `Deferred: Project ${task.projectKey} WIP limit (${projectLimit}) reached`,
      });
      continue;
    }

    if (toAdmit.length >= batchLimit) {
      remaining.push({
        task,
        status: 'deferred',
        reason: `Deferred for gradual admission (batch size ${batchLimit})`,
      });
      continue;
    }

    toAdmit.push(task);
    globalWip += 1;
    projectWip[task.projectKey] = currentProjectWip + 1;
  }

  return { toAdmit, remaining };
}
