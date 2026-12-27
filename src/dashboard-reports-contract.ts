import type { AssignmentChangeStatus, PullRequestEvidence } from './agent-assignment-store';
import { fixtureNow } from './dashboard-ui-contract';
import type { DecisionPointAgreement, RoleRoutingReview, ScorecardRow } from './role-scorecard';
import type {
  FailureCategory,
  GroupingBucket,
  ReportOutcome,
  ReportRole,
  ReviewerFindingsBySeverity,
  RunReport,
  TokenTotals,
} from './task-pr-report';

export const REPORTS_STALE_THRESHOLD_MS = 5 * 60 * 1000;

export type DashboardReportsFixtureMode = 'reports' | 'empty' | 'stale';

export interface DashboardRunStepUsageSummary {
  stepNumber: number;
  step: string;
  role: ReportRole;
  model: string;
  provider: string;
  tier: string | null;
  effort: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensMeasured: boolean;
  costMicros: number;
}

export interface DashboardRunPullRequestEvidence {
  number: number;
  url: string;
  title: string;
  branch: string;
  mergedAt: string | null;
  filesChanged: number;
  linesAdded: number | null;
  linesDeleted: number | null;
}

export interface DashboardRunReportSummary {
  runKey: string;
  jiraKey: string;
  run: number;
  projectKey: string;
  outcome: ReportOutcome;
  risk: boolean;
  riskLabel: string | null;
  tier: string | null;
  model: string | null;
  effort: string | null;
  start: string | null;
  end: string | null;
  durationMs: number;
  leadTimeMs: number | null;
  agentWorkingTimeMs: number;
  humanWaitingTimeMs: number;
  reviewRounds: number;
  ciRuns: number;
  ciFailures: number;
  ciPassedFirstTime: boolean | null;
  rework: {
    totalRounds: number;
    ciCorrectionRounds: number;
    reviewCorrectionRounds: number;
    humanRejectionRounds: number;
  };
  tokens: TokenTotals;
  costMicros: number;
  retries: number;
  humanInterventions: number;
  memoryProposals: number;
  failureCategory: FailureCategory;
  pullRequest: DashboardRunPullRequestEvidence | null;
  reviewerFindingsBySeverity: ReviewerFindingsBySeverity;
  escalationsCount: number;
  stepUsage: DashboardRunStepUsageSummary[];
  taskDetailHref: string;
}

export interface DashboardScorecardMatchedRun {
  runKey: string;
  jiraKey: string;
  run: number;
  projectKey: string;
  costMicros: number;
  prNumber: number | null;
  inCurrentFilter: boolean;
}

export interface DashboardScorecardRowView extends ScorecardRow {
  matchedRuns: DashboardScorecardMatchedRun[];
}

export interface DashboardRoutingProposalView {
  proposalId: string;
  month: string;
  status: 'proposed' | AssignmentChangeStatus;
  summary: string;
  createdAt: string;
  baselineVersionId: string | null;
  changes: RoleRoutingReview[];
  pullRequest: PullRequestEvidence | null;
  settingsHref: string;
}

export interface DashboardRoleScorecardView {
  month: string;
  period: { start: string; end: string };
  generatedBy: string;
  generatedAt: string;
  totals: {
    runCount: number;
    mergedPullRequests: number;
    excludedSimulatedRuns: number;
  };
  rows: DashboardScorecardRowView[];
  routingReview: RoleRoutingReview[];
  stage1Agreement: DecisionPointAgreement[];
  proposal: DashboardRoutingProposalView | null;
}

export interface DashboardReportsMonthOption {
  month: string;
  generatedAt: string;
  proposalId: string | null;
}

export interface DashboardReportsSummary {
  totalRuns: number;
  mergedPrs: number;
  totalCostMicros: number;
  costPerMergedPrMicros: number | null;
  totalTokens: TokenTotals;
  totalHumanWaitingMs: number;
  averageHumanWaitingMs: number | null;
  averageReviewRounds: number | null;
  firstPassCi: {
    passed: number;
    measured: number;
    rate: number | null;
  };
}

export interface DashboardReportsPayload {
  generatedAt: string;
  staleThresholdMs: number;
  selectedProject: string | null;
  selectedMonth: string | null;
  selectedOutcome: ReportOutcome | null;
  projects: string[];
  availableMonths: DashboardReportsMonthOption[];
  summary: DashboardReportsSummary;
  runs: DashboardRunReportSummary[];
  usageByRole: GroupingBucket[];
  usageByModel: GroupingBucket[];
  scorecard: DashboardRoleScorecardView | null;
}

