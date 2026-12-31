import type { Pool, PoolClient } from 'pg';
import type { RunIdentity, RunKey, Step } from './contracts';
import type {
  BudgetHold,
  CheckpointKind,
  RecoveryChannel,
  RecoveryCommand,
  RunCheckpoint,
} from './run-recovery';

export type RecoveryEventType =
  | 'checkpoint-opened'
  | 'checkpoint-resolved'
  | 'budget-approved-via-continue'
  | 'replan-queued'
  | 'replan-executed'
  | 'jira-cancel-received'
  | 'jira-reopen-allocated'
  | 'jira-recovery-unauthorized'
  | 'signal-delivery-failed'
  | 'replan-ignored-formatting'
  | 'plan-rejection-replan'
  | 'scope-recheck-replan'
  | 'recovery-reminder-sent';

export interface StoredRunExecution {
  workflowId: string;
  executionId: string | null;
}

export interface RecoveryCommandRecord {
  commandId: string;
  jiraKey: string;
  run: number;
  checkpointId: string | null;
  command: RecoveryCommand;
  actor: string;
  channel: RecoveryChannel;
  outcome: 'accepted' | 'duplicate' | 'stale' | 'invalid';
  budgetDecisionId: string | null;
  detail: string;
  createdAt: string;
}

export interface RecoveryEventRecord {
  eventId: number;
  jiraKey: string;
  run: number;
  eventType: RecoveryEventType;
  stepNumber: number | null;
  step: string | null;
  actor: string;
  channel: RecoveryChannel | 'workflow';
  detail: Record<string, unknown>;
  occurredAt: string;
}

export interface JiraReopenRecord {
  reopenEventId: string;
  jiraKey: string;
  previousRun: number;
  allocatedRun: number;
  fromStatus: string;
  toStatus: string;
  actor: string;
  occurredAt: string;
}

export interface RunRecoverySnapshot {
  jiraKey: string;
  run: number;
  checkpoints: RunCheckpoint[];
  commands: RecoveryCommandRecord[];
  events: RecoveryEventRecord[];
}

interface CheckpointRow {
  jira_key: string;
  run: number;
  checkpoint_id: string;
  workflow_id: string;
  execution_id: string;
  kind: CheckpointKind;
  step_number: number;
  step: Step;
  status: 'waiting' | 'resolved';
  detail: string;
  required_budget_increase_micros: string | number | null;
  budget_hold: BudgetHold | null;
  resolved_command: RecoveryCommand | null;
  resolved_by: string | null;
  resolved_channel: RecoveryChannel | null;
  resolved_at: Date | null;
  created_at: Date;
}

interface CommandRow {
  command_id: string;
  jira_key: string;
  run: number;
  checkpoint_id: string | null;
  command: RecoveryCommand;
  actor: string;
  channel: RecoveryChannel;
  outcome: 'accepted' | 'duplicate' | 'stale' | 'invalid';
  budget_decision_id: string | null;
  detail: string;
  created_at: Date;
}

interface EventRow {
  event_id: string | number;
  jira_key: string;
  run: number;
  event_type: RecoveryEventType;
  step_number: number | null;
  step: string | null;
  actor: string;
  channel: RecoveryChannel | 'workflow';
  detail: Record<string, unknown>;
  occurred_at: Date;
}

interface ReopenRow {
  reopen_event_id: string;
  jira_key: string;
  previous_run: number;
  allocated_run: number;
  from_status: string;
  to_status: string;
  actor: string;
  occurred_at: Date;
}

