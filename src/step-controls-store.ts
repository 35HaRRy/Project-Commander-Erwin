import type { Pool, PoolClient } from 'pg';
import { projectKeyFromJiraKey } from './auth';
import { steps, type RunIdentity, type Step } from './contracts';
import type { ControlScope } from './emergency-controls';
import { effectiveStepRestrictions, type StepRestriction } from './step-controls';

interface RestrictionRow {
  scope: ControlScope;
  scope_key: string;
  type: StepRestriction['type'];
  step: Step | null;
  reason: string | null;
}

async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function readRestrictions(db: Pick<PoolClient, 'query'>, projectKey?: string): Promise<StepRestriction[]> {
  // One statement means the global/project emergency and step controls are read from the same snapshot.
  const { rows } = await db.query<RestrictionRow>(
    `SELECT scope, scope_key, hold_type AS type, NULL::text AS step, reason
       FROM control_holds WHERE status <> 'lifted' AND ($1::text IS NULL OR scope = 'global' OR scope_key = $1)
     UNION ALL
     SELECT scope, scope_key, 'step-disabled', step, reason
       FROM workflow_step_controls WHERE disabled AND ($1::text IS NULL OR scope = 'global' OR scope_key = $1)`,
    [projectKey ?? null],
  );
  return rows.map(row => ({ scope: row.scope, scopeKey: row.scope_key, type: row.type, step: row.step, reason: row.reason }));
}

export function pgStepControlsStore(pool: Pool) {
  return {
    async change(input: { scope: ControlScope; scopeKey: string; step: Step; disabled: boolean; actor: string; reason?: string }) {
      return transaction(pool, async client => {
        const { rows } = await client.query(
          `INSERT INTO workflow_step_controls (scope, scope_key, step, disabled, actor, reason)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (scope, scope_key, step) DO UPDATE SET disabled=EXCLUDED.disabled, actor=EXCLUDED.actor,
             reason=EXCLUDED.reason, updated_at=clock_timestamp()
           WHERE workflow_step_controls.disabled IS DISTINCT FROM EXCLUDED.disabled
              OR workflow_step_controls.reason IS DISTINCT FROM EXCLUDED.reason
           RETURNING *`,
          [input.scope, input.scopeKey, input.step, input.disabled, input.actor, input.reason ?? null],
        );
        if (rows.length) {
          await client.query(
            `INSERT INTO workflow_step_control_events (scope,scope_key,step,disabled,actor,reason)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [input.scope, input.scopeKey, input.step, input.disabled, input.actor, input.reason ?? null],
          );
        }
        return { changed: rows.length > 0, ...input };
      });
    },
    async checkpoint(run: RunIdentity, stepNumber: number, step: Step, checkpoint: number): Promise<{ reasons: StepRestriction[]; transition: boolean }> {
      if (steps[stepNumber - 1] !== step || !Number.isSafeInteger(checkpoint) || checkpoint < 1) throw new Error('Invalid workflow step checkpoint');
      const projectKey = projectKeyFromJiraKey(run.jiraKey);
      return transaction(pool, async client => {
        const reasons = effectiveStepRestrictions(projectKey, step, await readRestrictions(client, projectKey));
        const serialized = JSON.stringify(reasons);
        // A durable checkpoint is inserted only if held. Changes and release are
        // recorded atomically, and activity retries with unchanged reasons are no-ops.
        const { rows } = await client.query(
          `INSERT INTO workflow_step_checkpoints
             (execution_id,checkpoint,workflow_id,jira_key,run,project_key,step,step_number,reasons)
           SELECT $1::uuid,$2,$3,$4,$5,$6,$7,$8,$9::jsonb
           WHERE $9::jsonb <> '[]'::jsonb OR EXISTS (
             SELECT 1 FROM workflow_step_checkpoints WHERE execution_id=$1::uuid AND checkpoint=$2)
           ON CONFLICT (execution_id,checkpoint) DO UPDATE SET reasons=EXCLUDED.reasons,
             updated_at=clock_timestamp()
           WHERE workflow_step_checkpoints.reasons IS DISTINCT FROM EXCLUDED.reasons
           RETURNING execution_id`,
          [run.executionId, checkpoint, run.workflowId, run.jiraKey, run.run, projectKey, step, stepNumber, serialized],
        );
        if (rows.length) await client.query(
          'INSERT INTO workflow_step_checkpoint_events (execution_id,checkpoint,reasons) VALUES ($1,$2,$3::jsonb)',
          [run.executionId, checkpoint, serialized],
        );
        return { reasons, transition: rows.length > 0 };
      });
    },
    async abandon(run: RunIdentity, checkpoint: number) {
      return transaction(pool, async client => {
        const { rows } = await client.query<{ reasons: StepRestriction[] }>(
          `UPDATE workflow_step_checkpoints SET abandoned=true, updated_at=clock_timestamp()
           WHERE execution_id=$1 AND checkpoint=$2 AND NOT abandoned AND reasons <> '[]'::jsonb RETURNING reasons`,
          [run.executionId, checkpoint],
        );
        if (rows.length) await client.query(
          `INSERT INTO workflow_step_checkpoint_events (execution_id,checkpoint,reasons,abandoned) VALUES ($1,$2,$3::jsonb,true)`,
          [run.executionId, checkpoint, JSON.stringify(rows[0].reasons)],
        );
        return rows.length > 0;
      });
    },
    async status(projectKey?: string, allowedProjects?: ReadonlySet<string>) {
      const visible = (key: string) => (!projectKey || projectKey === key) && (!allowedProjects || allowedProjects.has(key));
      const restrictions = (await readRestrictions(pool, projectKey)).filter(row => row.scope === 'global' || visible(row.scopeKey));
      const { rows: waiting } = await pool.query(
        `SELECT execution_id AS "executionId", checkpoint, workflow_id AS "workflowId", jira_key AS "jiraKey",
                run, project_key AS "projectKey", step, step_number AS "stepNumber", reasons,
                waiting_since AS "waitingSince", updated_at AS "updatedAt"
           FROM workflow_step_checkpoints c
          WHERE reasons <> '[]'::jsonb AND NOT abandoned
            AND ($1::text IS NULL OR project_key=$1)
            AND ($2::text[] IS NULL OR project_key=ANY($2))
            AND NOT EXISTS (SELECT 1 FROM run_cancellations r WHERE r.jira_key=c.jira_key AND r.run=c.run)
          ORDER BY waiting_since`,
        [projectKey ?? null, allowedProjects ? [...allowedProjects] : null],
      );
      const keys = new Set<string>(projectKey ? [projectKey] : allowedProjects ?? []);
      const projects = await pool.query<{ project_key: string }>('SELECT project_key FROM project_lifecycle');
      for (const row of projects.rows) if (visible(row.project_key)) keys.add(row.project_key);
      for (const restriction of restrictions) if (restriction.scope === 'project') keys.add(restriction.scopeKey);
      for (const row of waiting) keys.add(row.projectKey);
      return {
        restrictions,
        effectiveProjects: [...keys].sort().map(key => ({
          projectKey: key,
          steps: steps.map(step => ({ step, reasons: effectiveStepRestrictions(key, step, restrictions) })),
        })),
        waiting,
      };
    },
  };
}