export const reportsFixtureModeCopy = {
  loading: {
    title: 'Loading run reports and role scorecards',
    body: 'Waiting for Fastify Task statistics, PR evidence, usage, and monthly role scorecards.',
  },
  empty: {
    title: 'No run reports or role scorecards yet',
    body: 'Completed Runs and generated monthly role scorecards will appear here for the selected project.',
  },
  error: {
    title: 'Run reports unavailable',
    body: 'The Fastify reporting API could not be reached. Retry after the local stack is healthy.',
  },
  stale: {
    title: 'Run reports snapshot may be stale',
    body: 'The latest reporting snapshot is older than the freshness threshold. Refresh to load current Run statistics and role scorecards.',
  },
} as const;

export function isReportsSnapshotStale(
  generatedAt: string,
  nowMs: number,
  thresholdMs: number = REPORTS_STALE_THRESHOLD_MS,
): boolean {
  const parsed = Date.parse(generatedAt);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed > thresholdMs;
}

export function formatReportUsd(costMicros: number | null | undefined): string {
  if (costMicros === null || costMicros === undefined || !Number.isFinite(costMicros)) return '—';
  const sign = costMicros < 0 ? '-' : '';
  const absMicros = Math.abs(costMicros);
  const dollars = absMicros / 1_000_000;
  if (absMicros > 0 && absMicros < 10_000) {
    const fixed = dollars.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return `${sign}$${fixed}`;
  }
  return `${sign}$${dollars.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatReportTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return '—';
  const abs = Math.abs(tokens);
  const sign = tokens < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    return `${sign}${Number((abs / 1_000_000).toFixed(2))}M`;
  }
  if (abs >= 1_000) {
    return `${sign}${Number((abs / 1_000).toFixed(1))}k`;
  }
  return `${sign}${Math.round(abs)}`;
}

export function formatReportDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return '—';
  const clamped = Math.max(0, Math.round(durationMs));
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatReportPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

export interface RunTimeSplit {
  agentPct: number;
  humanPct: number;
  otherPct: number;
  otherMs: number;
  otherLabel: string;
}

export function computeRunTimeSplit(
  run: Pick<DashboardRunReportSummary, 'leadTimeMs' | 'durationMs' | 'agentWorkingTimeMs' | 'humanWaitingTimeMs'>,
): RunTimeSplit {
  const totalMs = Math.max(0, run.leadTimeMs ?? 0, run.durationMs);
  if (totalMs <= 0) {
    return {
      agentPct: 0,
      humanPct: 0,
      otherPct: 0,
      otherMs: 0,
      otherLabel: formatReportDuration(0),
    };
  }
  const agentMs = Math.max(0, run.agentWorkingTimeMs);
  const humanMs = Math.max(0, run.humanWaitingTimeMs);
  const agentPctRaw = Math.min(100, (agentMs / totalMs) * 100);
  const humanPctRaw = Math.min(100 - agentPctRaw, (humanMs / totalMs) * 100);
  const otherMs = Math.max(0, totalMs - agentMs - humanMs);
  const otherPctRaw = Math.max(0, 100 - agentPctRaw - humanPctRaw);
  return {
    agentPct: Math.round(agentPctRaw * 10) / 10,
    humanPct: Math.round(humanPctRaw * 10) / 10,
    otherPct: Math.round(otherPctRaw * 10) / 10,
    otherMs,
    otherLabel: formatReportDuration(otherMs),
  };
}

export interface ScorecardSwapPair {
  primaryChange: RoleRoutingReview | null;
  currentRow: DashboardScorecardRowView | null;
  proposedRow: DashboardScorecardRowView | null;
  stableRows: DashboardScorecardRowView[];
  costDeltaPercent: number | null;
  ciDeltaPoints: number | null;
}

export function resolveScorecardSwapPair(scorecard: DashboardRoleScorecardView | null): ScorecardSwapPair {
  if (!scorecard) {
    return {
      primaryChange: null,
      currentRow: null,
      proposedRow: null,
      stableRows: [],
      costDeltaPercent: null,
      ciDeltaPoints: null,
    };
  }

  const candidateChanges = scorecard.proposal?.changes ?? scorecard.routingReview;
  const primaryChange = candidateChanges.find((change) => change.proposed !== null) ?? null;
  if (!primaryChange || !primaryChange.proposed) {
    return {
      primaryChange: null,
      currentRow: null,
      proposedRow: null,
      stableRows: [...scorecard.rows],
      costDeltaPercent: null,
      ciDeltaPoints: null,
    };
  }

  const matchesAssignment = (
    row: DashboardScorecardRowView,
    role: string,
    target: { agent: string; tier?: string; model: string },
    evidenceRow?: { role: string; tier: string; model: string; provider: string } | null,
  ) => {
    if (evidenceRow) {
      return row.role === evidenceRow.role
        && row.tier === evidenceRow.tier
        && row.model === evidenceRow.model
        && row.provider === evidenceRow.provider;
    }
    return row.role === role
      && row.model === target.model
      && (!target.tier || row.tier === target.tier);
  };

  const currentRow = scorecard.rows.find((row) =>
    matchesAssignment(row, primaryChange.role, primaryChange.current, primaryChange.evidence.current),
  ) ?? null;
  const proposedRow = scorecard.rows.find((row) =>
    matchesAssignment(row, primaryChange.role, primaryChange.proposed!, primaryChange.evidence.proposed),
  ) ?? null;
  const stableRows = scorecard.rows.filter((row) => row !== currentRow && row !== proposedRow);

  const costDeltaPercent =
    currentRow?.costPerMergedPrMicros && proposedRow?.costPerMergedPrMicros !== null && proposedRow?.costPerMergedPrMicros !== undefined
      ? Math.round(((proposedRow.costPerMergedPrMicros - currentRow.costPerMergedPrMicros) / currentRow.costPerMergedPrMicros) * 100)
      : null;

  const ciDeltaPoints =
    currentRow?.firstPassCi.rate !== null && currentRow?.firstPassCi.rate !== undefined
    && proposedRow?.firstPassCi.rate !== null && proposedRow?.firstPassCi.rate !== undefined
      ? Math.round((proposedRow.firstPassCi.rate - currentRow.firstPassCi.rate) * 100)
      : null;

  return {
    primaryChange,
    currentRow,
    proposedRow,
    stableRows,
    costDeltaPercent,
    ciDeltaPoints,
  };
}

export function computeUsageSharePercent(bucketCostMicros: number, totalCostMicros: number): number {
  if (!Number.isFinite(bucketCostMicros) || !Number.isFinite(totalCostMicros) || totalCostMicros <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round((bucketCostMicros / totalCostMicros) * 100)));
}

export interface CrossProjectTraceResolution {
  nextProject: string;
  nextRunKey: string;
  didResetFilter: boolean;
}

export function resolveCrossProjectTrace(
  selectedProject: string,
  matched: Pick<DashboardScorecardMatchedRun, 'runKey' | 'projectKey' | 'inCurrentFilter'>,
): CrossProjectTraceResolution {
  const normalizedProject = selectedProject.trim();
  const outOfScope = Boolean(normalizedProject) && (!matched.inCurrentFilter || matched.projectKey !== normalizedProject);
  return {
    nextProject: outOfScope ? '' : normalizedProject,
    nextRunKey: matched.runKey,
    didResetFilter: outOfScope,
  };
}

export function projectRunReportSummary(report: RunReport): DashboardRunReportSummary {
  const stats = report.taskStatistics;
  const pr = report.prReport;
  return {
    runKey: `${report.jiraKey}#${report.run}`,
    jiraKey: report.jiraKey,
    run: report.run,
    projectKey: report.project,
    outcome: stats.outcome,
    risk: stats.risk,
    riskLabel: stats.riskLabel,
    tier: stats.tier,
    model: stats.model,
    effort: stats.effort,
    start: stats.start,
    end: stats.end,
    durationMs: stats.durationMs,
    leadTimeMs: pr.leadTimeMs,
    agentWorkingTimeMs: pr.agentWorkingTimeMs,
    humanWaitingTimeMs: pr.humanWaitingTimeMs,
    reviewRounds: pr.reviewRounds,
    ciRuns: pr.ciRuns,
    ciFailures: pr.ciFailures,
    ciPassedFirstTime: stats.ciPassedFirstTime,
    rework: { ...pr.rework },
    tokens: { ...stats.tokens },
    costMicros: stats.costMicros,
    retries: stats.retries,
    humanInterventions: stats.humanInterventions,
    memoryProposals: stats.memoryProposals,
    failureCategory: stats.failureCategory,
    pullRequest: pr.pullRequest
      ? {
          number: pr.pullRequest.number,
          url: pr.pullRequest.url,
          title: pr.pullRequest.title,
          branch: pr.pullRequest.branch,
          mergedAt: pr.pullRequest.mergedAt,
          filesChanged: pr.filesChanged,
          linesAdded: pr.linesChanged.added,
          linesDeleted: pr.linesChanged.deleted,
        }
      : null,
    reviewerFindingsBySeverity: { ...pr.reviewerFindingsBySeverity },
    escalationsCount: pr.escalations.length,
    stepUsage: report.stepUsage.map((step) => ({
      stepNumber: step.stepNumber,
      step: step.step,
      role: step.role,
      model: step.model,
      provider: step.provider,
      tier: step.tier,
      effort: step.effort,
      durationMs: step.durationMs,
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      totalTokens: step.totalTokens,
      tokensMeasured: step.tokensMeasured,
      costMicros: step.costMicros,
    })),
    taskDetailHref: `/dashboard/tasks/${encodeURIComponent(report.jiraKey)}/${report.run}`,
  };
}

