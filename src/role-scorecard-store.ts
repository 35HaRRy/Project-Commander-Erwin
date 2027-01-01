import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { AssignmentRole, RoleAssignment } from './agent-assignments';
import type { AssignmentChangeStatus } from './agent-assignment-store';
import type { RunKey } from './contracts';
import {
  decisionOutcomesAgree,
  monthPeriod,
  normalizeDecisionOutcome,
  type DecisionComparison,
  type DecisionPointAgreement,
  type RoleRoutingReview,
  type RoleScorecard,
  type Stage1DecisionPoint,
} from './role-scorecard';

export type RoleAssignments = Record<AssignmentRole, RoleAssignment>;

export interface MonthlyRoleScorecard extends RoleScorecard {
  schemaVersion: 1;
  executionPolicy: 'rule-based';
  stage1Agreement: DecisionPointAgreement[];
  routingReview: RoleRoutingReview[];
}

export interface RoutingProposalInput {
  baselineVersionId: string | null;
  baselineAssignments: RoleAssignments;
  assignments: RoleAssignments;
  changes: RoleRoutingReview[];
  summary: string;
}

export interface RoutingProposal extends RoutingProposalInput {
  proposalId: string;
  month: string;
  status: 'proposed' | AssignmentChangeStatus;
  createdAt: string;
}

export interface StoredRoleScorecard {
  month: string;
  generatedBy: string;
  generatedAt: string;
  scorecard: MonthlyRoleScorecard;
  proposal: RoutingProposal | null;
}

export type RecordComparisonResult =
  | { status: 'recorded' | 'duplicate'; ruleOutcome: Record<string, unknown>; agreed: boolean }
  | { status: 'decision-not-found' | 'conflict' };

interface ProposalRow {
  proposal_id: string;
  month: string;
  baseline_version_id: string | null;
  baseline_assignments: RoleAssignments;
  assignments: RoleAssignments;
  changes: RoleRoutingReview[];
  summary: string;
  created_at: Date;
  review_status: AssignmentChangeStatus | null;
}

const proposalSelect = `SELECT proposal.*, version.status AS review_status
  FROM routing_update_proposals proposal
  LEFT JOIN agent_assignment_versions version ON version.version_id = proposal.proposal_id`;

function publicProposal(row: ProposalRow): RoutingProposal {
  return {
    proposalId: row.proposal_id,
    month: row.month,
    status: row.review_status ?? 'proposed',
    baselineVersionId: row.baseline_version_id,
    baselineAssignments: row.baseline_assignments,
    assignments: row.assignments,
    changes: row.changes,
    summary: row.summary,
    createdAt: row.created_at.toISOString(),
  };
}

function ruleOutcomeFor(point: Stage1DecisionPoint, logged: Record<string, unknown>): Record<string, unknown> | null {
  const field = (name: string) => (logged[name] ?? {}) as Record<string, unknown>;
  switch (point) {
    case 'risk-classification':
      return normalizeDecisionOutcome(point, { isRisky: field('risk').isRisky });
    case 'clarity-gate':
      return normalizeDecisionOutcome(point, { status: logged.status });
    case 'execution-mode':
      return normalizeDecisionOutcome(point, { mode: field('executionMode').mode });
    case 'tier-routing': {
      const { tier, effort, model } = field('routing');
      return normalizeDecisionOutcome(point, { tier, effort, model });
    }
    case 'execution-mode-reassessment':
      return normalizeDecisionOutcome(point, { mode: logged.mode });
  }
}