function mapCheckpoint(row: CheckpointRow): RunCheckpoint {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    checkpointId: row.checkpoint_id,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    kind: row.kind,
    stepNumber: row.step_number,
    step: row.step,
    status: row.status,
    detail: row.detail,
    requiredBudgetIncreaseMicros: row.required_budget_increase_micros === null
      ? null
      : Number(row.required_budget_increase_micros),
    ...(row.budget_hold ? { budgetHold: row.budget_hold } : {}),
    resolvedCommand: row.resolved_command,
    resolvedBy: row.resolved_by,
    resolvedChannel: row.resolved_channel,
    resolvedAt: row.resolved_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

function mapCommand(row: CommandRow): RecoveryCommandRecord {
  return {
    commandId: row.command_id,
    jiraKey: row.jira_key,
    run: row.run,
    checkpointId: row.checkpoint_id,
    command: row.command,
    actor: row.actor,
    channel: row.channel,
    outcome: row.outcome,
    budgetDecisionId: row.budget_decision_id,
    detail: row.detail,
    createdAt: row.created_at.toISOString(),
  };
}

function mapEvent(row: EventRow): RecoveryEventRecord {
  return {
    eventId: Number(row.event_id),
    jiraKey: row.jira_key,
    run: row.run,
    eventType: row.event_type,
    stepNumber: row.step_number,
    step: row.step,
    actor: row.actor,
    channel: row.channel,
    detail: row.detail ?? {},
    occurredAt: row.occurred_at.toISOString(),
  };
}

function mapReopen(row: ReopenRow): JiraReopenRecord {
  return {
    reopenEventId: row.reopen_event_id,
    jiraKey: row.jira_key,
    previousRun: row.previous_run,
    allocatedRun: row.allocated_run,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actor: row.actor,
    occurredAt: row.occurred_at.toISOString(),
  };
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function pgRunRecoveryStore(pool: Pool) {
  return {
    async openCheckpoint(input: {
      run: RunIdentity;
      checkpointId: string;
      kind: CheckpointKind;
      stepNumber: number;
      step: Step;
      detail: string;
      requiredBudgetIncreaseMicros?: number | null;
      budgetHold?: BudgetHold;
    }): Promise<{ checkpoint: RunCheckpoint; created: boolean }> {
      return transact(pool, async (client) => {
        const inserted = await client.query<CheckpointRow>(
          `INSERT INTO run_recovery_checkpoints
             (jira_key, run, checkpoint_id, workflow_id, execution_id, kind, step_number, step, detail, required_budget_increase_micros, budget_hold)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
           ON CONFLICT (jira_key, run, checkpoint_id) DO NOTHING
           RETURNING *`,
          [
            input.run.jiraKey,
            input.run.run,
            input.checkpointId,
            input.run.workflowId,
            input.run.executionId,
            input.kind,
            input.stepNumber,
            input.step,
            input.detail,
            input.requiredBudgetIncreaseMicros ?? null,
            input.budgetHold ? JSON.stringify(input.budgetHold) : null,
          ],
        );
        if (inserted.rows[0]) {
          await client.query(
            `INSERT INTO run_recovery_events
               (jira_key, run, event_type, step_number, step, actor, channel, detail)
             VALUES ($1, $2, 'checkpoint-opened', $3, $4, 'lead-workflow', 'workflow', $5::jsonb)`,
            [
              input.run.jiraKey,
              input.run.run,
              input.stepNumber,
              input.step,
              JSON.stringify({
                checkpointId: input.checkpointId,
                kind: input.kind,
                detail: input.detail,
                requiredBudgetIncreaseMicros: input.requiredBudgetIncreaseMicros ?? null,
              }),
            ],
          );
          return { checkpoint: mapCheckpoint(inserted.rows[0]), created: true };
        }
        const existing = await client.query<CheckpointRow>(
          `SELECT * FROM run_recovery_checkpoints
           WHERE jira_key = $1 AND run = $2 AND checkpoint_id = $3`,
          [input.run.jiraKey, input.run.run, input.checkpointId],
        );
        if (!existing.rows[0]) throw new Error('Could not read existing recovery checkpoint');
        return { checkpoint: mapCheckpoint(existing.rows[0]), created: false };
      });
    },

    async resolveCheckpoint(input: {
      run: RunKey;
      checkpointId: string;
      command: RecoveryCommand;
      actor: string;
      channel: RecoveryChannel;
      commandId: string;
      budgetDecisionId?: string | null;
      detail: string;
    }): Promise<{ checkpoint: RunCheckpoint | null; resolved: boolean }> {
      return transact(pool, async (client) => {
        const updated = await client.query<CheckpointRow>(
          `UPDATE run_recovery_checkpoints
           SET status = 'resolved',
               resolved_command = $4,
               resolved_by = $5,
               resolved_channel = $6,
               resolved_at = clock_timestamp()
           WHERE jira_key = $1 AND run = $2 AND checkpoint_id = $3 AND status = 'waiting'
           RETURNING *`,
          [input.run.jiraKey, input.run.run, input.checkpointId, input.command, input.actor, input.channel],
        );
        if (updated.rows[0]) {
          await client.query(
            `INSERT INTO run_recovery_commands
               (command_id, jira_key, run, checkpoint_id, command, actor, channel, outcome, budget_decision_id, detail)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'accepted', $8, $9)
             ON CONFLICT (command_id) DO NOTHING`,
            [
              input.commandId,
              input.run.jiraKey,
              input.run.run,
              input.checkpointId,
              input.command,
              input.actor,
              input.channel,
              input.budgetDecisionId ?? null,
              input.detail,
            ],
          );
          await client.query(
            `INSERT INTO run_recovery_events
               (jira_key, run, event_type, step_number, step, actor, channel, detail)
             VALUES ($1, $2, 'checkpoint-resolved', $3, $4, $5, $6, $7::jsonb)`,
            [
              input.run.jiraKey,
              input.run.run,
              updated.rows[0].step_number,
              updated.rows[0].step,
              input.actor,
              input.channel,
              JSON.stringify({
                checkpointId: input.checkpointId,
                command: input.command,
                commandId: input.commandId,
                budgetDecisionId: input.budgetDecisionId ?? null,
                detail: input.detail,
              }),
            ],
          );
          return { checkpoint: mapCheckpoint(updated.rows[0]), resolved: true };
        }
        const existing = await client.query<CheckpointRow>(
          `SELECT * FROM run_recovery_checkpoints
           WHERE jira_key = $1 AND run = $2 AND checkpoint_id = $3`,
          [input.run.jiraKey, input.run.run, input.checkpointId],
        );
        return { checkpoint: existing.rows[0] ? mapCheckpoint(existing.rows[0]) : null, resolved: false };
      });
    },

    async readCheckpoint(run: RunKey, checkpointId: string): Promise<RunCheckpoint | null> {
      const { rows } = await pool.query<CheckpointRow>(
        `SELECT * FROM run_recovery_checkpoints
         WHERE jira_key = $1 AND run = $2 AND checkpoint_id = $3`,
        [run.jiraKey, run.run, checkpointId],
      );
      return rows[0] ? mapCheckpoint(rows[0]) : null;
    },

    async readActiveCheckpoint(run: RunKey): Promise<RunCheckpoint | null> {
      const { rows } = await pool.query<CheckpointRow>(
        `SELECT * FROM run_recovery_checkpoints
         WHERE jira_key = $1 AND run = $2 AND status = 'waiting'
         ORDER BY created_at DESC LIMIT 1`,
        [run.jiraKey, run.run],
      );
      return rows[0] ? mapCheckpoint(rows[0]) : null;
    },

    async readLatestCheckpoint(run: RunKey): Promise<RunCheckpoint | null> {
      const { rows } = await pool.query<CheckpointRow>(
        `SELECT * FROM run_recovery_checkpoints
         WHERE jira_key = $1 AND run = $2
         ORDER BY created_at DESC LIMIT 1`,
        [run.jiraKey, run.run],
      );
      return rows[0] ? mapCheckpoint(rows[0]) : null;
    },

    async readCommand(commandId: string): Promise<RecoveryCommandRecord | null> {
      const { rows } = await pool.query<CommandRow>(
        'SELECT * FROM run_recovery_commands WHERE command_id = $1',
        [commandId],
      );
      return rows[0] ? mapCommand(rows[0]) : null;
    },

    async recordCommand(input: {
      commandId: string;
      jiraKey: string;
      run: number;
      checkpointId?: string | null;
      command: RecoveryCommand;
      actor: string;
      channel: RecoveryChannel;
      outcome: 'accepted' | 'duplicate' | 'stale' | 'invalid';
      budgetDecisionId?: string | null;
      detail: string;
    }): Promise<{ record: RecoveryCommandRecord; duplicate: boolean }> {
      const inserted = await pool.query<CommandRow>(
        `INSERT INTO run_recovery_commands
           (command_id, jira_key, run, checkpoint_id, command, actor, channel, outcome, budget_decision_id, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (command_id) DO NOTHING
         RETURNING *`,
        [
          input.commandId,
          input.jiraKey,
          input.run,
          input.checkpointId ?? null,
          input.command,
          input.actor,
          input.channel,
          input.outcome,
          input.budgetDecisionId ?? null,
          input.detail,
        ],
      );
      if (inserted.rows[0]) {
        return { record: mapCommand(inserted.rows[0]), duplicate: false };
      }
      const existing = await pool.query<CommandRow>(
        'SELECT * FROM run_recovery_commands WHERE command_id = $1',
        [input.commandId],
      );
      if (!existing.rows[0]) throw new Error('Could not read existing recovery command');
      return { record: mapCommand(existing.rows[0]), duplicate: true };
    },

    async recordEvent(input: {
      jiraKey: string;
      run: number;
      eventType: RecoveryEventType;
      stepNumber?: number | null;
      step?: string | null;
      actor: string;
      channel: RecoveryChannel | 'workflow';
      detail: Record<string, unknown>;
    }): Promise<void> {
      await pool.query(
        `INSERT INTO run_recovery_events
           (jira_key, run, event_type, step_number, step, actor, channel, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          input.jiraKey,
          input.run,
          input.eventType,
          input.stepNumber ?? null,
          input.step ?? null,
          input.actor,
          input.channel,
          JSON.stringify(input.detail),
        ],
      );
    },

    async readRunRecovery(run: RunKey): Promise<RunRecoverySnapshot> {
      const [checkpoints, commands, events] = await Promise.all([
        pool.query<CheckpointRow>(
          `SELECT * FROM run_recovery_checkpoints
           WHERE jira_key = $1 AND run = $2
           ORDER BY created_at ASC, checkpoint_id ASC`,
          [run.jiraKey, run.run],
        ),
        pool.query<CommandRow>(
          `SELECT * FROM run_recovery_commands
           WHERE jira_key = $1 AND run = $2
           ORDER BY created_at ASC, command_id ASC`,
          [run.jiraKey, run.run],
        ),
        pool.query<EventRow>(
          `SELECT * FROM run_recovery_events
           WHERE jira_key = $1 AND run = $2
           ORDER BY event_id ASC`,
          [run.jiraKey, run.run],
        ),
      ]);
      return {
        jiraKey: run.jiraKey,
        run: run.run,
        checkpoints: checkpoints.rows.map(mapCheckpoint),
        commands: commands.rows.map(mapCommand),
        events: events.rows.map(mapEvent),
      };
    },

    /** True when the reconciler, not a person, requested this transition. Each request matches one webhook event. */
    async consumeReconcilerCorrection({ jiraKey, run, fromStatus, toStatus, eventId }: {
      jiraKey: string; run: number; fromStatus: string; toStatus: string; eventId: string;
    }): Promise<boolean> {
      const { rowCount } = await pool.query(
        `UPDATE jira_status_corrections SET webhook_event_id = $5
         WHERE correction_id = (
           SELECT correction_id FROM jira_status_corrections
           WHERE jira_key = $1 AND run = $2 AND lower(from_status) = lower($3) AND lower(to_status) = lower($4)
             AND requested_at > clock_timestamp() - interval '1 day'
             AND (webhook_event_id IS NULL OR webhook_event_id = $5)
           ORDER BY (webhook_event_id = $5) DESC NULLS LAST, correction_id LIMIT 1
         )`,
        [jiraKey, run, fromStatus, toStatus, eventId],
      );
      return rowCount === 1;
    },

    async allocateReopenRun(input: {
      reopenEventId: string;
      jiraKey: string;
      previousRun: number | null;
      fromStatus: string;
      toStatus: string;
      actor: string;
    }): Promise<{ record: JiraReopenRecord; duplicate: boolean }> {
      return transact(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`jira-reopen:${input.jiraKey}`]);

        const byEventId = await client.query<ReopenRow>(
          'SELECT * FROM jira_task_reopens WHERE reopen_event_id = $1',
          [input.reopenEventId],
        );
        if (byEventId.rows[0]) {
          return { record: mapReopen(byEventId.rows[0]), duplicate: true };
        }

        const latest = await client.query<{ max_started_run: number; max_allocated_run: number }>(
          `SELECT GREATEST(
             COALESCE((SELECT MAX(run) FROM jira_runs WHERE jira_key = $1), 0),
             COALESCE((SELECT MAX(run) FROM lead_dispatches WHERE jira_key = $1), 0),
             COALESCE((SELECT MAX(run) FROM lead_events_with_archive WHERE jira_key = $1), 0)
           )::integer AS max_started_run,
           COALESCE((SELECT MAX(allocated_run) FROM jira_task_reopens WHERE jira_key = $1), 0)::integer AS max_allocated_run`,
          [input.jiraKey],
        );
        const maxStartedRun = latest.rows[0]?.max_started_run ?? 0;
        const maxAllocatedRun = latest.rows[0]?.max_allocated_run ?? 0;
        const maxObservedRun = Math.max(maxStartedRun, maxAllocatedRun);
        const requestedRun = typeof input.previousRun === 'number' ? input.previousRun : null;
        const operatorPreIncremented = maxStartedRun > 0
          && requestedRun !== null
          && requestedRun > maxStartedRun;
        const previousRun = operatorPreIncremented
          ? maxStartedRun
          : (requestedRun ?? maxObservedRun);

        const byPreviousRun = await client.query<ReopenRow>(
          'SELECT * FROM jira_task_reopens WHERE jira_key = $1 AND previous_run = $2',
          [input.jiraKey, previousRun],
        );
        if (byPreviousRun.rows[0]) {
          return { record: mapReopen(byPreviousRun.rows[0]), duplicate: true };
        }

        const allocatedRun = operatorPreIncremented
          ? requestedRun
          : Math.max(maxObservedRun, previousRun) + 1;
        const inserted = await client.query<ReopenRow>(
          `INSERT INTO jira_task_reopens
             (reopen_event_id, jira_key, previous_run, allocated_run, from_status, to_status, actor)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            input.reopenEventId,
            input.jiraKey,
            previousRun,
            allocatedRun,
            input.fromStatus,
            input.toStatus,
            input.actor,
          ],
        );
        await client.query(
          `INSERT INTO run_recovery_events
             (jira_key, run, event_type, actor, channel, detail)
           VALUES ($1, $2, 'jira-reopen-allocated', $3, 'jira', $4::jsonb)`,
          [
            input.jiraKey,
            allocatedRun,
            input.actor,
            JSON.stringify({
              reopenEventId: input.reopenEventId,
              previousRun,
              allocatedRun,
              fromStatus: input.fromStatus,
              toStatus: input.toStatus,
            }),
          ],
        );
        return { record: mapReopen(inserted.rows[0]), duplicate: false };
      });
    },

    async listReopens(jiraKey: string): Promise<JiraReopenRecord[]> {
      const { rows } = await pool.query<ReopenRow>(
        'SELECT * FROM jira_task_reopens WHERE jira_key = $1 ORDER BY allocated_run ASC',
        [jiraKey],
      );
      return rows.map(mapReopen);
    },

    async findStoredRunExecution(run: RunKey): Promise<StoredRunExecution | null> {
      const checkpoint = await pool.query<{ workflow_id: string; execution_id: string }>(
        `SELECT workflow_id, execution_id
         FROM run_recovery_checkpoints
         WHERE jira_key = $1 AND run = $2
         ORDER BY CASE WHEN status = 'waiting' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 1`,
        [run.jiraKey, run.run],
      );
      if (checkpoint.rows[0]) {
        return {
          workflowId: checkpoint.rows[0].workflow_id,
          executionId: checkpoint.rows[0].execution_id,
        };
      }

      const event = await pool.query<{ workflow_id: string; execution_id: string }>(
        `SELECT workflow_id, execution_id
         FROM lead_events_with_archive
         WHERE jira_key = $1 AND run = $2
         ORDER BY occurred_at DESC
         LIMIT 1`,
        [run.jiraKey, run.run],
      );
      if (event.rows[0]) {
        return {
          workflowId: event.rows[0].workflow_id,
          executionId: event.rows[0].execution_id,
        };
      }

      const jiraRun = await pool.query<{ execution_id: string }>(
        `SELECT execution_id
         FROM jira_runs
         WHERE jira_key = $1 AND run = $2
         LIMIT 1`,
        [run.jiraKey, run.run],
      );
      if (jiraRun.rows[0]) {
        return {
          workflowId: `jira-lead/${run.jiraKey}/${run.run}`,
          executionId: jiraRun.rows[0].execution_id,
        };
      }

      const dispatch = await pool.query<{ workflow_id: string }>(
        `SELECT workflow_id
         FROM lead_dispatches
         WHERE jira_key = $1 AND run = $2
         LIMIT 1`,
        [run.jiraKey, run.run],
      );
      if (dispatch.rows[0]) {
        return {
          workflowId: dispatch.rows[0].workflow_id,
          executionId: null,
        };
      }

      return null;
    },

    async findLatestActiveRun(jiraKey: string): Promise<{ run: number; workflowId: string; executionId: string | null } | null> {
      const { rows } = await pool.query<{ run: number; workflow_id: string; execution_id: string | null }>(
        `SELECT starts.run, starts.workflow_id, starts.execution_id
         FROM (
           SELECT run, workflow_id, execution_id::text AS execution_id, 0 AS priority
           FROM run_recovery_checkpoints
           WHERE jira_key = $1 AND status = 'waiting'
           UNION ALL
           SELECT run, ('jira-lead/' || jira_key || '/' || run) AS workflow_id, execution_id::text AS execution_id, 1 AS priority
           FROM jira_runs
           WHERE jira_key = $1
           UNION ALL
           SELECT run, workflow_id, execution_id::text AS execution_id, 2 AS priority
           FROM lead_events_with_archive
           WHERE jira_key = $1 AND step_number = 1
           UNION ALL
           SELECT run, workflow_id, NULL::text AS execution_id, 3 AS priority
           FROM lead_dispatches
           WHERE jira_key = $1
         ) starts
         WHERE EXISTS (
           SELECT 1 FROM run_recovery_checkpoints waiting
           WHERE waiting.jira_key = $1 AND waiting.run = starts.run AND waiting.status = 'waiting'
         ) OR NOT EXISTS (
           SELECT 1 FROM lead_events_with_archive terminal
           WHERE terminal.jira_key = $1 AND terminal.run = starts.run
             AND (terminal.outcome IN ('failed', 'cancelled', 'rejected')
               OR (terminal.step = 'close' AND terminal.outcome = 'succeeded'))
         )
         ORDER BY starts.run DESC, starts.priority ASC
         LIMIT 1`,
        [jiraKey],
      );
      return rows[0]
        ? { run: rows[0].run, workflowId: rows[0].workflow_id, executionId: rows[0].execution_id }
        : null;
    },
  };
}