export function computeReportsSummary(runs: readonly DashboardRunReportSummary[]): DashboardReportsSummary {
  const totalRuns = runs.length;
  const mergedPrs = runs.filter((run) => run.outcome === 'merged' && run.pullRequest !== null).length;
  const totalCostMicros = runs.reduce((acc, run) => acc + run.costMicros, 0);
  const inputTokens = runs.reduce((acc, run) => acc + run.tokens.inputTokens, 0);
  const outputTokens = runs.reduce((acc, run) => acc + run.tokens.outputTokens, 0);
  const totalTokens = runs.reduce((acc, run) => acc + run.tokens.totalTokens, 0);
  const totalHumanWaitingMs = runs.reduce((acc, run) => acc + run.humanWaitingTimeMs, 0);
  const totalReviewRounds = runs.reduce((acc, run) => acc + run.reviewRounds, 0);
  const measuredCi = runs.filter((run) => run.ciPassedFirstTime !== null);
  const passedCi = measuredCi.filter((run) => run.ciPassedFirstTime === true).length;

  return {
    totalRuns,
    mergedPrs,
    totalCostMicros,
    costPerMergedPrMicros: mergedPrs > 0 ? Math.round(totalCostMicros / mergedPrs) : null,
    totalTokens: { inputTokens, outputTokens, totalTokens },
    totalHumanWaitingMs,
    averageHumanWaitingMs: totalRuns > 0 ? Math.round(totalHumanWaitingMs / totalRuns) : null,
    averageReviewRounds: totalRuns > 0 ? Number((totalReviewRounds / totalRuns).toFixed(2)) : null,
    firstPassCi: {
      passed: passedCi,
      measured: measuredCi.length,
      rate: measuredCi.length > 0 ? passedCi / measuredCi.length : null,
    },
  };
}

