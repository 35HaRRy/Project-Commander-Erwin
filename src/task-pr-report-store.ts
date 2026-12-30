import type { Pool, QueryResultRow } from 'pg';
import type { RunKey } from './contracts';
import {
  projectKeyFromJiraKey,
  type BudgetDecisionEvidence,
  type BudgetReservationEvidence,
  type CancellationEvidence,
  type HumanDecisionEvidence,
  type HumanDecisionRequestEvidence,
  type ImplementationEvidence,
  type IndependentReviewEvidence,
  type LeadEventEvidence,
  type MemoryProposalEvidence,
  type PostMergeEvidence,
  type PrApprovalEvidence,
  type ReportRole,
  type RoutingInterventionEvidence,
  type RoutingSessionEvidence,
  type RunEvidenceInput,
  type SkillInvocationEvidence,
  type TriageDecisionEvidence,
  type VerificationEvidence,
} from './task-pr-report';

export interface RecordSkillInvocationInput {
  idempotencyKey: string;
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  stepNumber: number;
  step: string;
  role: Exclude<ReportRole, 'orchestrator'>;
  skillName: string;
  model?: string | null;
  provider?: string | null;
  occurredAt?: string;
}

export interface TaskPrReportStore {
  recordSkillInvocation(input: RecordSkillInvocationInput): Promise<{ status: 'recorded' | 'duplicate'; event: SkillInvocationEvidence }>;
  listSkillInvocations(filter?: { jiraKey?: string; run?: number; project?: string }): Promise<SkillInvocationEvidence[]>;
  readRunEvidence(run: RunKey): Promise<RunEvidenceInput | null>;
  listRunKeys(filter?: { jiraKey?: string; project?: string }): Promise<RunKey[]>;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function nullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

export function inMemoryTaskPrReportStore(
  initialRuns: readonly RunEvidenceInput[] = [],
): TaskPrReportStore {
  const skillByKey = new Map<string, SkillInvocationEvidence>();
  const runsByKey = new Map<string, RunEvidenceInput>();

  for (const run of initialRuns) {
    runsByKey.set(`${run.jiraKey}#${run.run}`, structuredClone(run));
    for (const sk of run.skillInvocations) {
      if (!skillByKey.has(sk.idempotencyKey)) {
        skillByKey.set(sk.idempotencyKey, structuredClone(sk));
      }
    }
  }

  return {
    async recordSkillInvocation(input) {
      const existing = skillByKey.get(input.idempotencyKey);
      if (existing) {
        return { status: 'duplicate', event: structuredClone(existing) };
      }
      const event: SkillInvocationEvidence = {
        idempotencyKey: input.idempotencyKey,
        jiraKey: input.jiraKey,
        run: input.run,
        projectKey: projectKeyFromJiraKey(input.jiraKey),
        stepNumber: input.stepNumber,
        step: input.step,
        role: input.role,
        skillName: input.skillName,
        model: input.model ?? null,
        provider: input.provider ?? null,
        occurredAt: input.occurredAt ?? new Date().toISOString(),
      };
      skillByKey.set(input.idempotencyKey, event);
      return { status: 'recorded', event: structuredClone(event) };
    },

    async listSkillInvocations(filter = {}) {
      return [...skillByKey.values()]
        .filter((e) => (!filter.jiraKey || e.jiraKey === filter.jiraKey))
        .filter((e) => (filter.run === undefined || e.run === filter.run))
        .filter((e) => (!filter.project || e.projectKey === filter.project))
        .map((e) => structuredClone(e));
    },

    async readRunEvidence(key) {
      const found = runsByKey.get(`${key.jiraKey}#${key.run}`);
      if (!found) return null;
      const cloned = structuredClone(found);
      cloned.skillInvocations = [...skillByKey.values()]
        .filter((e) => e.jiraKey === key.jiraKey && e.run === key.run)
        .map((e) => structuredClone(e));
      return cloned;
    },

    async listRunKeys(filter = {}) {
      return [...runsByKey.values()]
        .filter((r) => (!filter.jiraKey || r.jiraKey === filter.jiraKey))
        .filter((r) => (!filter.project || projectKeyFromJiraKey(r.jiraKey) === filter.project))
        .map((r) => ({ jiraKey: r.jiraKey, run: r.run }))
        .sort((a, b) => a.jiraKey.localeCompare(b.jiraKey) || a.run - b.run);
    },
  };
}

interface ReportQuerySlots {
  active: number;
  waiting: Array<() => void>;
}

const reportQuerySlotsByPool = new WeakMap<Pool, ReportQuerySlots>();

// Share the admission queue across stores that use the same pool. Waiting here
// must not start pg's connection acquisition timeout for a healthy long query.
function boundedReportQuery(pool: Pool) {
  let slots = reportQuerySlotsByPool.get(pool);
  if (!slots) {
    slots = { active: 0, waiting: [] };
    reportQuerySlotsByPool.set(pool, slots);
  }
  const queue = slots;
  const max = pool.options?.max ?? 3;

  return async <Row extends QueryResultRow>(sql: string, values?: unknown[]) => {
    if (queue.active < max) {
      queue.active++;
    } else {
      await new Promise<void>((resolve) => queue.waiting.push(resolve));
    }
    try {
      return await pool.query<Row>(sql, values);
    } finally {
      const next = queue.waiting.shift();
      if (next) next();
      else queue.active--;
    }
  };
}

export function pgTaskPrReportStore(pool: Pool): TaskPrReportStore {
  const query = boundedReportQuery(pool);
  return {
    async recordSkillInvocation(input) {
      const projectKey = projectKeyFromJiraKey(input.jiraKey);
      const occurredAt = input.occurredAt ?? new Date().toISOString();
      const inserted = await query<{
        idempotency_key: string;
        jira_key: string;
        run: number;
        project_key: string;
        step_number: number;
        step: string;
        role: Exclude<ReportRole, 'orchestrator'>;
        skill_name: string;
        model: string | null;
        provider: string | null;
        occurred_at: Date | string;
      }>(
        `INSERT INTO skill_invocation_events
           (idempotency_key, jira_key, run, project_key, workflow_id, execution_id,
            step_number, step, role, skill_name, model, provider, written_by, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'code', $13)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING idempotency_key, jira_key, run, project_key, step_number, step, role, skill_name, model, provider, occurred_at`,
        [
          input.idempotencyKey,
          input.jiraKey,
          input.run,
          projectKey,
          input.workflowId,
          input.executionId,
          input.stepNumber,
          input.step,
          input.role,
          input.skillName,
          input.model ?? null,
          input.provider ?? null,
          occurredAt,
        ],
      );

      if (inserted.rows[0]) {
        const row = inserted.rows[0];
        return {
          status: 'recorded',
          event: {
            idempotencyKey: row.idempotency_key,
            jiraKey: row.jira_key,
            run: row.run,
            projectKey: row.project_key,
            stepNumber: row.step_number,
            step: row.step,
            role: row.role,
            skillName: row.skill_name,
            model: row.model,
            provider: row.provider,
            occurredAt: iso(row.occurred_at),
          },
        };
      }

      const existing = await query<{
        idempotency_key: string;
        jira_key: string;
        run: number;
        project_key: string;
        step_number: number;
        step: string;
        role: Exclude<ReportRole, 'orchestrator'>;
        skill_name: string;
        model: string | null;
        provider: string | null;
        occurred_at: Date | string;
      }>(
        `SELECT idempotency_key, jira_key, run, project_key, step_number, step, role, skill_name, model, provider, occurred_at
         FROM skill_invocation_events
         WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      const row = existing.rows[0];
      return {
        status: 'duplicate',
        event: {
          idempotencyKey: row.idempotency_key,
          jiraKey: row.jira_key,
          run: row.run,
          projectKey: row.project_key,
          stepNumber: row.step_number,
          step: row.step,
          role: row.role,
          skillName: row.skill_name,
          model: row.model,
          provider: row.provider,
          occurredAt: iso(row.occurred_at),
        },
      };
    },

    async listSkillInvocations(filter = {}) {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filter.jiraKey) {
        params.push(filter.jiraKey);
        conditions.push(`jira_key = $${params.length}`);
      }
      if (filter.run !== undefined) {
        params.push(filter.run);
        conditions.push(`run = $${params.length}`);
      }
      if (filter.project) {
        params.push(filter.project);
        conditions.push(`project_key = $${params.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await query<{
        idempotency_key: string;
        jira_key: string;
        run: number;
        project_key: string;
        step_number: number;
        step: string;
        role: Exclude<ReportRole, 'orchestrator'>;
        skill_name: string;
        model: string | null;
        provider: string | null;
        occurred_at: Date | string;
      }>(
        `SELECT idempotency_key, jira_key, run, project_key, step_number, step, role, skill_name, model, provider, occurred_at
         FROM skill_invocation_events
         ${where}
         ORDER BY occurred_at ASC, idempotency_key ASC`,
        params,
      );
      return rows.map((row) => ({
        idempotencyKey: row.idempotency_key,
        jiraKey: row.jira_key,
        run: row.run,
        projectKey: row.project_key,
        stepNumber: row.step_number,
        step: row.step,
        role: row.role,
        skillName: row.skill_name,
        model: row.model,
        provider: row.provider,
        occurredAt: iso(row.occurred_at),
      }));
    },

    async listRunKeys(filter = {}) {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filter.jiraKey) {
        params.push(filter.jiraKey);
        conditions.push(`jira_key = $${params.length}`);
      }
      if (filter.project) {
        params.push(`${filter.project}-%`);
        conditions.push(`jira_key LIKE $${params.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await query<{ jira_key: string; run: number }>(
        `SELECT DISTINCT jira_key, run
         FROM (
           SELECT jira_key, run FROM lead_events_with_archive
           UNION
           SELECT jira_key, run FROM post_merge_runs
           UNION
           SELECT jira_key, run FROM implementation_runs
           UNION
           SELECT jira_key, run FROM verification_runs
           UNION
           SELECT jira_key, run FROM independent_review_runs
           UNION
           SELECT jira_key, run FROM triage_decisions
           UNION
           SELECT jira_key, run FROM step_budget_reservations
         ) AS all_runs
         ${where}
         ORDER BY jira_key ASC, run ASC`,
        params,
      );
      return rows.map((r) => ({ jiraKey: r.jira_key, run: r.run }));
    },

    async readRunEvidence(key) {
      const [
        leadRes,
        triageRes,
        budgetRes,
        routingSessRes,
        routingIntRes,
        implRes,
        verifRes,
        reviewRes,
        prAppRes,
        humanReqRes,
        humanDecRes,
        budgetDecRes,
        postMergeRes,
        cancelRes,
        memPropRes,
        skillRes,
        jiraRunRes,
      ] = await Promise.all([
        query<{
          jira_key: string;
          run: number;
          workflow_id: string;
          execution_id: string;
          step_number: number;
          step: string;
          outcome: string;
          occurred_at: Date | string;
          duration_ms: string | number | null;
          simulated: boolean;
          detail: string;
        }>(
          `SELECT jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail
           FROM lead_events_with_archive
           WHERE jira_key = $1 AND run = $2
           ORDER BY step_number ASC, (outcome = 'started') DESC, occurred_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{ decision_point: string; outcome: TriageDecisionEvidence['outcome'] }>(
          `SELECT decision_point, outcome
           FROM triage_decisions
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{
          reservation_id: string;
          jira_key: string;
          run: number;
          step_number: number;
          step: string;
          actual_cost_micros: string | number | null;
          status: string;
          terminal_outcome: string | null;
          provider: string | null;
          model: string | null;
          input_tokens: string | number | null;
          output_tokens: string | number | null;
        }>(
          `SELECT reservation_id, jira_key, run, step_number, step, actual_cost_micros, status, terminal_outcome,
                  provider, model, input_tokens, output_tokens
           FROM step_budget_reservations
           WHERE jira_key = $1 AND run = $2
           ORDER BY step_number ASC`,
          [key.jiraKey, key.run],
        ),
        query<{
          session_id: string;
          jira_key: string;
          run: number;
          step_number: number;
          role: Exclude<ReportRole, 'orchestrator'>;
          attempt_number: number;
          round: number;
          tier: string;
          effort: string;
          model: string;
          provider: string;
          status: string;
          created_at: Date | string;
          closed_at: Date | string | null;
        }>(
          `SELECT session_id, jira_key, run, step_number, role, attempt_number, round, tier, effort, model, provider, status, created_at, closed_at
           FROM provider_routing_sessions
           WHERE jira_key = $1 AND run = $2
           ORDER BY created_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{
          intervention_id: string;
          step_number: number;
          role: string;
          trigger: string;
          reason: string;
          failure_context: string | null;
          created_at: Date | string;
        }>(
          `SELECT intervention_id, step_number, role, trigger, reason, failure_context, created_at
           FROM provider_routing_interventions
           WHERE jira_key = $1 AND run = $2
           ORDER BY created_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{
          workflow_id: string;
          execution_id: string;
          status: string;
          pull_request: ImplementationEvidence['pullRequest'];
          model_usage: ImplementationEvidence['modelUsage'];
        }>(
          `SELECT workflow_id, execution_id, status, pull_request, model_usage
           FROM implementation_runs
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{
          workflow_id: string;
          execution_id: string;
          status: string;
          current_round: number;
          rounds: VerificationEvidence['rounds'];
          supervisor_escalation: VerificationEvidence['supervisorEscalation'];
        }>(
          `SELECT workflow_id, execution_id, status, current_round, rounds, supervisor_escalation
           FROM verification_runs
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{
          workflow_id: string;
          execution_id: string;
          status: string;
          current_round: number;
          reviewer_provider: string;
          reviewer_tier: string;
          rounds: IndependentReviewEvidence['rounds'];
          supervisor_escalation: IndependentReviewEvidence['supervisorEscalation'];
        }>(
          `SELECT workflow_id, execution_id, status, current_round, reviewer_provider, reviewer_tier, rounds, supervisor_escalation
           FROM independent_review_runs
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{
          status: string;
          current_round: number;
          pull_request: PrApprovalEvidence['pullRequest'];
          rounds: PrApprovalEvidence['rounds'];
        }>(
          `SELECT status, current_round, pull_request, rounds
           FROM pr_approval_runs
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{ gate: string; revision: string; decision_round: number; requested_at: Date | string }>(
          `SELECT gate, revision, decision_round, requested_at
           FROM human_decision_requests
           WHERE jira_key = $1 AND run = $2
           ORDER BY requested_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{
          gate: string;
          revision: string;
          decision_round: number;
          actor: string;
          action: string;
          reason: string | null;
          decided_at: Date | string;
        }>(
          `SELECT gate, revision, decision_round, actor, action, reason, decided_at
           FROM human_decisions
           WHERE jira_key = $1 AND run = $2
           ORDER BY decided_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{
          decision_id: string;
          step_number: number | null;
          action: string;
          actor: string;
          reason: string | null;
          decided_at: Date | string;
        }>(
          `SELECT decision_id, step_number, action, actor, reason, decided_at
           FROM task_budget_decisions
           WHERE jira_key = $1 AND run = $2
           ORDER BY decided_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{
          workflow_id: string;
          execution_id: string;
          status: string;
          merge_event: PostMergeEvidence['mergeEvent'];
          metrics: PostMergeEvidence['metrics'];
        }>(
          `SELECT workflow_id, execution_id, status, merge_event, metrics
           FROM post_merge_runs
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{
          workflow_id: string;
          execution_id: string;
          actor: string;
          reason: string | null;
          scope: string;
          requested_at: Date | string;
        }>(
          `SELECT workflow_id, execution_id, actor, reason, scope, requested_at
           FROM run_cancellations
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{ proposal_fingerprint: string; proposal_kind: string; category: string }>(
          `SELECT proposal_fingerprint, proposal_kind, category
           FROM memory_proposal_events
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
        query<{
          idempotency_key: string;
          jira_key: string;
          run: number;
          project_key: string;
          step_number: number;
          step: string;
          role: Exclude<ReportRole, 'orchestrator'>;
          skill_name: string;
          model: string | null;
          provider: string | null;
          occurred_at: Date | string;
        }>(
          `SELECT idempotency_key, jira_key, run, project_key, step_number, step, role, skill_name, model, provider, occurred_at
           FROM skill_invocation_events
           WHERE jira_key = $1 AND run = $2
           ORDER BY occurred_at ASC`,
          [key.jiraKey, key.run],
        ),
        query<{ admitted_at: Date | string }>(
          `SELECT admitted_at FROM jira_runs WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run],
        ),
      ]);

      const hasAnyEvidence =
        leadRes.rows.length > 0
        || triageRes.rows.length > 0
        || budgetRes.rows.length > 0
        || implRes.rows.length > 0
        || verifRes.rows.length > 0
        || reviewRes.rows.length > 0
        || postMergeRes.rows.length > 0
        || cancelRes.rows.length > 0;

      if (!hasAnyEvidence) return null;

      const workflowId =
        leadRes.rows[0]?.workflow_id
        ?? postMergeRes.rows[0]?.workflow_id
        ?? implRes.rows[0]?.workflow_id
        ?? verifRes.rows[0]?.workflow_id
        ?? reviewRes.rows[0]?.workflow_id
        ?? cancelRes.rows[0]?.workflow_id
        ?? `lead/${key.jiraKey}/${key.run}`;

      const executionId =
        leadRes.rows[0]?.execution_id
        ?? postMergeRes.rows[0]?.execution_id
        ?? implRes.rows[0]?.execution_id
        ?? verifRes.rows[0]?.execution_id
        ?? reviewRes.rows[0]?.execution_id
        ?? cancelRes.rows[0]?.execution_id
        ?? '00000000-0000-0000-0000-000000000000';

      const leadEvents: LeadEventEvidence[] = leadRes.rows.map((r) => ({
        jiraKey: r.jira_key,
        run: r.run,
        workflowId: r.workflow_id,
        executionId: r.execution_id,
        stepNumber: r.step_number,
        step: r.step,
        outcome: r.outcome,
        occurredAt: iso(r.occurred_at),
        durationMs: nullableInt(r.duration_ms),
        simulated: r.simulated,
        detail: r.detail,
      }));

      const triageDecisions: TriageDecisionEvidence[] = triageRes.rows.map((r) => ({
        decisionPoint: r.decision_point,
        outcome: r.outcome,
      }));

      const budgetReservations: BudgetReservationEvidence[] = budgetRes.rows.map((r) => ({
        reservationId: r.reservation_id,
        jiraKey: r.jira_key,
        run: r.run,
        stepNumber: r.step_number,
        step: r.step,
        actualCostMicros: nullableInt(r.actual_cost_micros),
        status: r.status,
        terminalOutcome: r.terminal_outcome,
        provider: r.provider,
        model: r.model,
        inputTokens: nullableInt(r.input_tokens),
        outputTokens: nullableInt(r.output_tokens),
      }));

      const routingSessions: RoutingSessionEvidence[] = routingSessRes.rows.map((r) => ({
        sessionId: r.session_id,
        jiraKey: r.jira_key,
        run: r.run,
        stepNumber: r.step_number,
        role: r.role,
        attemptNumber: r.attempt_number,
        round: r.round,
        tier: r.tier,
        effort: r.effort,
        model: r.model,
        provider: r.provider,
        status: r.status,
        createdAt: iso(r.created_at),
        closedAt: r.closed_at ? iso(r.closed_at) : null,
      }));

      const routingInterventions: RoutingInterventionEvidence[] = routingIntRes.rows.map((r) => ({
        interventionId: r.intervention_id,
        stepNumber: r.step_number,
        role: r.role,
        trigger: r.trigger,
        reason: r.reason,
        failureContext: r.failure_context,
        createdAt: iso(r.created_at),
      }));

      const implementation: ImplementationEvidence | null = implRes.rows[0]
        ? {
            status: implRes.rows[0].status,
            pullRequest: implRes.rows[0].pull_request,
            modelUsage: implRes.rows[0].model_usage,
          }
        : null;

      const verification: VerificationEvidence | null = verifRes.rows[0]
        ? {
            status: verifRes.rows[0].status,
            currentRound: verifRes.rows[0].current_round,
            rounds: Array.isArray(verifRes.rows[0].rounds) ? verifRes.rows[0].rounds : [],
            supervisorEscalation: verifRes.rows[0].supervisor_escalation,
          }
        : null;

      const independentReview: IndependentReviewEvidence | null = reviewRes.rows[0]
        ? {
            status: reviewRes.rows[0].status,
            currentRound: reviewRes.rows[0].current_round,
            reviewerProvider: reviewRes.rows[0].reviewer_provider,
            reviewerTier: reviewRes.rows[0].reviewer_tier,
            rounds: Array.isArray(reviewRes.rows[0].rounds) ? reviewRes.rows[0].rounds : [],
            supervisorEscalation: reviewRes.rows[0].supervisor_escalation,
          }
        : null;

      const prApproval: PrApprovalEvidence | null = prAppRes.rows[0]
        ? {
            status: prAppRes.rows[0].status,
            currentRound: prAppRes.rows[0].current_round,
            pullRequest: prAppRes.rows[0].pull_request,
            rounds: Array.isArray(prAppRes.rows[0].rounds) ? prAppRes.rows[0].rounds : [],
          }
        : null;

      const humanDecisionRequests: HumanDecisionRequestEvidence[] = humanReqRes.rows.map((r) => ({
        gate: r.gate,
        revision: r.revision,
        decisionRound: r.decision_round,
        requestedAt: iso(r.requested_at),
      }));

      const humanDecisions: HumanDecisionEvidence[] = humanDecRes.rows.map((r) => ({
        gate: r.gate,
        revision: r.revision,
        decisionRound: r.decision_round,
        actor: r.actor,
        action: r.action,
        reason: r.reason,
        decidedAt: iso(r.decided_at),
      }));

      const budgetDecisions: BudgetDecisionEvidence[] = budgetDecRes.rows.map((r) => ({
        decisionId: r.decision_id,
        stepNumber: r.step_number,
        action: r.action,
        actor: r.actor,
        reason: r.reason,
        decidedAt: iso(r.decided_at),
      }));

      const postMerge: PostMergeEvidence | null = postMergeRes.rows[0]
        ? {
            status: postMergeRes.rows[0].status,
            mergeEvent: postMergeRes.rows[0].merge_event,
            metrics: postMergeRes.rows[0].metrics,
          }
        : null;

      const cancellation: CancellationEvidence | null = cancelRes.rows[0]
        ? {
            actor: cancelRes.rows[0].actor,
            reason: cancelRes.rows[0].reason,
            scope: cancelRes.rows[0].scope,
            requestedAt: iso(cancelRes.rows[0].requested_at),
          }
        : null;

      const memoryProposals: MemoryProposalEvidence[] = memPropRes.rows.map((r) => ({
        proposalFingerprint: r.proposal_fingerprint,
        proposalKind: r.proposal_kind,
        category: r.category,
      }));

      const skillInvocations: SkillInvocationEvidence[] = skillRes.rows.map((r) => ({
        idempotencyKey: r.idempotency_key,
        jiraKey: r.jira_key,
        run: r.run,
        projectKey: r.project_key,
        stepNumber: r.step_number,
        step: r.step,
        role: r.role,
        skillName: r.skill_name,
        model: r.model,
        provider: r.provider,
        occurredAt: iso(r.occurred_at),
      }));

      const intakeStartedAt =
        leadEvents.find((e) => e.step === 'intake' && e.outcome === 'started')?.occurredAt
        ?? leadEvents[0]?.occurredAt
        ?? (jiraRunRes.rows[0] ? iso(jiraRunRes.rows[0].admitted_at) : null);

      let readyAt: string | null = null;
      if (intakeStartedAt) {
        const priorRunStart = key.run > 1
          ? await query<{ start_at: Date | string | null }>(
              `SELECT MIN(occurred_at) AS start_at
               FROM lead_events_with_archive
               WHERE jira_key = $1
                 AND run = (
                   SELECT MAX(run)
                   FROM lead_events_with_archive
                   WHERE jira_key = $1 AND run < $2
                 )`,
              [key.jiraKey, key.run],
            )
          : null;
        const lowerBound = priorRunStart?.rows[0]?.start_at ? iso(priorRunStart.rows[0].start_at) : null;

        const transitionedReady = await query<{ ready_at: string }>(
          `SELECT detail->>'occurredAt' AS ready_at
           FROM task_scheduler_events
           WHERE event = 'jira-blocker-updated'
             AND detail->>'jiraKey' = $1
             AND detail->>'status' = 'ready'
             AND detail->>'transitionedTo' = 'ready'
             AND (detail->>'occurredAt')::timestamptz <= $2::timestamptz
             AND ($3::timestamptz IS NULL OR (detail->>'occurredAt')::timestamptz > $3::timestamptz)
           ORDER BY (detail->>'occurredAt')::timestamptz DESC
           LIMIT 1`,
          [key.jiraKey, intakeStartedAt, lowerBound],
        );
        if (transitionedReady.rows[0]?.ready_at) {
          readyAt = new Date(transitionedReady.rows[0].ready_at).toISOString();
        } else {
          const observedReady = await query<{ ready_at: string }>(
            `SELECT detail->>'occurredAt' AS ready_at
             FROM task_scheduler_events
             WHERE event = 'jira-blocker-updated'
               AND detail->>'jiraKey' = $1
               AND detail->>'status' = 'ready'
               AND (detail->>'occurredAt')::timestamptz <= $2::timestamptz
               AND ($3::timestamptz IS NULL OR (detail->>'occurredAt')::timestamptz > $3::timestamptz)
             ORDER BY (detail->>'occurredAt')::timestamptz ASC
             LIMIT 1`,
            [key.jiraKey, intakeStartedAt, lowerBound],
          );
          if (observedReady.rows[0]?.ready_at) {
            readyAt = new Date(observedReady.rows[0].ready_at).toISOString();
          }
        }
      }
      if (!readyAt && jiraRunRes.rows[0]) {
        readyAt = iso(jiraRunRes.rows[0].admitted_at);
      }

      return {
        jiraKey: key.jiraKey,
        run: key.run,
        workflowId,
        executionId,
        readyAt,
        leadEvents,
        triageDecisions,
        budgetReservations,
        routingSessions,
        routingInterventions,
        implementation,
        verification,
        independentReview,
        prApproval,
        humanDecisionRequests,
        humanDecisions,
        budgetDecisions,
        postMerge,
        cancellation,
        memoryProposals,
        skillInvocations,
      };
    },
  };
}
