import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { TaskStatus } from './dashboard-baseline';
import { readDashboardBudgets } from './dashboard-budgets-api';
import { readDashboardReports } from './dashboard-reports-api';
import { monthPattern } from './role-scorecard';
import {
  buildProjectSummaries,
  computeDeliveryRates,
  computeTaskCounts,
  HEALTH_STALE_THRESHOLD_MS,
  OVERDUE_DECISION_THRESHOLD_MS,
  taskDetailHref,
  type DashboardDeliveryOutcomeRow,
  type DashboardHealthDecisionItem,
  type DashboardProjectHealth,
  type DashboardStalledRun,
} from './dashboard-health-contract';
import { readTimeline } from './events';
import { decisionActions, type DecisionReply, type DecisionResult } from './human-decision';
import { pgImplementationStore } from './implementation-store';
import { pgIndependentReviewStore } from './independent-review-store';
import { pgTaskPlanStore } from './planner-store';
import type { PrApprovalRoundRecord } from './pr-approval';
import { pgPrApprovalStore } from './pr-approval-store';
import { ProviderCapacityInputError, weeklyPaceDecisions, type WeeklyPaceDecision } from './provider-capacity';
import { pgProviderCapacityStore } from './provider-capacity-store';
import type { StuckWorkStore } from './stuck-work-monitor';
import { pgStuckWorkStore } from './stuck-work-store';
import { buildRunReport, type ReportOutcome, type RunEvidenceInput } from './task-pr-report';
import { pgTaskPrReportStore, type TaskPrReportStore } from './task-pr-report-store';
import { pgTriageStore } from './triage-store';
import { pgVerificationStore } from './verification-store';

export interface DashboardQueueItem {
  kind: 'plan' | 'pr' | 'budget';
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  executionId: string;
  gate: 'plan-approval' | 'pr-approval' | 'task-budget';
  revision: string;
  decisionRound: number;
  reason: string;
  evidenceUrl: string;
  requestedAt: string;
  waitingMs: number;
  actions: ['approve', 'reject'];
  title: string;
}

export interface DashboardQueueResponse {
  generatedAt: string;
  projects: string[];
  items: DashboardQueueItem[];
}

interface DashboardApiOptions {
  pool: Pool;
  submitDecision: (reply: DecisionReply) => Promise<DecisionResult>;
  supervisor?: string;
  decisionToken?: string;
  now?: () => Date;
  reportStore?: TaskPrReportStore;
  stuckWorkStore?: Pick<StuckWorkStore, 'listActive'>;
}

interface ProjectMetaRow {
  project_key: string;
  repository: string | null;
  lifecycle_status: string | null;
  intake_enabled: boolean | null;
}

interface PlanQueueRow {
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  plan_sha256: string;
  created_at: Date | string;
  triage_outcome: unknown;
}