function buildUsageBuckets(
  runs: readonly DashboardRunReportSummary[],
  keyFor: (step: DashboardRunStepUsageSummary) => string,
): GroupingBucket[] {
  const map = new Map<string, { bucket: GroupingBucket; runKeys: Set<string> }>();
  for (const run of runs) {
    for (const step of run.stepUsage) {
      const key = keyFor(step);
      let entry = map.get(key);
      if (!entry) {
        entry = {
          runKeys: new Set(),
          bucket: {
            key,
            runCount: 0,
            stepCount: 0,
            durationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            costMicros: 0,
          },
        };
        map.set(key, entry);
      }
      entry.runKeys.add(run.runKey);
      entry.bucket.runCount = entry.runKeys.size;
      entry.bucket.stepCount += 1;
      entry.bucket.durationMs += step.durationMs;
      entry.bucket.inputTokens += step.inputTokens;
      entry.bucket.outputTokens += step.outputTokens;
      entry.bucket.totalTokens += step.totalTokens;
      entry.bucket.costMicros += step.costMicros;
    }
  }
  return [...map.values()]
    .map((entry) => entry.bucket)
    .sort((left, right) => right.costMicros - left.costMicros || left.key.localeCompare(right.key));
}

const syntheticRuns: DashboardRunReportSummary[] = [
  {
    runKey: 'BETA-42#2',
    jiraKey: 'BETA-42',
    run: 2,
    projectKey: 'BETA',
    outcome: 'merged',
    risk: true,
    riskLabel: 'high-risk',
    tier: 'top',
    model: 'Opus',
    effort: 'high',
    start: '2026-11-18T08:00:00.000Z',
    end: '2026-11-18T14:25:00.000Z',
    durationMs: 23_100_000,
    leadTimeMs: 24_600_000,
    agentWorkingTimeMs: 4_500_000,
    humanWaitingTimeMs: 12_600_000,
    reviewRounds: 3,
    ciRuns: 3,
    ciFailures: 1,
    ciPassedFirstTime: false,
    rework: {
      totalRounds: 3,
      ciCorrectionRounds: 1,
      reviewCorrectionRounds: 1,
      humanRejectionRounds: 1,
    },
    tokens: { inputTokens: 410_000, outputTokens: 135_000, totalTokens: 545_000 },
    costMicros: 9_800_000,
    retries: 2,
    humanInterventions: 2,
    memoryProposals: 1,
    failureCategory: null,
    pullRequest: {
      number: 73,
      url: 'https://github.example.test/acme/beta/pull/73',
      title: 'Harden payment retry serialization and dead-letter recovery',
      branch: 'pc-erwin/beta-42/run-2',
      mergedAt: '2026-11-18T14:20:00.000Z',
      filesChanged: 9,
      linesAdded: 342,
      linesDeleted: 88,
    },
    reviewerFindingsBySeverity: { critical: 0, major: 2, minor: 3, note: 1, total: 6 },
    escalationsCount: 1,
    stepUsage: [
      {
        stepNumber: 3,
        step: 'plan',
        role: 'planner',
        model: 'Sonnet',
        provider: 'claude-code',
        tier: 'mid',
        effort: 'medium',
        durationMs: 540_000,
        inputTokens: 65_000,
        outputTokens: 18_000,
        totalTokens: 83_000,
        tokensMeasured: true,
        costMicros: 1_100_000,
      },
      {
        stepNumber: 5,
        step: 'implement',
        role: 'implementer',
        model: 'Opus',
        provider: 'claude-code',
        tier: 'top',
        effort: 'high',
        durationMs: 2_820_000,
        inputTokens: 255_000,
        outputTokens: 89_000,
        totalTokens: 344_000,
        tokensMeasured: true,
        costMicros: 6_900_000,
      },
      {
        stepNumber: 7,
        step: 'independent-review',
        role: 'reviewer',
        model: 'Codex 5.4',
        provider: 'codex',
        tier: 'mid',
        effort: 'medium',
        durationMs: 1_140_000,
        inputTokens: 90_000,
        outputTokens: 28_000,
        totalTokens: 118_000,
        tokensMeasured: true,
        costMicros: 1_800_000,
      },
    ],
    taskDetailHref: '/dashboard/tasks/BETA-42/2',
  },
  {
    runKey: 'ALPHA-108#1',
    jiraKey: 'ALPHA-108',
    run: 1,
    projectKey: 'ALPHA',
    outcome: 'merged',
    risk: false,
    riskLabel: null,
    tier: 'mid',
    model: 'Sonnet',
    effort: 'medium',
    start: '2026-11-21T09:15:00.000Z',
    end: '2026-11-21T11:30:00.000Z',
    durationMs: 8_100_000,
    leadTimeMs: 8_400_000,
    agentWorkingTimeMs: 2_400_000,
    humanWaitingTimeMs: 3_600_000,
    reviewRounds: 1,
    ciRuns: 1,
    ciFailures: 0,
    ciPassedFirstTime: true,
    rework: {
      totalRounds: 0,
      ciCorrectionRounds: 0,
      reviewCorrectionRounds: 0,
      humanRejectionRounds: 0,
    },
    tokens: { inputTokens: 165_000, outputTokens: 52_000, totalTokens: 217_000 },
    costMicros: 3_400_000,
    retries: 0,
    humanInterventions: 1,
    memoryProposals: 1,
    failureCategory: null,
    pullRequest: {
      number: 114,
      url: 'https://github.example.test/acme/alpha/pull/114',
      title: 'Add webhook replay idempotency guard',
      branch: 'pc-erwin/alpha-108/run-1',
      mergedAt: '2026-11-21T11:25:00.000Z',
      filesChanged: 4,
      linesAdded: 128,
      linesDeleted: 14,
    },
    reviewerFindingsBySeverity: { critical: 0, major: 0, minor: 1, note: 2, total: 3 },
    escalationsCount: 0,
    stepUsage: [
      {
        stepNumber: 3,
        step: 'plan',
        role: 'planner',
        model: 'Sonnet',
        provider: 'claude-code',
        tier: 'mid',
        effort: 'medium',
        durationMs: 360_000,
        inputTokens: 42_000,
        outputTokens: 11_000,
        totalTokens: 53_000,
        tokensMeasured: true,
        costMicros: 650_000,
      },
      {
        stepNumber: 5,
        step: 'implement',
        role: 'implementer',
        model: 'Sonnet',
        provider: 'claude-code',
        tier: 'mid',
        effort: 'medium',
        durationMs: 1_380_000,
        inputTokens: 83_000,
        outputTokens: 29_000,
        totalTokens: 112_000,
        tokensMeasured: true,
        costMicros: 1_950_000,
      },
      {
        stepNumber: 7,
        step: 'independent-review',
        role: 'reviewer',
        model: 'Codex 5.4',
        provider: 'codex',
        tier: 'mid',
        effort: 'medium',
        durationMs: 660_000,
        inputTokens: 40_000,
        outputTokens: 12_000,
        totalTokens: 52_000,
        tokensMeasured: true,
        costMicros: 800_000,
      },
    ],
    taskDetailHref: '/dashboard/tasks/ALPHA-108/1',
  },
  {
    runKey: 'ALPHA-101#1',
    jiraKey: 'ALPHA-101',
    run: 1,
    projectKey: 'ALPHA',
    outcome: 'rejected',
    risk: true,
    riskLabel: 'security',
    tier: 'mid',
    model: 'Sonnet',
    effort: 'high',
    start: '2026-11-24T13:00:00.000Z',
    end: '2026-11-24T16:10:00.000Z',
    durationMs: 11_400_000,
    leadTimeMs: 12_000_000,
    agentWorkingTimeMs: 2_100_000,
    humanWaitingTimeMs: 6_300_000,
    reviewRounds: 2,
    ciRuns: 2,
    ciFailures: 1,
    ciPassedFirstTime: false,
    rework: {
      totalRounds: 2,
      ciCorrectionRounds: 1,
      reviewCorrectionRounds: 0,
      humanRejectionRounds: 1,
    },
    tokens: { inputTokens: 132_000, outputTokens: 41_000, totalTokens: 173_000 },
    costMicros: 2_650_000,
    retries: 1,
    humanInterventions: 2,
    memoryProposals: 0,
    failureCategory: 'human-rejection',
    pullRequest: {
      number: 119,
      url: 'https://github.example.test/acme/alpha/pull/119',
      title: 'Rotate webhook signing secret on schedule',
      branch: 'pc-erwin/alpha-101/run-1',
      mergedAt: null,
      filesChanged: 5,
      linesAdded: 96,
      linesDeleted: 22,
    },
    reviewerFindingsBySeverity: { critical: 0, major: 1, minor: 2, note: 0, total: 3 },
    escalationsCount: 1,
    stepUsage: [
      {
        stepNumber: 3,
        step: 'plan',
        role: 'planner',
        model: 'Sonnet',
        provider: 'claude-code',
        tier: 'mid',
        effort: 'medium',
        durationMs: 420_000,
        inputTokens: 38_000,
        outputTokens: 10_000,
        totalTokens: 48_000,
        tokensMeasured: true,
        costMicros: 550_000,
      },
      {
        stepNumber: 5,
        step: 'implement',
        role: 'implementer',
        model: 'Sonnet',
        provider: 'claude-code',
        tier: 'mid',
        effort: 'high',
        durationMs: 1_080_000,
        inputTokens: 64_000,
        outputTokens: 21_000,
        totalTokens: 85_000,
        tokensMeasured: true,
        costMicros: 1_450_000,
      },
      {
        stepNumber: 7,
        step: 'independent-review',
        role: 'reviewer',
        model: 'Codex 5.4',
        provider: 'codex',
        tier: 'mid',
        effort: 'medium',
        durationMs: 600_000,
        inputTokens: 30_000,
        outputTokens: 10_000,
        totalTokens: 40_000,
        tokensMeasured: true,
        costMicros: 650_000,
      },
    ],
    taskDetailHref: '/dashboard/tasks/ALPHA-101/1',
  },
];

