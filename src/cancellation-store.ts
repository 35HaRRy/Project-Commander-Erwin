import type { Pool, PoolClient } from 'pg';
import type { RunIdentity, RunKey } from './contracts';

export type CancellationScope = 'run' | 'kill-switch';
export type ArtifactType = 'worktree' | 'branch' | 'pull-request';
export type ArtifactStatus = 'active' | 'cleaned' | 'marked';

export interface CancellationInput extends RunKey {
  workflowId: string;
  executionId: string;
  actor: string;
  reason?: string;
  scope: CancellationScope;
}

export interface RunArtifact {
  artifactType: ArtifactType;
  artifactKey: string;
  status: ArtifactStatus;
  detail: Record<string, unknown>;
  cleanupDetail: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RunCancellation extends CancellationInput {
  requestedAt: string;
  cleanup: Record<string, unknown>;
  cleanupCompletedAt: string | null;
  recoveredAt: string | null;
  recoveryActor: string | null;
  recoveryReason: string | null;
  artifacts: RunArtifact[];
}

interface CancellationRow {
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  actor: string;
  reason: string | null;
  scope: CancellationScope;
  requested_at: Date;
  cleanup: Record<string, unknown>;
  cleanup_completed_at: Date | null;
  recovered_at: Date | null;
  recovery_actor: string | null;
  recovery_reason: string | null;
}

interface ArtifactRow {
  artifact_type: ArtifactType;
  artifact_key: string;
  status: ArtifactStatus;
  detail: Record<string, unknown>;
  cleanup_detail: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

function artifact(row: ArtifactRow): RunArtifact {
  return {
    artifactType: row.artifact_type,
    artifactKey: row.artifact_key,
    status: row.status,
    detail: row.detail ?? {},
    cleanupDetail: row.cleanup_detail ?? {},
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function cancellation(row: CancellationRow, artifacts: RunArtifact[] = []): RunCancellation {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    actor: row.actor,
    ...(row.reason === null ? {} : { reason: row.reason }),
    scope: row.scope,
    requestedAt: row.requested_at.toISOString(),
    cleanup: row.cleanup ?? {},
    cleanupCompletedAt: row.cleanup_completed_at?.toISOString() ?? null,
    recoveredAt: row.recovered_at?.toISOString() ?? null,
    recoveryActor: row.recovery_actor,
    recoveryReason: row.recovery_reason,
    artifacts,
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

async function artifactsFor(db: Queryable, run: RunKey): Promise<RunArtifact[]> {
  const { rows } = await db.query<ArtifactRow>(
    `SELECT artifact_type, artifact_key, status, detail, cleanup_detail, created_at, updated_at
     FROM run_artifacts WHERE jira_key = $1 AND run = $2
     ORDER BY artifact_type, artifact_key`,
    [run.jiraKey, run.run],
  );
  return rows.map(artifact);
}

async function cleanupActiveArtifacts(
  client: PoolClient,
  run: RunKey,
  cause: 'cancelled' | 'failed',
  actor?: string,
): Promise<RunArtifact[]> {
  const { rows } = await client.query<ArtifactRow & { jira_key: string; run: number }>(
    `SELECT jira_key, run, artifact_type, artifact_key, status, detail, cleanup_detail, created_at, updated_at
     FROM run_artifacts WHERE jira_key = $1 AND run = $2 AND status = 'active'
     ORDER BY artifact_type, artifact_key FOR UPDATE`,
    [run.jiraKey, run.run],
  );
  for (const row of rows) {
    const status: Exclude<ArtifactStatus, 'active'> = 'marked';
    const cleanupDetail = {
      evidencePreserved: true,
      cleanupCause: cause,
      cleanupActor: actor ?? null,
      cleanupAction: 'marked-for-human-cleanup',
    };
    await client.query(
      `UPDATE run_artifacts
       SET status = $4, cleanup_detail = COALESCE(cleanup_detail, '{}'::jsonb) || $5::jsonb, updated_at = clock_timestamp()
       WHERE jira_key = $1 AND run = $2 AND artifact_type = $3 AND artifact_key = $6 AND status = 'active'`,
      [run.jiraKey, run.run, row.artifact_type, status, JSON.stringify(cleanupDetail), row.artifact_key],
    );
  }
  return artifactsFor(client, run);
}


async function readCancellationRecord(pool: Pool, run: RunKey): Promise<RunCancellation | null> {
  const { rows } = await pool.query<CancellationRow>(
    'SELECT * FROM run_cancellations WHERE jira_key = $1 AND run = $2',
    [run.jiraKey, run.run],
  );
  if (!rows[0]) return null;
  return cancellation(rows[0], await artifactsFor(pool, run));
}

export function pgCancellationStore(pool: Pool) {
  return {
    async requestCancellation(input: CancellationInput): Promise<{ record: RunCancellation; duplicate: boolean }> {
      if (!input.actor.trim()) throw new Error('Cancellation requires a human actor');
      return transact(pool, async (client) => {
        // Budget reservations use the same short-lived Run lock, so a reservation either commits before
        // cancellation is visible (and cleanup settles it) or observes the cancellation and never commits.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), $2)', [input.jiraKey, input.run]);
        const inserted = await client.query<CancellationRow>(
          `INSERT INTO run_cancellations
             (jira_key, run, workflow_id, execution_id, actor, reason, scope)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (jira_key, run) DO NOTHING RETURNING *`,
          [input.jiraKey, input.run, input.workflowId, input.executionId, input.actor,
            input.reason?.trim() || null, input.scope],
        );
        if (inserted.rows[0]) {
          return { record: cancellation(inserted.rows[0], await artifactsFor(client, input)), duplicate: false };
        }
        const existing = await client.query<CancellationRow>(
          'SELECT * FROM run_cancellations WHERE jira_key = $1 AND run = $2',
          [input.jiraKey, input.run],
        );
        if (!existing.rows[0]) throw new Error('Cancellation conflict could not be read');
        return { record: cancellation(existing.rows[0], await artifactsFor(client, input)), duplicate: true };
      });
    },

    async escalateCancellationToKillSwitch(run: RunKey): Promise<RunCancellation> {
      await pool.query(
        `UPDATE run_cancellations SET scope = 'kill-switch'
         WHERE jira_key = $1 AND run = $2 AND scope = 'run'`,
        [run.jiraKey, run.run],
      );
      const record = await readCancellationRecord(pool, run);
      if (!record) throw new Error('Cancellation escalation could not be read');
      return record;
    },

    async attachCancellationExecution(run: RunKey, executionId: string): Promise<void> {
      await pool.query(
        'UPDATE run_cancellations SET execution_id = $3 WHERE jira_key = $1 AND run = $2',
        [run.jiraKey, run.run, executionId],
      );
    },

    async escalateIncompleteRunCancellationsToKillSwitch(): Promise<void> {
      await pool.query(
        `UPDATE run_cancellations SET scope = 'kill-switch'
         WHERE scope = 'run' AND cleanup_completed_at IS NULL AND recovered_at IS NULL`,
      );
    },

    async deleteCancellation(run: RunKey): Promise<void> {
      await pool.query('DELETE FROM run_cancellations WHERE jira_key = $1 AND run = $2', [run.jiraKey, run.run]);
    },

    async readCancellation(run: RunKey): Promise<RunCancellation | null> {
      return readCancellationRecord(pool, run);
    },

    async unrecoveredKillSwitchForTask(jiraKey: string): Promise<RunCancellation | null> {
      const { rows } = await pool.query<CancellationRow>(
        `SELECT * FROM run_cancellations
         WHERE jira_key = $1 AND scope = 'kill-switch' AND recovered_at IS NULL
         ORDER BY requested_at LIMIT 1`,
        [jiraKey],
      );
      if (!rows[0]) return null;
      return cancellation(rows[0], await artifactsFor(pool, { jiraKey: rows[0].jira_key, run: rows[0].run }));
    },

    async recoverTask(jiraKey: string, actor: string, reason?: string): Promise<number> {
      const { rowCount } = await pool.query(
        `UPDATE run_cancellations
         SET recovered_at = clock_timestamp(), recovery_actor = $2, recovery_reason = $3
         WHERE jira_key = $1 AND scope = 'kill-switch' AND recovered_at IS NULL`,
        [jiraKey, actor, reason?.trim() || null],
      );
      return rowCount ?? 0;
    },

    async recordControlAction(input: {
      actionId: string;
      actor: string;
      reason?: string;
      detail: Record<string, unknown>;
    }): Promise<void> {
      await pool.query(
        `INSERT INTO control_actions (action_id, action, actor, reason, detail)
         VALUES ($1, 'kill-switch', $2, $3, $4::jsonb) ON CONFLICT (action_id) DO NOTHING`,
        [input.actionId, input.actor, input.reason?.trim() || null, JSON.stringify(input.detail)],
      );
    },

    async activeLeadRuns(): Promise<Array<RunKey & { workflowId: string }>> {
      const { rows } = await pool.query<{
        jira_key: string; run: number; workflow_id: string;
      }>(
        `SELECT starts.jira_key, starts.run, starts.workflow_id
         FROM (
           SELECT jira_key, run, workflow_id FROM lead_dispatches
           UNION
           SELECT jira_key, run, workflow_id FROM lead_events_with_archive WHERE step_number = 1
         ) starts
         WHERE NOT EXISTS (
           SELECT 1 FROM lead_events_with_archive terminal
           WHERE terminal.jira_key = starts.jira_key AND terminal.run = starts.run
             AND (terminal.outcome IN ('failed', 'cancelled', 'rejected')
               OR (terminal.step = 'close' AND terminal.outcome = 'succeeded'))
         )`,
      );
      return rows.map((row) => ({
        jiraKey: row.jira_key,
        run: row.run,
        workflowId: row.workflow_id,
      }));
    },

    async registerLeadDispatch(run: RunKey & { workflowId: string }): Promise<void> {
      await pool.query(
        `INSERT INTO lead_dispatches (jira_key, run, workflow_id)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [run.jiraKey, run.run, run.workflowId],
      );
    },

    async deleteLeadDispatch(run: RunKey): Promise<void> {
      await pool.query('DELETE FROM lead_dispatches WHERE jira_key = $1 AND run = $2', [run.jiraKey, run.run]);
    },

    async registerRunArtifact(
      run: RunKey,
      artifactType: ArtifactType,
      artifactKey: string,
      detail: Record<string, unknown> = {},
    ): Promise<void> {
      await pool.query(
        `INSERT INTO run_artifacts (jira_key, run, artifact_type, artifact_key, status, detail)
         VALUES ($1, $2, $3, $4, 'active', $5::jsonb)
         ON CONFLICT (jira_key, run, artifact_type, artifact_key) DO NOTHING`,
        [run.jiraKey, run.run, artifactType, artifactKey, JSON.stringify(detail)],
      );
    },

    async completeCancellation(run: RunIdentity): Promise<RunCancellation> {
      return transact(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), $2)', [run.jiraKey, run.run]);
        const existing = await client.query<CancellationRow>(
          'SELECT * FROM run_cancellations WHERE jira_key = $1 AND run = $2 FOR UPDATE',
          [run.jiraKey, run.run],
        );
        let row = existing.rows[0];
        if (!row) {
          const inserted = await client.query<CancellationRow>(
            `INSERT INTO run_cancellations
               (jira_key, run, workflow_id, execution_id, actor, reason, scope)
             VALUES ($1, $2, $3, $4, 'temporal-operator', 'Cancellation requested outside the control API', 'run')
             RETURNING *`,
            [run.jiraKey, run.run, run.workflowId, run.executionId],
          );
          row = inserted.rows[0];
        }
        const artifacts = await cleanupActiveArtifacts(client, run, 'cancelled', row.actor);
        const cleanup = {
          artifactCount: artifacts.length,
          cleanedCount: artifacts.filter(({ status }) => status === 'cleaned').length,
          markedCount: artifacts.filter(({ status }) => status === 'marked').length,
          evidencePreserved: true,
        };
        const updated = await client.query<CancellationRow>(
          `UPDATE run_cancellations
           SET cleanup = $3::jsonb, cleanup_completed_at = COALESCE(cleanup_completed_at, clock_timestamp())
           WHERE jira_key = $1 AND run = $2 RETURNING *`,
          [run.jiraKey, run.run, JSON.stringify(cleanup)],
        );
        return cancellation(updated.rows[0] ?? row, artifacts);
      });
    },

    async cleanupFailedRun(run: RunKey): Promise<RunArtifact[]> {
      return transact(pool, async (client) => cleanupActiveArtifacts(client, run, 'failed'));
    },
  };
}
