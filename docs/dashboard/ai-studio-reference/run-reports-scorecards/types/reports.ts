export type ProjectKey = 'ALPHA' | 'BETA';
export type ProjectFilter = 'ALL' | ProjectKey;

export type PreviewState = 'populated' | 'loading' | 'empty' | 'error' | 'stale';

export type RunOutcome = 'merged' | 'rejected' | 'failed' | 'cancelled' | 'in-progress';
export type RoleName = 'planner' | 'implementer' | 'reviewer';
export type ProposalStatus = 'pending-approval' | 'draft' | 'proposed' | 'approved' | 'active' | 'rejected';

export interface ReportsSummary {
  runsCount: number;
  mergedCount: number;
  totalCost: number;
  totalTokens: number;
  totalTokensLabel: string;
  inputTokensLabel: string;
  outputTokensLabel: string;
  firstPassCiLabel: string;
  firstPassCiRatio: string;
  humanWaitingLabel: string;
  humanWaitingAvgLabel: string;
  reviewRoundsTotal: number;
  reviewRoundsAvgLabel: string;
  costPerMergedPr: number;
}

export interface ScorecardMatchedRun {
  runKey: string;
  prNumber: number;
  costLabel: string;
  projectKey: ProjectKey;
}

export interface ScorecardRow {
  id: string;
  role: RoleName;
  providerModel: string;
  tierLabel: string;
  swapRole?: 'current' | 'proposed';
  swapDeltaLabel?: string;
  runs: number;
  merged: number;
  costPerMergedPr: number;
  totalCost: number;
  firstPassCiPct: number;
  firstPassCiRatio: string;
  reviewRoundsAvgLabel: string;
  reviewRoundsExact?: string;
  findingsBreakdown: string;
  notesCount: number;
  findingsTotal: number;
  escalations: number;
  escalationsAvgLabel: string;
  modelEscalations?: number;
  matchedRuns: ScorecardMatchedRun[];
}

export interface RoutingProposal {
  month: string;
  status: ProposalStatus;
  createdAt: string;
  summary: string;
  role: RoleName;
  fromModel: string;
  toModel: string;
  account: string;
  reason: string;
  keepCurrentRoles: Array<{ role: RoleName; providerModel: string }>;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  settingsRoute: string;
  costDeltaSummary: string;
  ciDeltaSummary: string;
}

export interface StepUsage {
  stepNumber: number;
  stepName: string;
  role: RoleName;
  providerModel: string;
  durationLabel: string;
  durationMs: number;
  tokensMeasured: boolean;
  tokensLabel: string;
  inputTokensLabel: string;
  outputTokensLabel: string;
  cost: number;
}

export interface ReviewerFindingsBySeverity {
  critical: number;
  major: number;
  minor: number;
  notes: number;
  total: number;
}

export interface ReworkBreakdown {
  total: number;
  ciCorrectionRounds: number;
  reviewCorrectionRounds: number;
  humanRejectionRounds: number;
}

export interface RunReport {
  runKey: string;
  jiraKey: string;
  run: number;
  projectKey: ProjectKey;
  outcome: RunOutcome;
  outcomeLabel: 'Done' | 'Rejected' | 'Failed' | 'Cancelled' | 'In Progress';
  riskBadge: 'high-risk' | 'security' | null;
  modelLabel: string;
  effort: 'low' | 'medium' | 'high';
  failureCategory?: string;
  cost: number;
  tokensLabel: string;
  inputTokensLabel: string;
  outputTokensLabel: string;
  humanWaitingTimeLabel: string;
  humanWaitingTimeMs: number;
  agentWorkingTimeLabel: string;
  agentWorkingTimeMs: number;
  durationLabel: string;
  durationMs: number;
  leadTimeLabel: string;
  leadTimeMs: number;
  reviewRounds: number;
  ciRuns: number;
  ciFailures: number;
  firstPassCi: boolean;
  rework: ReworkBreakdown;
  retries: number;
  humanInterventions: number;
  escalations: number;
  memoryProposals: number;
  reviewerFindingsBySeverity: ReviewerFindingsBySeverity;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  branch: string;
  diffLabel: string;
  mergedAt: string | null;
  taskDetailRoute: string;
  steps: StepUsage[];
}

export interface UsageBreakdownRow {
  label: string;
  runs: number;
  tokensLabel: string;
  cost: number;
}

export interface RoutingPreviewModalTarget {
  kind: 'pr' | 'settings';
  title: string;
  routeOrUrl: string;
  externalUrl?: string;
  projectFilter: ProjectFilter;
}
