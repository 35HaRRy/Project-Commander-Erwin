import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { readTimeline } from './events';
import { decisionActions, type DecisionReply, type DecisionResult } from './human-decision';
import { pgImplementationStore } from './implementation-store';
import { pgIndependentReviewStore } from './independent-review-store';
import { pgTaskPlanStore } from './planner-store';
import type { PrApprovalRoundRecord } from './pr-approval';
import { pgPrApprovalStore } from './pr-approval-store';
import { pgTriageStore } from './triage-store';
import { pgVerificationStore } from './verification-store';

export interface DashboardQueueItem {
  kind: 'plan' | 'pr';
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  executionId: string;
  gate: 'plan-approval' | 'pr-approval';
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

function latestTimelineStatus(timeline: Awaited<ReturnType<typeof readTimeline>>): { status: string; currentStep: string | null } {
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


function verificationIsWaiting(verification: {
  status: string;
  currentRound: number;
  rounds: Array<{ round: number; assessment?: { status?: string } }>;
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
    const [timeline, plan, triage, implementation, verification, independentReview, prApproval, queue] = await Promise.all([
      readTimeline(options.pool, key),
      pgTaskPlanStore(options.pool).readPlan(key),
      pgTriageStore(options.pool).readRunTriage(key),
      pgImplementationStore(options.pool).read(key),
      pgVerificationStore(options.pool).read(key),
      pgIndependentReviewStore(options.pool).read(key),
      pgPrApprovalStore(options.pool).read(key),
      readDashboardQueue(options.pool, now()),
    ]);
    if (!timeline.length && !plan && !prApproval) {
      return reply.code(404).send({ message: 'No dashboard Task detail found for this Run' });
    }
    const pendingDecision = queue.items.find((item) => item.jiraKey === key.jiraKey && item.run === key.run) ?? null;
    const baseStatus = latestTimelineStatus(timeline);
    const terminalBase = ['Done', 'Cancelled', 'Failed'].includes(baseStatus.status);
    const blocked = verification?.status === 'blocked' || independentReview?.status === 'blocked';
    const waiting = !blocked && verificationIsWaiting(verification);
    const lifecycleStatus = terminalBase ? baseStatus.status
      : blocked ? 'Blocked'
      : waiting ? 'Waiting'
      : baseStatus.status;
    const firstIdentity = plan ?? prApproval ?? timeline[0];
    return {
      jiraKey: key.jiraKey,
      run: key.run,
      projectKey: projectKey(key.jiraKey),
      workflowId: firstIdentity && 'workflowId' in firstIdentity ? firstIdentity.workflowId : null,
      executionId: firstIdentity && 'executionId' in firstIdentity ? firstIdentity.executionId : null,
      status: pendingDecision ? 'Awaiting Human' : lifecycleStatus,
      currentStep: pendingDecision?.kind === 'pr' ? 'human-approval' : pendingDecision?.kind === 'plan' ? 'plan' : baseStatus.currentStep,
      generatedAt: now().toISOString(),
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
