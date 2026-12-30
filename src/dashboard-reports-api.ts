import type { Pool } from 'pg';
import { mapWithConcurrency } from './db-pool';
import { pgAgentAssignmentStore } from './agent-assignment-store';
import {
  computeReportsSummary,
  projectRunReportSummary,
  REPORTS_STALE_THRESHOLD_MS,
  type DashboardReportsPayload,
  type DashboardRoleScorecardView,
  type DashboardRunReportSummary,
  type DashboardScorecardMatchedRun,
} from './dashboard-reports-contract';
import { pgRoleScorecardStore } from './role-scorecard-store';
import {
  buildCrossProjectReport,
  buildRunReport,
  type ReportOutcome,
  type RunEvidenceInput,
} from './task-pr-report';
import { pgTaskPrReportStore, type TaskPrReportStore } from './task-pr-report-store';

export interface ReadDashboardReportsOptions {
  pool: Pool;
  reportStore?: TaskPrReportStore;
  now: Date;
  project?: string;
  month?: string;
  outcome?: ReportOutcome;
  allowedProjects?: 'all' | Set<string>;
}

function projectKeyFromJira(jiraKey: string): string {
  return jiraKey.split('-', 1)[0];
}

function parseRunKey(runKey: string): { jiraKey: string; run: number; projectKey: string } | null {
  const index = runKey.lastIndexOf('#');
  if (index <= 0) return null;
  const jiraKey = runKey.slice(0, index);
  const run = Number(runKey.slice(index + 1));
  if (!Number.isInteger(run) || run < 1) return null;
  return { jiraKey, run, projectKey: projectKeyFromJira(jiraKey) };
}

function isoDate(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function readDashboardReports(options: ReadDashboardReportsOptions): Promise<DashboardReportsPayload> {
  const reportStore = options.reportStore ?? pgTaskPrReportStore(options.pool);
  const scorecardStore = pgRoleScorecardStore(options.pool);
  const assignmentStore = pgAgentAssignmentStore(options.pool);
  const selectedProject = options.project?.trim() ? options.project.trim() : null;
  const selectedOutcome = options.outcome ?? null;

  const [projectRows, allRunKeys, monthRows] = await Promise.all([
    options.pool.query<{ project_key: string }>('SELECT project_key FROM project_lifecycle ORDER BY project_key')
      .then((res) => res.rows.map((row) => row.project_key))
      .catch(() => [] as string[]),
    reportStore.listRunKeys({}),
    scorecardStore.listMonths().catch(() => []),
  ]);

  const allowed = options.allowedProjects ?? 'all';
  const isAllowed = (projectKey: string): boolean => allowed === 'all' || allowed.has(projectKey);

  const projects = [...new Set([
    ...projectRows,
    ...allRunKeys.map((key) => projectKeyFromJira(key.jiraKey)),
    ...(selectedProject ? [selectedProject] : []),
  ])].filter(isAllowed).sort();

  const authorizedRunKeys = allRunKeys.filter((key) => isAllowed(projectKeyFromJira(key.jiraKey)));
  const filteredRunKeys = selectedProject
    ? authorizedRunKeys.filter((key) => projectKeyFromJira(key.jiraKey) === selectedProject)
    : authorizedRunKeys;

  const evidences = await mapWithConcurrency(filteredRunKeys, 3, (key) => reportStore.readRunEvidence(key));
  const rawReports = evidences
    .filter((item): item is RunEvidenceInput => item !== null)
    .map(buildRunReport);

  const crossProject = buildCrossProjectReport(rawReports, {
    project: selectedProject,
    outcome: selectedOutcome,
  });

  const matchedReports = selectedOutcome
    ? rawReports.filter((report) => report.taskStatistics.outcome === selectedOutcome)
    : rawReports;

  const runs: DashboardRunReportSummary[] = matchedReports
    .map(projectRunReportSummary)
    .sort((left, right) => right.costMicros - left.costMicros || left.runKey.localeCompare(right.runKey));

  const runsByKey = new Map(runs.map((run) => [run.runKey, run]));

  const availableMonths = monthRows.map((row) => ({
    month: row.month,
    generatedAt: isoDate(row.generatedAt),
    proposalId: row.proposalId,
  }));

  const selectedMonth = options.month?.trim()
    ? options.month.trim()
    : (availableMonths[0]?.month ?? null);

  let scorecard: DashboardRoleScorecardView | null = null;
  if (selectedMonth) {
    const stored = await scorecardStore.readMonth(selectedMonth).catch(() => null);
    if (stored) {
      const proposal = stored.proposal;
      const submittedChange = proposal
        ? await assignmentStore.readChange(proposal.proposalId).catch(() => null)
        : null;

      const settingsHref = selectedProject
        ? `/dashboard/settings/agents?project=${encodeURIComponent(selectedProject)}`
        : '/dashboard/settings/agents';

      scorecard = {
        month: stored.month,
        period: stored.scorecard.period,
        generatedBy: stored.generatedBy,
        generatedAt: stored.generatedAt,
        totals: stored.scorecard.totals,
        rows: stored.scorecard.rows.map((row) => {
          const matchedRuns: DashboardScorecardMatchedRun[] = row.runs
            .map((runKey): DashboardScorecardMatchedRun | null => {
              const loaded = runsByKey.get(runKey);
              if (loaded) {
                return {
                  runKey: loaded.runKey,
                  jiraKey: loaded.jiraKey,
                  run: loaded.run,
                  projectKey: loaded.projectKey,
                  costMicros: loaded.costMicros,
                  prNumber: loaded.pullRequest?.number ?? null,
                  inCurrentFilter: true,
                };
              }
              const parsed = parseRunKey(runKey);
              if (!parsed || !isAllowed(parsed.projectKey)) return null;
              return {
                runKey,
                jiraKey: parsed.jiraKey,
                run: parsed.run,
                projectKey: parsed.projectKey,
                costMicros: 0,
                prNumber: null,
                inCurrentFilter: false,
              };
            })
            .filter((item): item is DashboardScorecardMatchedRun => item !== null)
            .sort((left, right) => Number(right.inCurrentFilter) - Number(left.inCurrentFilter)
              || right.costMicros - left.costMicros
              || left.runKey.localeCompare(right.runKey));

          const allowedRuns = row.runs.filter((runKey) => {
            const loaded = runsByKey.get(runKey);
            if (loaded) return isAllowed(loaded.projectKey);
            const parsed = parseRunKey(runKey);
            return parsed !== null && isAllowed(parsed.projectKey);
          });

          return {
            ...row,
            runs: allowedRuns,
            matchedRuns,
          };
        }),
        routingReview: stored.scorecard.routingReview,
        stage1Agreement: stored.scorecard.stage1Agreement,
        proposal: proposal
          ? {
              proposalId: proposal.proposalId,
              month: proposal.month,
              status: proposal.status,
              summary: proposal.summary,
              createdAt: proposal.createdAt,
              baselineVersionId: proposal.baselineVersionId,
              changes: proposal.changes,
              pullRequest: submittedChange?.pullRequest ?? null,
              settingsHref,
            }
          : null,
      };
    }
  }

  return {
    generatedAt: options.now.toISOString(),
    staleThresholdMs: REPORTS_STALE_THRESHOLD_MS,
    selectedProject,
    selectedMonth,
    selectedOutcome,
    projects,
    availableMonths,
    summary: computeReportsSummary(runs),
    runs,
    usageByRole: crossProject.groupings.byRole,
    usageByModel: crossProject.groupings.byModel,
    scorecard,
  };
}
