import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';
import type { DecisionBinding, DecisionOutcome } from './human-decision';
import { emitTelemetry, currentTelemetry } from './telemetry.js';

export function decisionStore(pool: Pool) {
  return {
    async recordHumanDecision(run: RunIdentity, outcome: DecisionOutcome) {
      const inserted = await pool.query(
        `INSERT INTO human_decisions (jira_key, run, execution_id, gate, revision, actor, action, reason, decided_at, decision_round, channel)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT DO NOTHING`,
        [run.jiraKey, run.run, run.executionId, outcome.gate, outcome.revision, outcome.actor,
          outcome.action, outcome.reason ?? null, outcome.decidedAt, outcome.decisionRound ?? 1, outcome.channel ?? null],
      );
      if ((inserted.rowCount ?? 0) > 0) emitTelemetry('lead.approval.decision',
        { outcome: outcome.action === 'reject' ? 'rejected' : 'success' }, currentTelemetry(),
        JSON.stringify([run.jiraKey, run.run, run.executionId, outcome.gate, outcome.revision, outcome.decisionRound ?? 1]));
    },
    async readHumanDecision(binding: DecisionBinding): Promise<DecisionOutcome | null> {
      const { rows } = await pool.query<Omit<DecisionOutcome, 'decidedAt' | 'reason' | 'channel'> & {
        decidedAt: Date; reason: string | null; channel: DecisionOutcome['channel'] | null;
      }>(
        `SELECT gate, revision, decision_round AS "decisionRound", actor, action, reason, decided_at AS "decidedAt", channel
         FROM human_decisions WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND gate = $4
         ORDER BY (revision = $5 AND decision_round = $6) DESC, decided_at DESC, revision DESC LIMIT 1`,
        [binding.jiraKey, binding.run, binding.executionId, binding.gate, binding.revision, binding.decisionRound ?? 1],
      );
      if (!rows.length) return null;
      const { decidedAt, reason, channel, ...outcome } = rows[0];
      return { ...outcome, decidedAt: decidedAt.toISOString(), ...(reason !== null && { reason }), ...(channel ? { channel } : {}) };
    },
  };
}