interface PrQueueRow {
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  current_round: number;
  pull_request: {
    number?: number;
    url?: string;
    title?: string;
    branch?: string;
  };
  rounds: PrApprovalRoundRecord[];
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function projectKey(jiraKey: string): string {
  return jiraKey.split('-', 1)[0];
}

function requiresPlanApproval(outcome: unknown): boolean {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return false;
  const risk = (outcome as { risk?: unknown }).risk;
  if (!risk || typeof risk !== 'object' || Array.isArray(risk)) return false;
  return (risk as { requiresPlanApproval?: unknown }).requiresPlanApproval === true;
}

function planQueueItem(row: PlanQueueRow, now: Date): DashboardQueueItem | null {
  if (!requiresPlanApproval(row.triage_outcome)) return null;
  const requestedAt = iso(row.created_at);
  return {
    kind: 'plan',
    jiraKey: row.jira_key,
    run: row.run,
    projectKey: projectKey(row.jira_key),
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    gate: 'plan-approval',
    revision: row.plan_sha256,
    decisionRound: 1,
    reason: `Risk-labelled Task plan ${row.plan_sha256.slice(0, 12)} is ready. Approval is required before implementation.`,
    evidenceUrl: `/runs/${encodeURIComponent(row.jira_key)}/${row.run}/plan`,
    requestedAt,
    waitingMs: Math.max(0, now.getTime() - Date.parse(requestedAt)),
    actions: ['approve', 'reject'],
    title: `Task plan ${row.plan_sha256.slice(0, 12)}`,
  };
}

function prQueueItem(row: PrQueueRow, now: Date): DashboardQueueItem | null {
  const round = row.rounds.find((candidate) => candidate.round === row.current_round && candidate.status === 'awaiting-decision');
  if (!round) return null;
  const requestedAt = iso(round.requestedAt);
  const number = row.pull_request.number ?? round.evidence.pullRequest.number;
  const title = row.pull_request.title ?? round.evidence.pullRequest.title;
  return {
    kind: 'pr',
    jiraKey: row.jira_key,
    run: row.run,
    projectKey: projectKey(row.jira_key),
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    gate: 'pr-approval',
    revision: round.revision,
    decisionRound: round.round,
    reason: `Reviewed PR #${number} (${title}) at ${round.revision.slice(0, 7)} passed CI and independent review. Approve merge readiness or reject it with a reason.`.slice(0, 500),
    evidenceUrl: `/runs/${encodeURIComponent(row.jira_key)}/${row.run}/pr-approval`,
    requestedAt,
    waitingMs: Math.max(0, now.getTime() - Date.parse(requestedAt)),
    actions: ['approve', 'reject'],
    title,
  };
}

async function readDashboardQueue(pool: Pool, now: Date): Promise<DashboardQueueResponse> {
  const [planRows, prRows] = await Promise.all([
    pool.query<PlanQueueRow>(
      `SELECT tp.jira_key, tp.run, tp.workflow_id, tp.execution_id, tp.plan_sha256, tp.created_at,
              td.outcome AS triage_outcome
       FROM task_plans tp
       JOIN triage_decisions td
         ON td.jira_key = tp.jira_key AND td.run = tp.run AND td.decision_point = 'triage'
       JOIN lead_events started
         ON started.jira_key = tp.jira_key AND started.run = tp.run
        AND started.execution_id = tp.execution_id AND started.step = 'plan' AND started.outcome = 'started'
       LEFT JOIN lead_events finished
         ON finished.jira_key = tp.jira_key AND finished.run = tp.run
        AND finished.execution_id = tp.execution_id AND finished.step = 'plan' AND finished.outcome <> 'started'
       LEFT JOIN human_decisions hd
         ON hd.execution_id = tp.execution_id AND hd.gate = 'plan-approval'
        AND hd.revision = tp.plan_sha256 AND hd.decision_round = 1
       WHERE finished.jira_key IS NULL AND hd.execution_id IS NULL
       ORDER BY tp.created_at ASC`,
    ),
    pool.query<PrQueueRow>(
      `SELECT jira_key, run, workflow_id, execution_id, current_round, pull_request, rounds
       FROM pr_approval_runs
       CROSS JOIN LATERAL (
         SELECT round_data.value
         FROM jsonb_array_elements(pr_approval_runs.rounds) AS round_data(value)
         WHERE (round_data.value->>'round')::integer = pr_approval_runs.current_round
       ) AS current_round
       WHERE status = 'awaiting-decision'
         AND NOT EXISTS (
           SELECT 1
           FROM human_decisions hd
           WHERE hd.execution_id = pr_approval_runs.execution_id
             AND hd.gate = 'pr-approval'
             AND hd.revision = current_round.value->>'revision'
             AND hd.decision_round = (current_round.value->>'round')::integer
         )
         AND NOT EXISTS (
           SELECT 1
           FROM lead_events_with_archive terminal
           WHERE terminal.jira_key = pr_approval_runs.jira_key
             AND terminal.run = pr_approval_runs.run
             AND terminal.execution_id = pr_approval_runs.execution_id
             AND terminal.outcome <> 'started'
             AND terminal.occurred_at >= (current_round.value->>'requestedAt')::timestamptz
         )
       ORDER BY updated_at ASC`,
    ),
  ]);
  const items = [
    ...planRows.rows.map((row) => planQueueItem(row, now)),
    ...prRows.rows.map((row) => prQueueItem(row, now)),
  ].filter((item): item is DashboardQueueItem => item !== null)
    .sort((left, right) => Date.parse(left.requestedAt) - Date.parse(right.requestedAt));
  return {
    generatedAt: now.toISOString(),
    projects: [...new Set(items.map((item) => item.projectKey))].sort(),
    items,
  };
}

interface TaskBudgetDecisionRequestRow {
  jira_key: string;
  run: number;
  execution_id: string;
  gate: string;
  revision: string;
  decision_round: number;
  requested_at: Date | string;
}

async function readPendingTaskBudgetDecision(
  pool: Pool,
  key: { jiraKey: string; run: number },
  now: Date,
): Promise<DashboardQueueItem | null> {
  const result = await pool.query<TaskBudgetDecisionRequestRow>(
    `SELECT hdr.jira_key, hdr.run, hdr.execution_id, hdr.gate, hdr.revision, hdr.decision_round, hdr.requested_at
       FROM human_decision_requests hdr
      WHERE hdr.jira_key = $1
        AND hdr.run = $2
        AND hdr.gate = 'task-budget'
        AND NOT EXISTS (
          SELECT 1
            FROM human_decisions hd
           WHERE hd.execution_id = hdr.execution_id
             AND hd.gate = hdr.gate
             AND hd.revision = hdr.revision
             AND hd.decision_round = hdr.decision_round
        )
        AND NOT EXISTS (
          SELECT 1
            FROM lead_events_with_archive terminal
           WHERE terminal.jira_key = hdr.jira_key
             AND terminal.run = hdr.run
             AND terminal.execution_id = hdr.execution_id
             AND terminal.outcome IN ('failed', 'rejected', 'cancelled', 'succeeded')
             AND terminal.occurred_at >= hdr.requested_at
        )
      ORDER BY hdr.requested_at DESC
      LIMIT 1`,
    [key.jiraKey, key.run],
  );
  const row = result.rows[0];
  if (!row) return null;
  const requestedAt = new Date(row.requested_at).toISOString();
  const parts = row.revision.split('-');
  const increaseMicros = parts.length >= 2 ? Number(parts[1]) : Number.NaN;
  const formattedIncrease = Number.isFinite(increaseMicros) && increaseMicros > 0
    ? (increaseMicros % 10_000 === 0
      ? `$${(increaseMicros / 1_000_000).toFixed(2)}`
      : `$${(increaseMicros / 1_000_000).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`)
    : null;
  const increaseText = formattedIncrease ? ` (+${formattedIncrease})` : '';
  return {
    kind: 'budget',
    jiraKey: row.jira_key,
    run: Number(row.run),
    projectKey: projectKey(row.jira_key),
    workflowId: `lead/${row.jira_key}/${row.run}`,
    executionId: row.execution_id,
    gate: 'task-budget',
    revision: row.revision,
    decisionRound: Number(row.decision_round),
    reason: `Task budget limit reached; approve the requested increase${increaseText} or refuse it.`,
    evidenceUrl: `/dashboard/budgets?project=${encodeURIComponent(projectKey(row.jira_key))}`,
    requestedAt,
    waitingMs: Math.max(0, now.getTime() - Date.parse(requestedAt)),
    actions: ['approve', 'reject'],
    title: `Task budget increase approval${increaseText}`,
  };
}

function latestTimelineStatus(
  timeline: readonly { stepNumber: number; step: string; outcome: string }[],
): { status: TaskStatus; currentStep: string | null } {
  const ordered = [...timeline].sort((left, right) => left.stepNumber - right.stepNumber);
  const started = [...ordered].reverse().find((event) => event.outcome === 'started'
    && !ordered.some((candidate) => candidate.stepNumber === event.stepNumber && candidate.outcome !== 'started'));
  if (started) return { status: 'In Progress', currentStep: started.step };
  const terminal = [...ordered].reverse().find((event) => event.outcome !== 'started');
  if (!terminal) return { status: 'Ready', currentStep: null };
  if (terminal.step === 'close' && terminal.outcome === 'succeeded') return { status: 'Done', currentStep: terminal.step };
  if (terminal.outcome === 'cancelled') return { status: 'Cancelled', currentStep: terminal.step };
  if (terminal.outcome === 'failed' || terminal.outcome === 'rejected') return { status: 'Failed', currentStep: terminal.step };
  return { status: 'In Progress', currentStep: terminal.step };
}

const QUEUE_TRACKED_GATES = new Set(['plan-approval', 'pr-approval']);

function unansweredHumanDecision(evidence: RunEvidenceInput): { gate: string } | null {
  if (!evidence.humanDecisionRequests.length) return null;
  const answered = new Set(
    evidence.humanDecisions.map((decision) => `${decision.gate}:${decision.revision}:${decision.decisionRound}`),
  );
  const latestByGate = new Map<string, RunEvidenceInput['humanDecisionRequests'][number]>();
  for (const request of evidence.humanDecisionRequests) {
    if (QUEUE_TRACKED_GATES.has(request.gate)) continue;
    const prev = latestByGate.get(request.gate);
    if (!prev) {
      latestByGate.set(request.gate, request);
      continue;
    }
    const prevTs = Date.parse(prev.requestedAt);
    const nextTs = Date.parse(request.requestedAt);
    if (nextTs > prevTs || (nextTs === prevTs && request.decisionRound >= prev.decisionRound)) {
      latestByGate.set(request.gate, request);
    }
  }
  for (const request of latestByGate.values()) {
    if (!answered.has(`${request.gate}:${request.revision}:${request.decisionRound}`)) {
      return { gate: request.gate };
    }
  }
  return null;
}

function resolveCanonicalRunStatus(
  evidence: RunEvidenceInput,
  pendingDecision: DashboardQueueItem | null,
): { status: TaskStatus; currentStep: string | null } {
  const baseStatus = latestTimelineStatus(evidence.leadEvents);
  if (pendingDecision) {
    return {
      status: 'Awaiting Human',
      currentStep: pendingDecision.kind === 'pr' ? 'human-approval' : 'plan',
    };
  }
  const doneOrCancelled = baseStatus.status === 'Done' || baseStatus.status === 'Cancelled';
  const openHumanRequest = !doneOrCancelled && baseStatus.status !== 'Failed'
    ? unansweredHumanDecision(evidence)
    : null;
  if (openHumanRequest) {
    return {
      status: 'Awaiting Human',
      currentStep: baseStatus.currentStep ?? openHumanRequest.gate,
    };
  }
  const blocked = evidence.verification?.status === 'blocked' || evidence.independentReview?.status === 'blocked';
  const waiting = !blocked && verificationIsWaiting(evidence.verification);
  const status: TaskStatus = doneOrCancelled
    ? baseStatus.status
    : blocked
      ? 'Blocked'
      : baseStatus.status === 'Failed'
        ? 'Failed'
        : waiting
          ? 'Waiting'
          : baseStatus.status;
  return { status, currentStep: baseStatus.currentStep };
}

async function readProjectMetadata(
  pool: Pool,
): Promise<Map<string, { repository: string | null; lifecycleStatus: string | null; intakeEnabled: boolean | null }>> {
  const map = new Map<string, { repository: string | null; lifecycleStatus: string | null; intakeEnabled: boolean | null }>();
  const { rows } = await pool.query<ProjectMetaRow>(
    'SELECT project_key, repository, lifecycle_status, intake_enabled FROM project_lifecycle ORDER BY project_key ASC',
  );
  for (const row of rows) {
    if (typeof row.project_key === 'string' && row.project_key) {
      map.set(row.project_key, {
        repository: row.repository ?? null,
        lifecycleStatus: row.lifecycle_status ?? null,
        intakeEnabled: typeof row.intake_enabled === 'boolean' ? row.intake_enabled : null,
      });
    }
  }
  return map;
}

interface QueuedTaskRow {
  jira_key: string;
  run: number;
  project_key: string;
  ready_at: Date | string;
}

async function readQueuedSchedulerTasks(pool: Pool): Promise<QueuedTaskRow[]> {
  const { rows } = await pool.query<QueuedTaskRow>(
    `SELECT jira_key, run, project_key, ready_at
       FROM task_scheduler_tasks
      WHERE status IN ('queued', 'leased')
      ORDER BY ready_at ASC, jira_key ASC, run ASC`,
  );
  return rows;
}

async function readDashboardHealth(
  options: {
    pool: Pool;
    reportStore: TaskPrReportStore;
    stuckWorkStore: Pick<StuckWorkStore, 'listActive'>;
    now: Date;
    project?: string;
  },
): Promise<DashboardProjectHealth> {
  const [projectMeta, queuedTasks, queue, activeIncidents, runKeys] = await Promise.all([
    readProjectMetadata(options.pool),
    readQueuedSchedulerTasks(options.pool),
    readDashboardQueue(options.pool, options.now),
    options.stuckWorkStore.listActive(200, 0),
    options.reportStore.listRunKeys({}),
  ]);

  const evidences = await Promise.all(runKeys.map((key) => options.reportStore.readRunEvidence(key)));
  const pendingByRun = new Map(queue.items.map((item) => [`${item.jiraKey}#${item.run}`, item]));

  const allDecisions: DashboardHealthDecisionItem[] = queue.items
    .map((item) => ({
      ...item,
      overdue: item.waitingMs >= OVERDUE_DECISION_THRESHOLD_MS,
      taskHref: taskDetailHref(item.jiraKey, item.run),
    }))
    .sort((left, right) => right.waitingMs - left.waitingMs);

  const allStalledRuns: DashboardStalledRun[] = activeIncidents
    .map((incident) => ({
      incidentId: incident.incidentId,
      jiraKey: incident.jiraKey,
      run: incident.run,
      projectKey: projectKey(incident.jiraKey),
      workflowId: incident.workflowId,
      step: incident.step,
      activityId: incident.activityId,
      activityType: incident.activityType,
      reason: incident.reason,
      heartbeatAgeMs: incident.heartbeatAgeMs,
      elapsedMs: incident.elapsedMs,
      firstDetectedAt: incident.firstDetectedAt,
      lastEvaluatedAt: incident.lastEvaluatedAt,
      alertCount: incident.alertCount,
      detail: incident.detail,
      taskHref: taskDetailHref(incident.jiraKey, incident.run),
    }))
    .sort((left, right) => right.elapsedMs - left.elapsedMs);

  const recordedRunIds = new Set(evidences
    .filter((evidence): evidence is RunEvidenceInput => evidence !== null)
    .map((evidence) => `${evidence.jiraKey}#${evidence.run}`));

  const queuedReadyRows: DashboardDeliveryOutcomeRow[] = queuedTasks
    .filter((row) => !recordedRunIds.has(`${row.jira_key}#${row.run}`))
    .map((row) => ({
      jiraKey: row.jira_key,
      run: Number(row.run),
      projectKey: row.project_key,
      status: 'Ready',
      outcome: 'in-progress',
      currentStep: 'scheduler-queue',
      ciPassedFirstTime: null,
      ciRuns: 0,
      ciFailures: 0,
      reviewRounds: 0,
      escalationCount: 0,
      humanInterventions: 0,
      pullRequestNumber: null,
      pullRequestTitle: null,
      updatedAt: iso(row.ready_at),
      taskHref: taskDetailHref(row.jira_key, Number(row.run)),
    }));

  const allDeliveryOutcomes: DashboardDeliveryOutcomeRow[] = [
    ...evidences
    .filter((evidence): evidence is RunEvidenceInput => evidence !== null)
    .map((evidence) => {
      const report = buildRunReport(evidence);
      const pending = pendingByRun.get(`${evidence.jiraKey}#${evidence.run}`) ?? null;
      const { status, currentStep } = resolveCanonicalRunStatus(evidence, pending);
      const lastEventAt = evidence.leadEvents.length
        ? evidence.leadEvents
          .map((event) => event.occurredAt)
          .sort((left, right) => Date.parse(right) - Date.parse(left))[0]
        : null;
      const updatedAt = report.taskStatistics.end ?? lastEventAt ?? report.taskStatistics.start;
      return {
        jiraKey: evidence.jiraKey,
        run: evidence.run,
        projectKey: report.project,
        status,
        outcome: report.taskStatistics.outcome,
        currentStep,
        ciPassedFirstTime: report.taskStatistics.ciPassedFirstTime,
        ciRuns: report.prReport.ciRuns,
        ciFailures: report.prReport.ciFailures,
        reviewRounds: report.taskStatistics.reviewRounds,
        escalationCount: report.prReport.escalations.length,
        humanInterventions: report.taskStatistics.humanInterventions,
        pullRequestNumber: report.prReport.pullRequest?.number ?? null,
        pullRequestTitle: report.prReport.pullRequest?.title ?? null,
        updatedAt,
        taskHref: taskDetailHref(evidence.jiraKey, evidence.run),
      };
    }),
    ...queuedReadyRows,
  ].sort((left, right) => {
      const leftTs = left.updatedAt ? Date.parse(left.updatedAt) : 0;
      const rightTs = right.updatedAt ? Date.parse(right.updatedAt) : 0;
      if (rightTs !== leftTs) return rightTs - leftTs;
      if (left.jiraKey !== right.jiraKey) return left.jiraKey.localeCompare(right.jiraKey);
      return right.run - left.run;
    });

  const projects = [...new Set([
    ...projectMeta.keys(),
    ...allDecisions.map((item) => item.projectKey),
    ...allStalledRuns.map((item) => item.projectKey),
    ...allDeliveryOutcomes.map((item) => item.projectKey),
  ])].sort();

  const selectedProject = options.project ?? null;
  const filteredRows = selectedProject
    ? allDeliveryOutcomes.filter((row) => row.projectKey === selectedProject)
    : allDeliveryOutcomes;
  const filteredDecisions = selectedProject
    ? allDecisions.filter((item) => item.projectKey === selectedProject)
    : allDecisions;
  const filteredStalled = selectedProject
    ? allStalledRuns.filter((item) => item.projectKey === selectedProject)
    : allStalledRuns;

  return {
    generatedAt: options.now.toISOString(),
    overdueThresholdMs: OVERDUE_DECISION_THRESHOLD_MS,
    staleThresholdMs: HEALTH_STALE_THRESHOLD_MS,
    selectedProject,
    projects,
    projectSummaries: buildProjectSummaries({
      projects,
      projectMeta,
      rows: allDeliveryOutcomes,
      waitingDecisions: allDecisions,
      stalledRuns: allStalledRuns,
    }),
    taskCounts: computeTaskCounts(filteredRows),
    waitingDecisions: filteredDecisions,
    stalledRuns: filteredStalled,
    deliveryRates: computeDeliveryRates(filteredRows),
    deliveryOutcomes: filteredRows,
  };
}


function verificationIsWaiting(verification: {
  status: string;
  currentRound: number;
  rounds: Array<{ round: number; assessment?: { status?: string } | null }>;
} | null): boolean {
  if (!verification || verification.status !== 'in-progress') return false;
  const round = verification.rounds.findLast((candidate) => candidate.round === verification.currentRound)
    ?? verification.rounds.at(-1);
  return round?.assessment?.status === 'retry';
}


function tokenMatches(provided: string | string[] | undefined, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function loopbackHostname(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '::1'].includes(hostname.replace(/^\[|\]$/g, '').toLowerCase());
}

function loopbackUrlHost(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return loopbackHostname(new URL(`http://${value}`).hostname);
  } catch {
    return false;
  }
}

