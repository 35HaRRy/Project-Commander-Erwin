import { TASK_STATUSES, type TaskStatus } from './dashboard-baseline';
import { fixtureNow, type DashboardQueueItem } from './dashboard-ui-contract';

export const OVERDUE_DECISION_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const HEALTH_STALE_THRESHOLD_MS = 5 * 60 * 1000;

export const ACTIVE_WIP_STATUSES: readonly TaskStatus[] = [
  'In Progress',
  'Awaiting Human',
  'Waiting',
  'Blocked',
];

export type DeliveryOutcomeKind = 'merged' | 'rejected' | 'failed' | 'cancelled' | 'in-progress';
export type StalledRunReason = 'delayed-heartbeat' | 'heartbeat-timeout' | 'elapsed-timeout';

export interface DashboardRateMetric {
  numerator: number;
  denominator: number;
  rate: number | null;
}

export interface DashboardDeliveryRates {
  firstPassCi: DashboardRateMetric;
  merge: DashboardRateMetric;
  escalation: DashboardRateMetric;
}

export interface DashboardTaskCounts {
  totalTasks: number;
  totalRuns: number;
  activeWip: number;
  byStatus: Record<TaskStatus, number>;
}

export interface DashboardHealthDecisionItem extends DashboardQueueItem {
  overdue: boolean;
  taskHref: string;
}

export interface DashboardStalledRun {
  incidentId: string;
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  step: string;
  activityId: string;
  activityType: string;
  reason: StalledRunReason;
  heartbeatAgeMs: number;
  elapsedMs: number;
  firstDetectedAt: string;
  lastEvaluatedAt: string;
  alertCount: number;
  detail: string;
  taskHref: string;
}

export interface DashboardDeliveryOutcomeRow {
  jiraKey: string;
  run: number;
  projectKey: string;
  status: TaskStatus;
  outcome: DeliveryOutcomeKind;
  currentStep: string | null;
  ciPassedFirstTime: boolean | null;
  ciRuns: number;
  ciFailures: number;
  reviewRounds: number;
  escalationCount: number;
  humanInterventions: number;
  pullRequestNumber: number | null;
  pullRequestTitle: string | null;
  updatedAt: string | null;
  taskHref: string;
}

export interface DashboardProjectSummary {
  projectKey: string;
  repository: string | null;
  lifecycleStatus: string | null;
  intakeEnabled: boolean | null;
  totalTasks: number;
  activeWip: number;
  waitingDecisions: number;
  overdueDecisions: number;
  stalledRuns: number;
  deliveryRates: DashboardDeliveryRates;
}

export interface DashboardProjectHealth {
  generatedAt: string;
  overdueThresholdMs: number;
  staleThresholdMs: number;
  selectedProject: string | null;
  projects: string[];
  projectSummaries: DashboardProjectSummary[];
  taskCounts: DashboardTaskCounts;
  waitingDecisions: DashboardHealthDecisionItem[];
  stalledRuns: DashboardStalledRun[];
  deliveryRates: DashboardDeliveryRates;
  deliveryOutcomes: DashboardDeliveryOutcomeRow[];
}

export function taskDetailHref(jiraKey: string, run: number): string {
  return `/dashboard/tasks/${encodeURIComponent(jiraKey)}/${run}`;
}

export function emptyStatusCounts(): Record<TaskStatus, number> {
  return Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>;
}

export function computeTaskCounts(
  rows: readonly Pick<DashboardDeliveryOutcomeRow, 'jiraKey' | 'run' | 'status'>[],
): DashboardTaskCounts {
  const latestByTask = new Map<string, Pick<DashboardDeliveryOutcomeRow, 'jiraKey' | 'run' | 'status'>>();
  for (const row of rows) {
    const existing = latestByTask.get(row.jiraKey);
    if (!existing || row.run > existing.run) {
      latestByTask.set(row.jiraKey, row);
    }
  }
  const byStatus = emptyStatusCounts();
  let activeWip = 0;
  for (const row of latestByTask.values()) {
    if (row.status in byStatus) {
      byStatus[row.status] += 1;
    }
    if (ACTIVE_WIP_STATUSES.includes(row.status)) {
      activeWip += 1;
    }
  }
  return {
    totalTasks: latestByTask.size,
    totalRuns: rows.length,
    activeWip,
    byStatus,
  };
}

function makeRate(numerator: number, denominator: number): DashboardRateMetric {
  return {
    numerator,
    denominator,
    rate: denominator > 0 ? numerator / denominator : null,
  };
}