export function pgRoleScorecardStore(pool: Pool) {
  return {
    async listRunKeys(month: string): Promise<RunKey[]> {
      const { start, end } = monthPeriod(month);
      const { rows } = await pool.query<RunKey>(
        `SELECT jira_key AS "jiraKey", run
         FROM lead_events_with_archive
         GROUP BY jira_key, run
         HAVING min(occurred_at) < $2 AND max(occurred_at) >= $1
         ORDER BY jira_key, run`,
        [start, end],
      );
      return rows;
    },

    async readRunPins(run: RunKey): Promise<{ role: AssignmentRole; model: string }[]> {
      const { rows } = await pool.query<{ role: AssignmentRole; model: string }>(
        'SELECT role, model FROM effective_run_agent_assignment_pins WHERE jira_key = $1 AND run = $2',
        [run.jiraKey, run.run],
      );
      return rows;
    },

    async readExecutedRoles(run: RunKey): Promise<AssignmentRole[]> {
      const { rows } = await pool.query<{ role: AssignmentRole }>(
        `SELECT 'planner' AS role FROM task_plans WHERE jira_key = $1 AND run = $2 AND planner_mode = 'acp'
         UNION ALL
         SELECT 'implementer' FROM implementation_runs WHERE jira_key = $1 AND run = $2 AND mode = 'native'
         UNION ALL
         SELECT 'reviewer' FROM independent_review_runs WHERE jira_key = $1 AND run = $2 AND mode = 'native'`,
        [run.jiraKey, run.run],
      );
      return rows.map((row) => row.role);
    },

    async listComparisons(month: string): Promise<DecisionComparison[]> {
      const { start, end } = monthPeriod(month);
      const { rows } = await pool.query<DecisionComparison>(
        `SELECT decision_point AS "decisionPoint", evaluator, evaluator_version AS "evaluatorVersion", agreed
         FROM stage1_decision_comparisons
         WHERE decided_at >= $1 AND decided_at < $2`,
        [start, end],
      );
      return rows;
    },

    async recordComparison(input: RunKey & {
      decisionPoint: Stage1DecisionPoint;
      evaluator: string;
      evaluatorVersion: string;
      outcome: Record<string, unknown>;
      actor: string;
    }): Promise<RecordComparisonResult> {
      const logged = input.decisionPoint === 'clarity-gate'
        ? await pool.query<{ outcome: Record<string, unknown>; decided_at: Date }>(
          `SELECT '{"status":"missing-information"}'::jsonb AS outcome, requested_at AS decided_at
           FROM human_decision_requests WHERE jira_key = $1 AND run = $2 AND gate = 'clarity-gate'
           UNION ALL
           SELECT '{"status":"complete"}'::jsonb, occurred_at FROM lead_events_with_archive
           WHERE jira_key = $1 AND run = $2 AND step = 'clarity-gate' AND outcome = 'succeeded'
             AND detail LIKE 'Definition of Ready check complete%'
           UNION ALL
           SELECT '{"status":"missing-information"}'::jsonb, occurred_at FROM lead_events_with_archive
           WHERE jira_key = $1 AND run = $2 AND step = 'clarity-gate' AND outcome = 'failed'
             AND detail LIKE 'Definition of Ready is incomplete%'
           ORDER BY decided_at LIMIT 1`,
          [input.jiraKey, input.run],
        )
        : await pool.query<{ outcome: Record<string, unknown>; decided_at: Date }>(
          'SELECT outcome, decided_at FROM triage_decisions WHERE jira_key = $1 AND run = $2 AND decision_point = $3',
          [input.jiraKey, input.run, input.decisionPoint === 'execution-mode-reassessment' ? input.decisionPoint : 'triage'],
        );
      const decision = logged.rows[0];
      const ruleOutcome = decision ? ruleOutcomeFor(input.decisionPoint, decision.outcome) : null;
      if (!decision || !ruleOutcome) return { status: 'decision-not-found' };
      const agreed = decisionOutcomesAgree(ruleOutcome, input.outcome);
      const key = [input.jiraKey, input.run, input.decisionPoint, input.evaluator, input.evaluatorVersion];
      const inserted = await pool.query(
        `INSERT INTO stage1_decision_comparisons
          (jira_key, run, decision_point, evaluator, evaluator_version, rule_outcome, comparison_outcome, agreed, decided_at, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)
         ON CONFLICT DO NOTHING`,
        [...key, JSON.stringify(ruleOutcome), JSON.stringify(input.outcome), agreed, decision.decided_at, input.actor],
      );
      if (inserted.rowCount === 1) return { status: 'recorded', ruleOutcome, agreed };
      const { rows } = await pool.query<{ comparison_outcome: Record<string, unknown> }>(
        `SELECT comparison_outcome FROM stage1_decision_comparisons
         WHERE jira_key = $1 AND run = $2 AND decision_point = $3 AND evaluator = $4 AND evaluator_version = $5`,
        key,
      );
      return decisionOutcomesAgree(input.outcome, rows[0].comparison_outcome)
        ? { status: 'duplicate', ruleOutcome, agreed }
        : { status: 'conflict' };
    },

    async saveMonth(scorecard: MonthlyRoleScorecard, proposal: RoutingProposalInput | null, actor: string): Promise<boolean> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query(
          `INSERT INTO role_scorecards (month, report, generated_by) VALUES ($1, $2::jsonb, $3)
           ON CONFLICT (month) DO NOTHING`,
          [scorecard.month, JSON.stringify(scorecard), actor],
        );
        const created = inserted.rowCount === 1;
        if (created && proposal) {
          await client.query(
            `INSERT INTO routing_update_proposals
              (proposal_id, month, baseline_version_id, baseline_assignments, assignments, changes, summary)
             VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)`,
            [randomUUID(), scorecard.month, proposal.baselineVersionId, JSON.stringify(proposal.baselineAssignments),
              JSON.stringify(proposal.assignments), JSON.stringify(proposal.changes), proposal.summary],
          );
        }
        await client.query('COMMIT');
        return created;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async readMonth(month: string): Promise<StoredRoleScorecard | null> {
      const [scorecards, proposals] = await Promise.all([
        pool.query<{ report: MonthlyRoleScorecard; generated_by: string; generated_at: Date }>(
          'SELECT report, generated_by, generated_at FROM role_scorecards WHERE month = $1',
          [month],
        ),
        pool.query<ProposalRow>(`${proposalSelect} WHERE proposal.month = $1`, [month]),
      ]);
      const row = scorecards.rows[0];
      return row ? {
        month,
        generatedBy: row.generated_by,
        generatedAt: row.generated_at.toISOString(),
        scorecard: row.report,
        proposal: proposals.rows[0] ? publicProposal(proposals.rows[0]) : null,
      } : null;
    },

    async listMonths() {
      const { rows } = await pool.query<{ month: string; generatedAt: Date; proposalId: string | null }>(
        `SELECT scorecard.month, scorecard.generated_at AS "generatedAt", proposal.proposal_id AS "proposalId"
         FROM role_scorecards scorecard LEFT JOIN routing_update_proposals proposal USING (month)
         ORDER BY scorecard.month DESC`,
      );
      return rows;
    },

    async readProposal(proposalId: string): Promise<RoutingProposal | null> {
      const { rows } = await pool.query<ProposalRow>(`${proposalSelect} WHERE proposal.proposal_id = $1`, [proposalId]);
      return rows[0] ? publicProposal(rows[0]) : null;
    },
  };
}