function buildSyntheticScorecard(
  filteredRuns: readonly DashboardRunReportSummary[],
  selectedProject: string | null,
): DashboardRoleScorecardView {
  const byRunKey = new Map(syntheticRuns.map((run) => [run.runKey, run]));
  const filteredKeys = new Set(filteredRuns.map((run) => run.runKey));

  const mapMatchedRuns = (runKeys: string[]): DashboardScorecardMatchedRun[] => runKeys
    .map((runKey) => byRunKey.get(runKey))
    .filter((run): run is DashboardRunReportSummary => Boolean(run))
    .map((run) => ({
      runKey: run.runKey,
      jiraKey: run.jiraKey,
      run: run.run,
      projectKey: run.projectKey,
      costMicros: run.costMicros,
      prNumber: run.pullRequest?.number ?? null,
      inCurrentFilter: filteredKeys.has(run.runKey),
    }))
    .sort((left, right) => right.costMicros - left.costMicros);

  const implementerOpusRow: DashboardScorecardRowView = {
    role: 'implementer',
    tier: 'top',
    model: 'Opus',
    provider: 'claude-code',
    runs: ['BETA-42#2'],
    runCount: 6,
    mergedPullRequests: 5,
    costMicros: 34_500_000,
    costMeasuredRuns: 6,
    costPerMergedPrMicros: 6_900_000,
    firstPassCi: { passed: 4, measured: 6, rate: 4 / 6 },
    rework: { totalRounds: 9, averagePerRun: 1.5 },
    findingsBySeverity: { critical: 0, major: 5, minor: 8, note: 4, total: 17 },
    escalations: { total: 3, averagePerRun: 0.5 },
    modelEscalations: 1,
    matchedRuns: mapMatchedRuns(['BETA-42#2']),
  };

  const implementerSonnetRow: DashboardScorecardRowView = {
    role: 'implementer',
    tier: 'mid',
    model: 'Sonnet',
    provider: 'claude-code',
    runs: ['ALPHA-108#1', 'ALPHA-101#1'],
    runCount: 7,
    mergedPullRequests: 6,
    costMicros: 16_800_000,
    costMeasuredRuns: 7,
    costPerMergedPrMicros: 2_800_000,
    firstPassCi: { passed: 6, measured: 7, rate: 6 / 7 },
    rework: { totalRounds: 4, averagePerRun: 0.57 },
    findingsBySeverity: { critical: 0, major: 2, minor: 6, note: 5, total: 13 },
    escalations: { total: 1, averagePerRun: 0.14 },
    modelEscalations: 0,
    matchedRuns: mapMatchedRuns(['ALPHA-108#1', 'ALPHA-101#1']),
  };

  const plannerRow: DashboardScorecardRowView = {
    role: 'planner',
    tier: 'mid',
    model: 'Sonnet',
    provider: 'claude-code',
    runs: ['BETA-42#2', 'ALPHA-108#1', 'ALPHA-101#1'],
    runCount: 13,
    mergedPullRequests: 11,
    costMicros: 10_450_000,
    costMeasuredRuns: 13,
    costPerMergedPrMicros: 950_000,
    firstPassCi: { passed: 10, measured: 13, rate: 10 / 13 },
    rework: { totalRounds: 13, averagePerRun: 1.0 },
    findingsBySeverity: { critical: 0, major: 7, minor: 14, note: 9, total: 30 },
    escalations: { total: 4, averagePerRun: 0.31 },
    modelEscalations: 0,
    matchedRuns: mapMatchedRuns(['BETA-42#2', 'ALPHA-108#1', 'ALPHA-101#1']),
  };

  const reviewerRow: DashboardScorecardRowView = {
    role: 'reviewer',
    tier: 'mid',
    model: 'Codex 5.4',
    provider: 'codex',
    runs: ['BETA-42#2', 'ALPHA-108#1', 'ALPHA-101#1'],
    runCount: 13,
    mergedPullRequests: 11,
    costMicros: 13_200_000,
    costMeasuredRuns: 13,
    costPerMergedPrMicros: 1_200_000,
    firstPassCi: { passed: 10, measured: 13, rate: 10 / 13 },
    rework: { totalRounds: 13, averagePerRun: 1.0 },
    findingsBySeverity: { critical: 0, major: 7, minor: 14, note: 9, total: 30 },
    escalations: { total: 4, averagePerRun: 0.31 },
    modelEscalations: 0,
    matchedRuns: mapMatchedRuns(['BETA-42#2', 'ALPHA-108#1', 'ALPHA-101#1']),
  };

  const implementerChange: RoleRoutingReview = {
    role: 'implementer',
    status: 'change-recommended',
    current: { agent: 'claude-code', model: 'Opus', accountAlias: 'claude-team' },
    proposed: { agent: 'claude-code', model: 'Sonnet', accountAlias: 'claude-team' },
    reasons: ['Cost per merged PR is at least 10% lower without a quality regression.'],
    evidence: {
      current: implementerOpusRow,
      proposed: implementerSonnetRow,
    },
  };

  const plannerReview: RoleRoutingReview = {
    role: 'planner',
    status: 'keep-current',
    current: { agent: 'claude-code', model: 'Sonnet', accountAlias: 'claude-team' },
    proposed: null,
    reasons: ['No executable alternative shows a material improvement without a quality regression.'],
    evidence: { current: plannerRow, proposed: null },
  };

  const reviewerReview: RoleRoutingReview = {
    role: 'reviewer',
    status: 'keep-current',
    current: { agent: 'codex', model: 'Codex 5.4', accountAlias: 'codex-team' },
    proposed: null,
    reasons: ['Independent reviewer meets cost and quality targets; keep current assignment.'],
    evidence: { current: reviewerRow, proposed: null },
  };

  const settingsHref = selectedProject
    ? `/dashboard/settings/agents?project=${encodeURIComponent(selectedProject)}`
    : '/dashboard/settings/agents';

  return {
    month: '2026-11',
    period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' },
    generatedBy: 'monthly-scorecard-job',
    generatedAt: '2026-12-01T01:00:00.000Z',
    totals: {
      runCount: 13,
      mergedPullRequests: 11,
      excludedSimulatedRuns: 2,
    },
    rows: [implementerOpusRow, implementerSonnetRow, plannerRow, reviewerRow],
    routingReview: [plannerReview, implementerChange, reviewerReview],
    stage1Agreement: [
      {
        decisionPoint: 'tier-routing',
        status: 'measured',
        evaluators: [
          {
            evaluator: 'jev-shadow',
            evaluatorVersion: '0.1',
            compared: 12,
            agreed: 11,
            agreementRate: 11 / 12,
            meetsThreshold: true,
          },
        ],
      },
    ],
    proposal: {
      proposalId: '11111111-2222-4333-8444-555555555555',
      month: '2026-11',
      status: 'pending-approval',
      summary: 'Route default implementer to claude-code/Sonnet after 2026-11 scorecard showed 59% lower cost per merged PR with higher first-pass CI.',
      createdAt: '2026-12-01T01:05:00.000Z',
      baselineVersionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      changes: [implementerChange],
      pullRequest: {
        number: 204,
        url: 'https://github.example.test/acme/pc-erwin/pull/204',
        title: 'routing: switch default implementer from Opus to Sonnet (2026-11 scorecard)',
      },
      settingsHref,
    },
  };
}

