export type ProjectKey = 'ALPHA' | 'BETA';
export type ProjectFilter = 'ALL' | ProjectKey;

export type PreviewState = 'populated' | 'loading' | 'empty' | 'error' | 'stale';

export type QuotaSource = 'measured' | 'estimated';
export type WaitClassification = 'approval-required' | 'timed-wait';
export type PaceStatus = 'awaiting-decision' | 'within-pace' | 'decided';
export type BudgetStatus = 'Healthy' | 'Warning (>=80%)' | 'Buffer reached' | 'Exhausted';
export type ReservationAxis = 'budget' | 'provider-quota';
export type PendingDecisionKind = 'budget-approval' | 'weekly-pace' | 'task-gate';

export type PaceOptionId =
  | 'move-to-fallback'
  | 'postpone-low-priority'
  | 'continue-past-pace'
  | 'stop-all-new-work';

export interface PaceOption {
  id: PaceOptionId;
  label: string;
  description: string;
}

export interface PaceDecisionRecord {
  providerId: string;
  optionId: PaceOptionId;
  optionLabel: string;
  actor: string;
  reason: string;
  decidedAt: string;
}

export interface SplitAmount {
  total: number;
  subscription: number;
  api: number;
}

export interface SpendSummary {
  daily: SplitAmount;
  monthly: SplitAmount;
  activeReserved: number;
  remainingProjectBudgets: number;
  remainingProjectLabel: string;
  projectAlertState: 'alert' | 'healthy';
  projectAlertText: string;
  remainingGlobalBudget: number;
  approvalsCount: number;
  timedWaitsCount: number;
}

export interface WindowQuota {
  usedTokens: number;
  limitTokens: number;
  usedLabel: string;
  limitLabel: string;
  leftLabel: string;
  resetsAt: string;
  note?: string;
}

export interface WeeklyQuota {
  usedTokens: number;
  agentCapTokens: number;
  totalLimitTokens: number;
  interactiveReserveTokens: number;
  paceAllowanceTokens: number;
  usedLabel: string;
  agentCapLabel: string;
  leftLabel: string;
  totalLimitLabel: string;
  interactiveReserveLabel: string;
  paceAllowanceLabel: string;
  paceRuleLabel: string;
  weekStartedAt: string;
  resetsAt: string;
}

export interface ProviderQuota {
  id: 'claude-code' | 'codex';
  name: string;
  billing: 'subscription';
  source: QuotaSource;
  sourceLabel: 'Measured' | 'Estimated';
  sourceDetail: string;
  sourceTimestamp?: string;
  waitClassification: WaitClassification;
  waitLabel: 'Approval required' | 'Timed wait';
  paceStatus: PaceStatus;
  fiveHourWindow: WindowQuota;
  weeklyQuota: WeeklyQuota;
  runningSteps: number;
  trackedStepsByFilter: Record<ProjectFilter, number>;
  paceOptions?: PaceOption[];
}

export interface BlockedReservation {
  id: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  stepName: string;
  projectKey: ProjectKey;
  classification: WaitClassification;
  classificationLabel: 'Approval required' | 'Timed wait';
  inspectorBannerText: string;
  axis: ReservationAxis;
  axisLabel: string;
  accountOrProvider: string;
  providerSlug: string;
  billing: 'subscription';
  reasonTitle: string;
  reasonMeta: string;
  summary: string;
  metricPrimaryLabel: string;
  metricPrimaryValue: string;
  metricSecondaryLabel: string;
  metricSecondaryValue: string;
  autoRetryAfter?: string;
  recordedAt: string;
  actionLabel: 'Open pending decision' | 'Open Task' | 'Open pace decision';
  inspectorActionLabel: 'Open pending decision' | 'Open Task detail' | 'Open pace decision';
  actionTarget: string;
  actionType: 'task-preview' | 'pace-decision';
}

export interface PendingDecision {
  id: string;
  kind: PendingDecisionKind;
  kindLabel: 'Budget approval' | 'Weekly pace' | 'Task gate';
  title: string;
  scope: string;
  projectMatch: ProjectFilter | 'PROVIDER_WIDE';
  waitingLabel: string;
  requestedAt: string;
  reason: string;
  actionLabel: 'Open pending decision' | 'Decide weekly pace';
  actionTarget: string;
  actionType: 'task-preview' | 'pace-decision';
  jiraKey?: string;
  run?: number;
  projectKey?: ProjectKey;
}

export interface BudgetAccount {
  id: string;
  scope: 'global' | 'project' | 'task';
  accountId: string;
  parentAccountId: string | null;
  projectKey: ProjectKey | null;
  spent: SplitAmount;
  reserved: number;
  remaining: number;
  limit: number;
  usedPercent: number;
  bufferLabel: string;
  status: BudgetStatus;
  highlighted: boolean;
}

export interface TaskPreviewTarget {
  jiraKey: string;
  run: number;
  projectKey: ProjectKey;
  route: string;
  title: string;
  kindLabel: string;
  reason: string;
  requestedAt: string;
  extraMeta: Array<{ label: string; value: string }>;
}
