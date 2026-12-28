export type ProjectKey = 'ALPHA' | 'BETA';
export type ProjectFilter = 'ALL' | ProjectKey;

export type HealthPreviewState = 'populated' | 'loading' | 'empty' | 'error' | 'stale';

export type CanonicalTaskStatus =
  | 'Ready'
  | 'In Progress'
  | 'Awaiting Human'
  | 'Waiting'
  | 'Blocked'
  | 'Failed'
  | 'Done'
  | 'Cancelled';

export type GateKind = 'pr-approval' | 'plan-approval';
export type DeliveryOutcomeLabel = 'In progress' | 'Merged' | 'Failed';
export type FirstPassCiStatus = 'First pass' | 'Retried' | '—';

export interface ProjectSummary {
  key: ProjectKey;
  repository: string;
  lifecycle: 'ready';
  intakeEnabled: boolean;
}

export interface WaitingDecision {
  id: string;
  jiraKey: string;
  run: number;
  projectKey: ProjectKey;
  gateKind: GateKind;
  gateLabel: 'PR approval' | 'Plan approval';
  title: string;
  requestedAt: string;
  elapsedLabel: string;
  elapsedHoursDetail?: string;
  isOverdue: boolean;
  slaLabel: 'Overdue' | 'Within SLA';
  reason: string;
  currentStep: string;
  link: string;
}

export interface StalledWorkflow {
  id: string;
  jiraKey: string;
  run: number;
  projectKey: ProjectKey;
  incidentId: string;
  workflowId: string;
  stepName: string;
  stepHandler: string;
  stallReasonLabel: 'Delayed heartbeat';
  stallReasonCode: 'delayed-heartbeat';
  heartbeatAgeLabel: string;
  elapsedLabel: string;
  alertsCount: number;
  firstDetectedAt: string;
  detail: string;
  link: string;
}

export interface DeliveryRunRecord {
  id: string;
  jiraKey: string;
  run: number;
  projectKey: ProjectKey;
  status: CanonicalTaskStatus;
  currentStep: string;
  firstPassCi: boolean | null;
  firstPassCiLabel: FirstPassCiStatus;
  ciRuns: number | null;
  ciFailures: number | null;
  outcome: DeliveryOutcomeLabel;
  escalations: number;
  prNumber: number | null;
  prTitle: string | null;
  updatedAt: string;
  link: string;
}

export interface HealthScopeMetrics {
  scope: ProjectFilter;
  totalTasks: number;
  totalRuns: number;
  activeWipCount: number;
  statusCounts: Record<CanonicalTaskStatus, number>;
  waitingDecisionsCount: number;
  overdueDecisionsCount: number;
  stalledCount: number;
  firstPassCiPct: number;
  firstPassPassedCount: number;
  firstPassVerifiedCount: number;
  mergeRatePct: number;
  mergedCount: number;
  completedCount: number;
  escalationRatePct: number;
  escalatedRunsCount: number;
}

export interface HealthTaskPreview {
  jiraKey: string;
  run: number;
  projectKey: ProjectKey;
  status: CanonicalTaskStatus;
  currentStep: string;
  link: string;
  source: 'decision' | 'stall' | 'delivery';
  decision?: WaitingDecision;
  stall?: StalledWorkflow;
  delivery?: DeliveryRunRecord;
}