function loopbackOrigin(value: string | undefined): boolean {
  if (!value) return true;
  try {
    return loopbackHostname(new URL(value).hostname);
  } catch {
    return false;
  }
}

function validDashboardBrowserSource(request: FastifyRequest): boolean {
  return loopbackUrlHost(request.headers.host) && loopbackOrigin(request.headers.origin);
}

export async function registerDashboardApi(app: FastifyInstance, options: DashboardApiOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  const reportStore = options.reportStore ?? pgTaskPrReportStore(options.pool);
  const stuckWorkStore = options.stuckWorkStore ?? pgStuckWorkStore(options.pool);
  const runParamsSchema = {
    type: 'object',
    properties: {
      jiraKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' },
      run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' },
    },
  };

  app.get('/api/dashboard/config', async (request, reply) => {
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard data must be read from the local dashboard origin' });
    }
    return { supervisor: options.supervisor ?? null, decisionToken: options.decisionToken ?? null };
  });

  app.get<{ Querystring: { project?: string } }>('/api/dashboard/queue', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { project: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,19}$' } },
      },
    },
  }, async (request, reply) => {
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard data must be read from the local dashboard origin' });
    }
    const queue = await readDashboardQueue(options.pool, now());
    const project = request.query.project;
    return project ? { ...queue, items: queue.items.filter((item) => item.projectKey === project) } : queue;
  });

  app.get<{ Querystring: { project?: string } }>('/api/dashboard/health', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { project: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,39}$' } },
      },
    },
  }, async (request, reply) => {
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard data must be read from the local dashboard origin' });
    }
    return readDashboardHealth({
      pool: options.pool,
      reportStore,
      stuckWorkStore,
      now: now(),
      project: request.query.project,
    });
  });

  app.get<{ Querystring: { project?: string; month?: string; outcome?: ReportOutcome } }>('/api/dashboard/reports', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          project: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,39}$' },
          month: { type: 'string', pattern: monthPattern },
          outcome: { type: 'string', enum: ['merged', 'rejected', 'failed', 'cancelled', 'in-progress'] },
        },
      },
    },
  }, async (request, reply) => {
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard data must be read from the local dashboard origin' });
    }
    return readDashboardReports({
      pool: options.pool,
      reportStore,
      now: now(),
      project: request.query.project,
      month: request.query.month,
      outcome: request.query.outcome,
    });
  });

  app.get<{ Querystring: { project?: string } }>('/api/dashboard/budgets', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { project: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,39}$' } },
      },
    },
  }, async (request, reply) => {
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard data must be read from the local dashboard origin' });
    }
    const currentNow = now();
    const queue = await readDashboardQueue(options.pool, currentNow);
    return readDashboardBudgets({
      pool: options.pool,
      now: currentNow,
      project: request.query.project,
      queueItems: queue.items,
    });
  });

  app.post<{
    Body: { provider: string; decision: WeeklyPaceDecision; actor: string; reason?: string };
  }>('/api/dashboard/budgets/pace-decision', {
    schema: {
      body: {
        type: 'object',
        required: ['provider', 'decision', 'actor'],
        additionalProperties: false,
        properties: {
          provider: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-z0-9][a-z0-9:_-]*$' },
          decision: { type: 'string', enum: [...weeklyPaceDecisions] },
          actor: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
          reason: { type: 'string', maxLength: 500 },
        },
      },
    },
  }, async (request, reply) => {
    if (options.decisionToken && !tokenMatches(request.headers['x-dashboard-token'], options.decisionToken)) {
      return reply.code(403).send({ message: 'The dashboard credential is missing or incorrect' });
    }
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard decisions must come from the local dashboard origin' });
    }
    try {
      const currentNow = now();
      const policyRows = await options.pool.query<{ pace_status: string; weekly_reset_at: Date | string }>(
        'SELECT pace_status, weekly_reset_at FROM provider_capacity_policies WHERE provider = $1',
        [request.body.provider],
      );
      const current = policyRows.rows[0];
      if (!current) {
        return reply.code(404).send({ message: `Provider capacity policy not found for ${request.body.provider}` });
      }
      if (current.pace_status !== 'awaiting-decision' || currentNow.getTime() >= new Date(current.weekly_reset_at).getTime()) {
        return reply.code(409).send({
          message: 'Weekly pace decision is no longer pending (weekly window already reset or already decided). Refresh to view current status.',
        });
      }
      const result = await pgProviderCapacityStore(options.pool).recordPaceDecision({
        provider: request.body.provider,
        decision: request.body.decision,
        actor: request.body.actor.trim(),
        ...(request.body.reason?.trim() ? { reason: request.body.reason.trim() } : {}),
        now: currentNow.toISOString(),
      });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/api/dashboard/tasks/:jiraKey/:run', {
    schema: { params: runParamsSchema },
  }, async (request, reply) => {
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard data must be read from the local dashboard origin' });
    }
    const runNumber = Number(request.params.run);
    if (runNumber > 2_147_483_647) {
      return reply.code(400).send({ message: 'Run number exceeds the supported integer range' });
    }
    const key = { jiraKey: request.params.jiraKey, run: runNumber };
    const currentNow = now();
    const [timeline, plan, triage, implementation, verification, independentReview, prApproval, queue, pendingBudget] = await Promise.all([
      readTimeline(options.pool, key),
      pgTaskPlanStore(options.pool).readPlan(key),
      pgTriageStore(options.pool).readRunTriage(key),
      pgImplementationStore(options.pool).read(key),
      pgVerificationStore(options.pool).read(key),
      pgIndependentReviewStore(options.pool).read(key),
      pgPrApprovalStore(options.pool).read(key),
      readDashboardQueue(options.pool, currentNow),
      readPendingTaskBudgetDecision(options.pool, key, currentNow),
    ]);
    if (!timeline.length && !plan && !prApproval && !pendingBudget) {
      return reply.code(404).send({ message: 'No dashboard Task detail found for this Run' });
    }
    const pendingDecision = queue.items.find((item) => item.jiraKey === key.jiraKey && item.run === key.run)
      ?? pendingBudget
      ?? null;
    const baseStatus = latestTimelineStatus(timeline);
    const terminalBase = ['Done', 'Cancelled', 'Failed'].includes(baseStatus.status);
    const blocked = verification?.status === 'blocked' || independentReview?.status === 'blocked';
    const waiting = !blocked && verificationIsWaiting(verification);
    const lifecycleStatus = terminalBase ? baseStatus.status
      : blocked ? 'Blocked'
      : waiting ? 'Waiting'
      : baseStatus.status;
    const firstIdentity = plan ?? prApproval ?? timeline[0] ?? pendingBudget;
    return {
      jiraKey: key.jiraKey,
      run: key.run,
      projectKey: projectKey(key.jiraKey),
      workflowId: firstIdentity && 'workflowId' in firstIdentity ? firstIdentity.workflowId : null,
      executionId: firstIdentity && 'executionId' in firstIdentity ? firstIdentity.executionId : null,
      status: pendingDecision ? 'Awaiting Human' : lifecycleStatus,
      currentStep: pendingDecision?.kind === 'pr'
        ? 'human-approval'
        : pendingDecision?.kind === 'plan'
          ? 'plan'
          : pendingDecision?.kind === 'budget'
            ? (baseStatus.currentStep ?? 'budget-approval')
            : baseStatus.currentStep,
      generatedAt: currentNow.toISOString(),
      pendingDecision,
      timeline,
      plan,
      triage,
      implementation,
      verification,
      independentReview,
      prApproval,
    };
  });

  app.post<{ Body: DecisionReply }>('/api/dashboard/decisions', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run', 'executionId', 'gate', 'revision', 'actor', 'action'],
        additionalProperties: false,
        properties: {
          jiraKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' },
          run: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          executionId: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
          gate: { type: 'string', minLength: 1, maxLength: 100 },
          revision: { type: 'string', minLength: 1, maxLength: 500 },
          decisionRound: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          actor: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
          action: { type: 'string', enum: decisionActions },
          reason: { type: 'string', maxLength: 2000 },
        },
      },
    },
  }, async (request, reply) => {
    if (options.decisionToken && !tokenMatches(request.headers['x-dashboard-token'], options.decisionToken)) {
      return reply.code(403).send({ message: 'The dashboard credential is missing or incorrect' });
    }
    if (!validDashboardBrowserSource(request)) {
      return reply.code(403).send({ message: 'Dashboard decisions must come from the local dashboard origin' });
    }
    const reason = request.body.reason?.trim();
    if ((request.body.action === 'reject' || request.body.action === 'grill') && !reason) {
      return reply.code(400).send({ message: `${request.body.action} requires a reason` });
    }
    if (reason && request.body.action !== 'grill' && reason.length > 500) {
      return reply.code(400).send({ message: 'Decision reason must be 500 characters or fewer' });
    }
    const decisionReply: DecisionReply = {
      ...request.body,
      actor: request.body.actor.trim(),
      decisionRound: request.body.decisionRound ?? 1,
      ...(reason ? { reason } : {}),
    };
    const result = await options.submitDecision(decisionReply);
    if (result.status === 'unauthorized') return reply.code(403).send(result);
    return result;
  });
}
