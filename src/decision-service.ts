import { setTimeout as delay } from 'node:timers/promises';
import { WorkflowNotFoundError, type Client, type Connection } from '@temporalio/client';
import type { Pool } from 'pg';
import { workflowIdFor } from './contracts';
import { decisionStore } from './decision-store';
import { decisionUpdateName, type DecisionReply, type DecisionResult } from './human-decision';

/**
 * Channel-neutral dispatch. The adapter verifies the transport, resolves the
 * current Project permission, and stamps the actor and channel. The owning
 * Temporal execution alone arbitrates the current request and its first answer.
 */
export function createDecisionSubmitter({pool, connection, temporal}: {
  pool: Pool;
  connection: Pick<Connection, 'withDeadline'>;
  temporal: Client;
}) {
  const {readHumanDecision} = decisionStore(pool);
  return async (input: DecisionReply): Promise<DecisionResult> => {
    if ((input.gate==='provider-fallback' && input.channel==='api') || input.verifiedByServer !== true || !input.actor?.trim()
      || !input.channel || !['slack', 'dashboard', 'api'].includes(input.channel)) return {status: 'unauthorized'};
    const recorded = await pool.query<{workflow_id: string}>(`
      SELECT workflow_id FROM (
        SELECT workflow_id, 0 AS priority FROM human_decision_requests
        WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND gate = $4
          AND revision = $5 AND decision_round = $6 AND workflow_id IS NOT NULL
        UNION ALL
        SELECT workflow_id, 1 AS priority FROM lead_events_with_archive
        WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND step_number = 1
        UNION ALL
        SELECT 'jira-lead/' || jira_key || '/' || run::text AS workflow_id, 2 AS priority
        FROM jira_runs WHERE jira_key = $1 AND run = $2 AND execution_id = $3
      ) AS owners ORDER BY priority LIMIT 1`,
      [input.jiraKey, input.run, input.executionId, input.gate, input.revision, input.decisionRound ?? 1]);
    // The persisted request also handles a Jira budget hold before the first
    // Lead event exists; Jira's admitted exact execution covers legacy evidence.
    // Always target the exact Temporal Run execution.
    const workflowId = recorded.rows[0]?.workflow_id ?? workflowIdFor(input);
    const handle = temporal.workflow.getHandle(workflowId, input.executionId);
    try {
      const deadline = Date.now() + 2000;
      const retryUntil = Math.min(Date.now() + 750, deadline);
      let result = await connection.withDeadline(deadline,
        () => handle.executeUpdate<DecisionResult, [DecisionReply]>(decisionUpdateName, {args: [input]}));
      while (result.status === 'stale' && !result.current && Date.now() + 75 < retryUntil) {
        await delay(75);
        result = await connection.withDeadline(deadline,
          () => handle.executeUpdate<DecisionResult, [DecisionReply]>(decisionUpdateName, {args: [input]}));
      }
      return result;
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
      const current = await readHumanDecision(input);
      const exact = current?.gate === input.gate && current.revision === input.revision
        && (current.decisionRound ?? 1) === (input.decisionRound ?? 1);
      return {status: exact ? 'duplicate' : 'stale', current};
    }
  };
}