export function computeDeliveryRates(
  rows: readonly Pick<DashboardDeliveryOutcomeRow, 'ciPassedFirstTime' | 'outcome' | 'escalationCount'>[],
): DashboardDeliveryRates {
  let ciEvaluated = 0;
  let ciFirstPass = 0;
  let completedRuns = 0;
  let mergedRuns = 0;
  let escalatedRuns = 0;

  for (const row of rows) {
    if (row.ciPassedFirstTime !== null) {
      ciEvaluated += 1;
      if (row.ciPassedFirstTime) ciFirstPass += 1;
    }
    if (row.outcome !== 'in-progress') {
      completedRuns += 1;
      if (row.outcome === 'merged') mergedRuns += 1;
    }
    if (row.escalationCount > 0) {
      escalatedRuns += 1;
    }
  }

  return {
    firstPassCi: makeRate(ciFirstPass, ciEvaluated),
    merge: makeRate(mergedRuns, completedRuns),
    escalation: makeRate(escalatedRuns, rows.length),
  };
}

export function formatRatePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

export function isHealthSnapshotStale(
  generatedAt: string,
  nowMs: number = Date.now(),
  thresholdMs: number = HEALTH_STALE_THRESHOLD_MS,
): boolean {
  const parsed = Date.parse(generatedAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed >= thresholdMs;
}

export function stalledReasonLabel(reason: StalledRunReason): string {
  if (reason === 'delayed-heartbeat') return 'Delayed heartbeat';
  if (reason === 'heartbeat-timeout') return 'Heartbeat timeout';
  return 'Step elapsed timeout';
}

export type HealthViewTab = 'overview' | 'attention' | 'projects' | 'runs';
export type HealthAttentionSubTab = 'all' | 'decisions' | 'stalls';
export type HealthProjectsSubTab = 'cards' | 'compare';
export type HealthRunsSubTab = 'all' | 'wip' | 'attention' | 'completed';
export type HealthRunsSortKey = 'updated' | 'jiraKey' | 'escalations' | 'status';

export interface HealthVerdict {
  tone: 'danger' | 'warning' | 'success';
  label: string;
  headline: string;
  detail: string;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function computeHealthVerdict(
  data: Pick<DashboardProjectHealth, 'waitingDecisions' | 'stalledRuns'>,
): HealthVerdict {
  const overdueCount = data.waitingDecisions.filter((item) => item.overdue).length;
  const stalledCount = data.stalledRuns.length;

  if (overdueCount > 0 && stalledCount > 0) {
    const urgentTotal = overdueCount + stalledCount;
    return {
      tone: 'danger',
      label: 'Attention required',
      headline: `${pluralize(urgentTotal, 'urgent item')} need review`,
      detail: `${pluralize(overdueCount, 'overdue decision')} and ${pluralize(stalledCount, 'stalled workflow')} are blocking smooth delivery.`,
    };
  }
  if (overdueCount > 0) {
    return {
      tone: 'danger',
      label: 'Attention required',
      headline: `${pluralize(overdueCount, 'overdue human decision')}`,
      detail: `All active orchestration workflows are healthy, while ${overdueCount === 1 ? 'one approval has' : `${overdueCount} approvals have`} passed the 24h threshold.`,
    };
  }
  if (stalledCount > 0) {
    return {
      tone: 'warning',
      label: 'Watch closely',
      headline: `${pluralize(stalledCount, 'stalled workflow')} detected`,
      detail: 'All pending decisions remain within SLA. Inspect the delayed heartbeat incident to unblock implementation.',
    };
  }
  return {
    tone: 'success',
    label: 'All clear',
    headline: 'Delivery flow is healthy',
    detail: 'No overdue decisions or stalled workflows are reported in the active project scope.',
  };
}

function matchesRunsSubTab(row: DashboardDeliveryOutcomeRow, subTab: HealthRunsSubTab): boolean {
  if (subTab === 'wip') return ACTIVE_WIP_STATUSES.includes(row.status);
  if (subTab === 'attention') {
    return row.status === 'Blocked' || row.status === 'Failed' || row.status === 'Awaiting Human';
  }
  if (subTab === 'completed') return row.outcome !== 'in-progress';
  return true;
}

export function computeHealthRunsSubTabCounts(
  rows: readonly DashboardDeliveryOutcomeRow[],
): Record<HealthRunsSubTab, number> {
  return {
    all: rows.length,
    wip: filterDeliveryOutcomes(rows, { subTab: 'wip', statusFilter: 'ALL', query: '', latestRunOnly: true }).length,
    attention: rows.filter((row) => matchesRunsSubTab(row, 'attention')).length,
    completed: rows.filter((row) => matchesRunsSubTab(row, 'completed')).length,
  };
}

export function filterDeliveryOutcomes(
  rows: readonly DashboardDeliveryOutcomeRow[],
  options: {
    subTab: HealthRunsSubTab;
    statusFilter: TaskStatus | 'ALL';
    query: string;
    latestRunOnly?: boolean;
  },
): DashboardDeliveryOutcomeRow[] {
  let source = rows;
  if (options.latestRunOnly || options.subTab === 'wip') {
    const latestByTask = new Map<string, DashboardDeliveryOutcomeRow>();
    for (const row of rows) {
      const existing = latestByTask.get(row.jiraKey);
      if (!existing || row.run > existing.run) {
        latestByTask.set(row.jiraKey, row);
      }
    }
    source = [...latestByTask.values()];
  }
  const normalizedQuery = options.query.trim().toLowerCase();
  return source.filter((row) => {
    if (!matchesRunsSubTab(row, options.subTab)) return false;
    if (options.statusFilter !== 'ALL' && row.status !== options.statusFilter) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      row.jiraKey,
      `run ${row.run}`,
      row.projectKey,
      row.status,
      row.currentStep ?? '',
      row.outcome,
      row.pullRequestNumber ? `#${row.pullRequestNumber}` : '',
      row.pullRequestTitle ?? '',
      row.ciPassedFirstTime === true ? 'first pass' : row.ciPassedFirstTime === false ? 'retried' : '',
    ].join(' ').toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function sortDeliveryOutcomes(
  rows: readonly DashboardDeliveryOutcomeRow[],
  sortKey: HealthRunsSortKey,
): DashboardDeliveryOutcomeRow[] {
  const copy = [...rows];
  if (sortKey === 'jiraKey') {
    return copy.sort((a, b) => a.jiraKey.localeCompare(b.jiraKey) || b.run - a.run);
  }
  if (sortKey === 'escalations') {
    return copy.sort(
      (a, b) => b.escalationCount - a.escalationCount || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
    );
  }
  if (sortKey === 'status') {
    return copy.sort((a, b) => a.status.localeCompare(b.status) || a.jiraKey.localeCompare(b.jiraKey));
  }
  return copy.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

export const healthFixtureModeCopy = {
  loading: {
    title: 'Loading project health',
    body: 'Waiting for Fastify project health, waiting decisions, stalled Runs and delivery outcomes.',
  },
  empty: {
    title: 'No project activity yet',
    body: 'No Tasks, waiting decisions, stalled Runs or delivery outcomes match the selected project.',
  },
  error: {
    title: 'Project health unavailable',
    body: 'The Fastify API could not be reached for project health data. Retry after the local stack is healthy.',
  },
  stale: {
    title: 'Project health snapshot may be stale',
    body: 'This overview is older than the freshness threshold. Refresh to fetch current Task counts, waiting decisions and stalled Runs.',
  },
} as const;

const planSha = 'a5'.repeat(32);
const headSha = '0123456789abcdef0123456789abcdef01234567';

const fixtureDecisions: readonly DashboardHealthDecisionItem[] = [
  {
    kind: 'pr',
    jiraKey: 'BETA-42',
    run: 2,
    projectKey: 'BETA',
    workflowId: 'lead/BETA-42/2',
    executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49',
    gate: 'pr-approval',
    revision: headSha,
    decisionRound: 1,
    reason: 'Reviewed PR #73 (Reviewed implementation) at 0123456 passed CI and independent review. Approve merge readiness or reject it with a reason.',
    evidenceUrl: '/runs/BETA-42/2/pr-approval',
    requestedAt: '2026-12-15T09:30:00.000Z',
    waitingMs: (26 * 60 + 30) * 60 * 1000,
    actions: ['approve', 'reject'],
    title: 'Reviewed implementation',
    overdue: true,
    taskHref: taskDetailHref('BETA-42', 2),
  },
  {
    kind: 'plan',
    jiraKey: 'ALPHA-101',
    run: 1,
    projectKey: 'ALPHA',
    workflowId: 'lead/ALPHA-101/1',
    executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
    gate: 'plan-approval',
    revision: planSha,
    decisionRound: 1,
    reason: 'Risk-labelled Task plan a5a5a5a5a5a5 is ready. Approval is required before implementation.',
    evidenceUrl: '/runs/ALPHA-101/1/plan',
    requestedAt: '2026-12-16T10:30:00.000Z',
    waitingMs: 90 * 60 * 1000,
    actions: ['approve', 'reject'],
    title: 'Task plan a5a5a5a5a5a5',
    overdue: false,
    taskHref: taskDetailHref('ALPHA-101', 1),
  },
];

const fixtureStalledRuns: readonly DashboardStalledRun[] = [
  {
    incidentId: 'inc-alpha-108-1',
    jiraKey: 'ALPHA-108',
    run: 1,
    projectKey: 'ALPHA',
    workflowId: 'lead/ALPHA-108/1',
    step: 'implement',
    activityId: 'implement-1',
    activityType: 'runImplementation',
    reason: 'delayed-heartbeat',
    heartbeatAgeMs: 12 * 60 * 1000,
    elapsedMs: 42 * 60 * 1000,
    firstDetectedAt: '2026-12-16T11:48:00.000Z',
    lastEvaluatedAt: fixtureNow,
    alertCount: 2,
    detail: 'No activity heartbeat received for 12m during isolated sandbox test execution.',
    taskHref: taskDetailHref('ALPHA-108', 1),
  },
];

const fixtureDeliveryRows: readonly DashboardDeliveryOutcomeRow[] = [
  {
    jiraKey: 'BETA-42',
    run: 2,
    projectKey: 'BETA',
    status: 'Awaiting Human',
    outcome: 'in-progress',
    currentStep: 'human-approval',
    ciPassedFirstTime: true,
    ciRuns: 1,
    ciFailures: 0,
    reviewRounds: 1,
    escalationCount: 0,
    humanInterventions: 0,
    pullRequestNumber: 73,
    pullRequestTitle: 'Reviewed implementation',
    updatedAt: '2026-12-16T09:30:00.000Z',
    taskHref: taskDetailHref('BETA-42', 2),
  },
  {
    jiraKey: 'ALPHA-108',
    run: 1,
    projectKey: 'ALPHA',
    status: 'In Progress',
    outcome: 'in-progress',
    currentStep: 'implement',
    ciPassedFirstTime: null,
    ciRuns: 0,
    ciFailures: 0,
    reviewRounds: 0,
    escalationCount: 0,
    humanInterventions: 0,
    pullRequestNumber: null,
    pullRequestTitle: null,
    updatedAt: '2026-12-16T11:48:00.000Z',
    taskHref: taskDetailHref('ALPHA-108', 1),
  },
  {
    jiraKey: 'ALPHA-101',
    run: 1,
    projectKey: 'ALPHA',
    status: 'Awaiting Human',
    outcome: 'in-progress',
    currentStep: 'plan',
    ciPassedFirstTime: null,
    ciRuns: 0,
    ciFailures: 0,
    reviewRounds: 0,
    escalationCount: 0,
    humanInterventions: 0,
    pullRequestNumber: null,
    pullRequestTitle: null,
    updatedAt: '2026-12-16T10:30:00.000Z',
    taskHref: taskDetailHref('ALPHA-101', 1),
  },
  {
    jiraKey: 'BETA-40',
    run: 1,
    projectKey: 'BETA',
    status: 'Blocked',
    outcome: 'in-progress',
    currentStep: 'verification',
    ciPassedFirstTime: false,
    ciRuns: 3,
    ciFailures: 3,
    reviewRounds: 0,
    escalationCount: 1,
    humanInterventions: 0,
    pullRequestNumber: 72,
    pullRequestTitle: 'Retry policy adjustments',
    updatedAt: '2026-12-16T08:15:00.000Z',
    taskHref: taskDetailHref('BETA-40', 1),
  },
  {
    jiraKey: 'BETA-39',
    run: 1,
    projectKey: 'BETA',
    status: 'Done',
    outcome: 'merged',
    currentStep: 'close',
    ciPassedFirstTime: null,
    ciRuns: 0,
    ciFailures: 0,
    reviewRounds: 1,
    escalationCount: 0,
    humanInterventions: 1,
    pullRequestNumber: 71,
    pullRequestTitle: 'Add webhook signature check',
    updatedAt: '2026-12-15T18:20:00.000Z',
    taskHref: taskDetailHref('BETA-39', 1),
  },
  {
    jiraKey: 'ALPHA-95',
    run: 1,
    projectKey: 'ALPHA',
    status: 'Done',
    outcome: 'merged',
    currentStep: 'close',
    ciPassedFirstTime: false,
    ciRuns: 2,
    ciFailures: 1,
    reviewRounds: 2,
    escalationCount: 1,
    humanInterventions: 1,
    pullRequestNumber: 68,
    pullRequestTitle: 'Isolate queue projection queries',
    updatedAt: '2026-12-15T15:05:00.000Z',
    taskHref: taskDetailHref('ALPHA-95', 1),
  },
  {
    jiraKey: 'ALPHA-99',
    run: 1,
    projectKey: 'ALPHA',
    status: 'Failed',
    outcome: 'failed',
    currentStep: 'verification',
    ciPassedFirstTime: false,
    ciRuns: 3,
    ciFailures: 3,
    reviewRounds: 1,
    escalationCount: 1,
    humanInterventions: 0,
    pullRequestNumber: 70,
    pullRequestTitle: 'Migration lock timeout repro',
    updatedAt: '2026-12-15T12:40:00.000Z',
    taskHref: taskDetailHref('ALPHA-99', 1),
  },
];

const fixtureProjectMeta: Record<string, { repository: string; lifecycleStatus: string; intakeEnabled: boolean }> = {
  ALPHA: { repository: 'acme/alpha-service', lifecycleStatus: 'ready', intakeEnabled: true },
  BETA: { repository: 'acme/beta-platform', lifecycleStatus: 'ready', intakeEnabled: true },
};

export function buildProjectSummaries(input: {
  projects: readonly string[];
  projectMeta?: ReadonlyMap<string, { repository: string | null; lifecycleStatus: string | null; intakeEnabled: boolean | null }>;
  rows: readonly DashboardDeliveryOutcomeRow[];
  waitingDecisions: readonly DashboardHealthDecisionItem[];
  stalledRuns: readonly DashboardStalledRun[];
}): DashboardProjectSummary[] {
  return input.projects.map((projectKey) => {
    const meta = input.projectMeta?.get(projectKey);
    const projectRows = input.rows.filter((row) => row.projectKey === projectKey);
    const counts = computeTaskCounts(projectRows);
    const projectDecisions = input.waitingDecisions.filter((item) => item.projectKey === projectKey);
    const projectStalled = input.stalledRuns.filter((item) => item.projectKey === projectKey);
    return {
      projectKey,
      repository: meta?.repository ?? null,
      lifecycleStatus: meta?.lifecycleStatus ?? null,
      intakeEnabled: meta?.intakeEnabled ?? null,
      totalTasks: counts.totalTasks,
      activeWip: counts.activeWip,
      waitingDecisions: projectDecisions.length,
      overdueDecisions: projectDecisions.filter((item) => item.overdue).length,
      stalledRuns: projectStalled.length,
      deliveryRates: computeDeliveryRates(projectRows),
    };
  });
}

export function fixtureProjectHealth(
  mode: 'health' | 'empty' | 'stale' = 'health',
  project?: string,
): DashboardProjectHealth {
  const generatedAt = mode === 'stale' ? '2026-12-16T11:42:00.000Z' : fixtureNow;
  const projects = ['ALPHA', 'BETA'];
  const selectedProject = project && project.trim() ? project.trim() : null;

  if (mode === 'empty') {
    return {
      generatedAt,
      overdueThresholdMs: OVERDUE_DECISION_THRESHOLD_MS,
      staleThresholdMs: HEALTH_STALE_THRESHOLD_MS,
      selectedProject,
      projects,
      projectSummaries: buildProjectSummaries({
        projects,
        projectMeta: new Map(Object.entries(fixtureProjectMeta)),
        rows: [],
        waitingDecisions: [],
        stalledRuns: [],
      }),
      taskCounts: computeTaskCounts([]),
      waitingDecisions: [],
      stalledRuns: [],
      deliveryRates: computeDeliveryRates([]),
      deliveryOutcomes: [],
    };
  }

  const allRows = [...fixtureDeliveryRows];
  const allDecisions = [...fixtureDecisions];
  const allStalled = [...fixtureStalledRuns];
  const filteredRows = selectedProject ? allRows.filter((row) => row.projectKey === selectedProject) : allRows;
  const filteredDecisions = selectedProject ? allDecisions.filter((item) => item.projectKey === selectedProject) : allDecisions;
  const filteredStalled = selectedProject ? allStalled.filter((item) => item.projectKey === selectedProject) : allStalled;

  return {
    generatedAt,
    overdueThresholdMs: OVERDUE_DECISION_THRESHOLD_MS,
    staleThresholdMs: HEALTH_STALE_THRESHOLD_MS,
    selectedProject,
    projects,
    projectSummaries: buildProjectSummaries({
      projects,
      projectMeta: new Map(Object.entries(fixtureProjectMeta)),
      rows: allRows,
      waitingDecisions: allDecisions,
      stalledRuns: allStalled,
    }),
    taskCounts: computeTaskCounts(filteredRows),
    waitingDecisions: filteredDecisions,
    stalledRuns: filteredStalled,
    deliveryRates: computeDeliveryRates(filteredRows),
    deliveryOutcomes: filteredRows,
  };
}
