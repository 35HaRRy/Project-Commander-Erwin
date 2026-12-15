import type { Pool } from 'pg';
import { steps, type RunIdentity, type RunKey, type Step } from './contracts';

export async function findRecordedExecution(pool: Pool, run: RunKey, workflowId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ executionId: string }>(
    `SELECT execution_id AS "executionId" FROM lead_events_with_archive
     WHERE jira_key = $1 AND run = $2 AND workflow_id = $3
       AND step_number = 1`,
    [run.jiraKey, run.run, workflowId],
  );
  return rows[0]?.executionId;
}

export function recordStart(pool: Pool, run: RunIdentity, index: number, step: Step, simulated = true) {
  return pool.query(
    `INSERT INTO lead_events
       (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, simulated, detail)
     VALUES ($1, $2, $3, $4, $5, $6, 'started', clock_timestamp(), $7, $8)
     ON CONFLICT DO NOTHING`,
    [run.jiraKey, run.run, run.workflowId, run.executionId, index, step, simulated, simulated ? 'Simulation started' : 'Real execution started'],
  );
}


export function recordUnstartedFailure(pool: Pool, run: RunIdentity, index: number, step: Step, detail: string) {
  return pool.query(
    `INSERT INTO lead_events
       (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
     VALUES ($1, $2, $3, $4, $5, $6, 'failed', clock_timestamp(), 0, true, $7)
     ON CONFLICT DO NOTHING`,
    [run.jiraKey, run.run, run.workflowId, run.executionId, index, step, detail],
  );
}

export function recordOutcome(
  pool: Pool, run: RunIdentity, index: number, outcome: 'succeeded' | 'failed' | 'cancelled' | 'rejected', detail: string,
  simulated = true,
) {
  return pool.query(
    `INSERT INTO lead_events
       (jira_key, run, workflow_id, execution_id, step_number, step, outcome,
        occurred_at, duration_ms, simulated, detail)
     SELECT jira_key, run, workflow_id, execution_id, step_number, step, $5,
            ended_at, extract(epoch FROM ended_at - occurred_at) * 1000, $6, $7
     FROM lead_events
     CROSS JOIN LATERAL (
       SELECT greatest(occurred_at, clock_timestamp()::timestamptz(3)) AS ended_at
     ) AS timing
     WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND step_number = $4 AND outcome = 'started'
     ON CONFLICT DO NOTHING`,
    [run.jiraKey, run.run, run.executionId, index, outcome, simulated, detail],
  );
}

export async function readTimeline(pool: Pool, run: RunKey) {
  const result = await pool.query(
    `SELECT jira_key AS "jiraKey", run, workflow_id AS "workflowId", execution_id AS "executionId",
            step_number AS "stepNumber", step, outcome, occurred_at AS "occurredAt",
            duration_ms::double precision AS "durationMs", simulated, detail
     FROM lead_events_with_archive
     WHERE jira_key = $1 AND run = $2
     ORDER BY step_number, (outcome = 'started') DESC`,
    [run.jiraKey, run.run],
  );
  return result.rows;
}

function recordTerminalWithoutStart(
  pool: Pool,
  run: RunIdentity,
  index: number,
  step: Step,
  outcome: 'failed' | 'cancelled',
  detail: string,
) {
  return pool.query(
    `INSERT INTO lead_events
       (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp(), 0, true, $8)
     ON CONFLICT DO NOTHING`,
    [run.jiraKey, run.run, run.workflowId, run.executionId, index, step, outcome, detail],
  );
}

export async function recordCancellationOutcome(
  pool: Pool, run: RunIdentity, index: number, step: Step, detail: string,
): Promise<void> {
  const inserted = await recordOutcome(pool, run, index, 'cancelled', detail);
  if ((inserted.rowCount ?? 0) > 0) return;
  const terminal = await pool.query<{ outcome: string }>(
    `SELECT outcome FROM lead_events
     WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND step_number = $4 AND outcome <> 'started'`,
    [run.jiraKey, run.run, run.executionId, index],
  );
  const outcome = terminal.rows[0]?.outcome;
  if (outcome === 'cancelled' || outcome === 'failed' || outcome === 'rejected') return;
  const started = await pool.query(
    `SELECT 1 FROM lead_events
     WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND step_number = $4 AND outcome = 'started'`,
    [run.jiraKey, run.run, run.executionId, index],
  );
  if (!started.rows[0]) {
    await recordTerminalWithoutStart(pool, run, index, step, 'cancelled', detail);
    return;
  }
  if (!outcome) {
    await recordTerminalWithoutStart(pool, run, index, step, 'cancelled', detail);
    return;
  }
  const next = steps[index];
  if (next) {
    await recordTerminalWithoutStart(
      pool, run, index + 1, next, 'cancelled', `Run cancelled before ${next} started. ${detail}`,
    );
  }
}