export function fixtureRunReportsScorecards(
  mode: DashboardReportsFixtureMode = 'reports',
  project?: string,
  month?: string,
): DashboardReportsPayload {
  const selectedProject = project?.trim() ? project.trim() : null;
  const generatedAt = mode === 'stale'
    ? new Date(Date.parse(fixtureNow) - 18 * 60 * 1000).toISOString()
    : fixtureNow;

  if (mode === 'empty') {
    return {
      generatedAt,
      staleThresholdMs: REPORTS_STALE_THRESHOLD_MS,
      selectedProject,
      selectedMonth: month ?? null,
      selectedOutcome: null,
      projects: ['ALPHA', 'BETA'],
      availableMonths: [],
      summary: computeReportsSummary([]),
      runs: [],
      usageByRole: [],
      usageByModel: [],
      scorecard: null,
    };
  }

  const runs = (selectedProject
    ? syntheticRuns.filter((run) => run.projectKey === selectedProject)
    : syntheticRuns
  ).slice().sort((left, right) => right.costMicros - left.costMicros || left.runKey.localeCompare(right.runKey));

  const scorecard = buildSyntheticScorecard(runs, selectedProject);

  return {
    generatedAt,
    staleThresholdMs: REPORTS_STALE_THRESHOLD_MS,
    selectedProject,
    selectedMonth: month ?? scorecard.month,
    selectedOutcome: null,
    projects: ['ALPHA', 'BETA'],
    availableMonths: [
      {
        month: scorecard.month,
        generatedAt: scorecard.generatedAt,
        proposalId: scorecard.proposal?.proposalId ?? null,
      },
    ],
    summary: computeReportsSummary(runs),
    runs,
    usageByRole: buildUsageBuckets(runs, (step) => step.role),
    usageByModel: buildUsageBuckets(runs, (step) => `${step.provider}/${step.model}`),
    scorecard,
  };
}
