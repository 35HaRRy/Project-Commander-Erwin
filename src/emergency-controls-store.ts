import type { Pool, PoolClient } from 'pg';
import type { RunKey } from './contracts';
import {
  isActiveHold,
  normalizeScopeKey,
  resolveEffectiveProjectControl,
  resolveEmergencyPauseDisplayStatus,
  type ControlAction,
  type ControlHold,
  type ControlHoldEvent,
  type ControlScope,
  type EffectiveProjectControlState,
  type HoldStatus,
  type HoldType,
  type IntakeQueueSource,
  type IntakeQueueStatus,
  type PausedChildStatus,
  type PausedRunChild,
  type PausedRunRecord,
  type PausedRunStatus,
  type QueuedIntakeTask,
  type ResumeChoice,
} from './emergency-controls';
import { projectKeyFromJiraKey } from './auth';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

interface ControlHoldRow {
  scope: ControlScope;
  scope_key: string;
  hold_type: HoldType;
  status: HoldStatus;
  actor: string;
  reason: string | null;
  activated_at: Date;
  paused_at: Date | null;
  lifted_at: Date | null;
  lifted_by: string | null;
  lift_reason: string | null;
  updated_at: Date;
}

interface ControlHoldEventRow {
  event_id: string | number;
  scope: ControlScope;
  scope_key: string;
  control_action: ControlAction | 'drain-completed';
  actor: string;
  reason: string | null;
  detail: Record<string, unknown>;
  created_at: Date;
}

interface PausedRunRow {
  jira_key: string;
  run: number;
  project_key: string;
  workflow_id: string;
  execution_id: string | null;
  hold_scope: ControlScope;
  hold_scope_key: string;
  status: PausedRunStatus;
  checkpoint_step: string | null;
  checkpoint_step_number: number | null;
  checkpoint_detail: string | null;
  paused_by: string;
  pause_reason: string | null;
  requested_at: Date;
  paused_at: Date | null;
  resumed_at: Date | null;
  resumed_by: string | null;
  resume_choice: ResumeChoice | null;
  restarted_run: number | null;
  updated_at: Date;
}

interface PausedRunChildRow {
  parent_jira_key: string;
  parent_run: number;
  child_workflow_id: string;
  subtask_id: string;
  status: PausedChildStatus;
  checkpoint_detail: string | null;
  requested_at: Date;
  paused_at: Date | null;
  resumed_at: Date | null;
  updated_at: Date;
}

interface QueuedIntakeRow {
  jira_key: string;
  run: number;
  project_key: string;
  source: IntakeQueueSource;
  priority: string;
  priority_rank: number;
  blocked_by: string[];
  payload: Record<string, unknown>;
  status: IntakeQueueStatus;
  hold_reason: string;
  last_eligibility_reason: string | null;
  enqueued_at: Date;
  admitted_at: Date | null;
  admitted_workflow_id: string | null;
  admitted_execution_id: string | null;
  updated_at: Date;
}

function toHold(row: ControlHoldRow): ControlHold {
  return {
    scope: row.scope,
    scopeKey: row.scope_key,
    holdType: row.hold_type,
    status: row.status,
    actor: row.actor,
    reason: row.reason,
    activatedAt: row.activated_at.toISOString(),
    pausedAt: row.paused_at?.toISOString() ?? null,
    liftedAt: row.lifted_at?.toISOString() ?? null,
    liftedBy: row.lifted_by,
    liftReason: row.lift_reason,
    updatedAt: row.updated_at.toISOString(),
  };
}

function toEvent(row: ControlHoldEventRow): ControlHoldEvent {
  return {
    eventId: Number(row.event_id),
    scope: row.scope,
    scopeKey: row.scope_key,
    controlAction: row.control_action,
    actor: row.actor,
    reason: row.reason,
    detail: row.detail ?? {},
    createdAt: row.created_at.toISOString(),
  };
}

function toChild(row: PausedRunChildRow): PausedRunChild {
  return {
    parentJiraKey: row.parent_jira_key,
    parentRun: row.parent_run,
    childWorkflowId: row.child_workflow_id,
    subtaskId: row.subtask_id,
    status: row.status,
    checkpointDetail: row.checkpoint_detail,
    requestedAt: row.requested_at.toISOString(),
    pausedAt: row.paused_at?.toISOString() ?? null,
    resumedAt: row.resumed_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString(),
  };
}

function toPausedRun(row: PausedRunRow, children: PausedRunChild[] = []): PausedRunRecord {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    projectKey: row.project_key,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    holdScope: row.hold_scope,
    holdScopeKey: row.hold_scope_key,
    status: row.status,
    checkpointStep: row.checkpoint_step,
    checkpointStepNumber: row.checkpoint_step_number,
    checkpointDetail: row.checkpoint_detail,
    pausedBy: row.paused_by,
    pauseReason: row.pause_reason,
    requestedAt: row.requested_at.toISOString(),
    pausedAt: row.paused_at?.toISOString() ?? null,
    resumedAt: row.resumed_at?.toISOString() ?? null,
    resumedBy: row.resumed_by,
    resumeChoice: row.resume_choice,
    restartedRun: row.restarted_run,
    updatedAt: row.updated_at.toISOString(),
    children,
  };
}

function toQueuedTask(row: QueuedIntakeRow): QueuedIntakeTask {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    projectKey: row.project_key,
    source: row.source,
    priority: row.priority,
    priorityRank: row.priority_rank,
    blockedBy: row.blocked_by ?? [],
    payload: row.payload ?? {},
    status: row.status,
    holdReason: row.hold_reason,
    lastEligibilityReason: row.last_eligibility_reason,
    enqueuedAt: row.enqueued_at.toISOString(),
    admittedAt: row.admitted_at?.toISOString() ?? null,
    admittedWorkflowId: row.admitted_workflow_id,
    admittedExecutionId: row.admitted_execution_id,
    updatedAt: row.updated_at.toISOString(),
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

async function readHoldRow(db: Queryable, scope: ControlScope, scopeKey: string): Promise<ControlHold | null> {
  const { rows } = await db.query<ControlHoldRow>(
    'SELECT * FROM control_holds WHERE scope = $1 AND scope_key = $2',
    [scope, scopeKey],
  );
  return rows[0] ? toHold(rows[0]) : null;
}

async function refreshEmergencyPauseStatusTx(client: PoolClient, scope: ControlScope, scopeKey: string): Promise<ControlHold | null> {
  const hold = await readHoldRow(client, scope, scopeKey);
  if (!hold || hold.holdType !== 'emergency-pause' || hold.status === 'lifted') return hold;

  const { rows: runRows } = scope === 'global'
    ? await client.query<{ status: PausedRunStatus }>(
        `SELECT status FROM paused_runs WHERE status IN ('pausing', 'paused')`,
      )
    : await client.query<{ status: PausedRunStatus }>(
        `SELECT status FROM paused_runs WHERE project_key = $1 AND status IN ('pausing', 'paused')`,
        [scopeKey],
      );

  const { rows: childRows } = scope === 'global'
    ? await client.query<{ status: PausedChildStatus }>(
        `SELECT c.status
         FROM paused_run_children c
         JOIN paused_runs r ON r.jira_key = c.parent_jira_key AND r.run = c.parent_run
         WHERE r.status IN ('pausing', 'paused') AND c.status IN ('pausing', 'paused')`,
      )
    : await client.query<{ status: PausedChildStatus }>(
        `SELECT c.status
         FROM paused_run_children c
         JOIN paused_runs r ON r.jira_key = c.parent_jira_key AND r.run = c.parent_run
         WHERE r.project_key = $1 AND r.status IN ('pausing', 'paused') AND c.status IN ('pausing', 'paused')`,
        [scopeKey],
      );

  const nextStatus = resolveEmergencyPauseDisplayStatus(hold, runRows, childRows);
  if (nextStatus === hold.status) return hold;

  const { rows: updated } = await client.query<ControlHoldRow>(
    `UPDATE control_holds
     SET status = $3,
         paused_at = CASE WHEN $3 = 'paused' THEN COALESCE(paused_at, clock_timestamp()) ELSE NULL END,
         updated_at = clock_timestamp()
     WHERE scope = $1 AND scope_key = $2
     RETURNING *`,
    [scope, scopeKey, nextStatus],
  );
  if (nextStatus === 'paused') {
    await client.query(
      `INSERT INTO control_hold_events (scope, scope_key, control_action, actor, reason, detail)
       VALUES ($1, $2, 'drain-completed', 'system', $3, $4::jsonb)`,
      [scope, scopeKey, 'All affected Runs and children reached safe checkpoints', JSON.stringify({ pausedRuns: runRows.length })],
    );
  }
  return updated[0] ? toHold(updated[0]) : hold;
}

export function pgEmergencyControlsStore(pool: Pool) {
  return {
    async readHold(scope: ControlScope, projectKey?: string | null): Promise<ControlHold | null> {
      const scopeKey = normalizeScopeKey(scope, projectKey);
      return readHoldRow(pool, scope, scopeKey);
    },

    async listActiveHolds(): Promise<ControlHold[]> {
      const { rows } = await pool.query<ControlHoldRow>(
        `SELECT * FROM control_holds WHERE status <> 'lifted' ORDER BY scope ASC, scope_key ASC`,
      );
      return rows.map(toHold);
    },

    async listAllHolds(): Promise<ControlHold[]> {
      const { rows } = await pool.query<ControlHoldRow>(
        'SELECT * FROM control_holds ORDER BY scope ASC, scope_key ASC',
      );
      return rows.map(toHold);
    },

    async effectiveControlForProject(projectKey: string): Promise<EffectiveProjectControlState> {
      const normalized = normalizeScopeKey('project', projectKey);
      const [globalHold, projectHold] = await Promise.all([
        readHoldRow(pool, 'global', 'global'),
        readHoldRow(pool, 'project', normalized),
      ]);
      return resolveEffectiveProjectControl(normalized, globalHold, projectHold);
    },

    async effectiveControlForTask(jiraKey: string): Promise<EffectiveProjectControlState> {
      const projectKey = projectKeyFromJiraKey(jiraKey);
      return this.effectiveControlForProject(projectKey);
    },

    async activateHold(input: {
      scope: ControlScope;
      projectKey?: string | null;
      holdType: HoldType;
      initialStatus?: Exclude<HoldStatus, 'lifted'>;
      actor: string;
      reason?: string;
      detail?: Record<string, unknown>;
    }): Promise<ControlHold> {
      const scopeKey = normalizeScopeKey(input.scope, input.projectKey);
      const status: Exclude<HoldStatus, 'lifted'> = input.initialStatus
        ?? (input.holdType === 'emergency-pause' ? 'pausing' : 'active');
      const reason = input.reason?.trim() || null;

      return transact(pool, async (client) => {
        const { rows } = await client.query<ControlHoldRow>(
          `INSERT INTO control_holds (scope, scope_key, hold_type, status, actor, reason, paused_at, lifted_at, lifted_by, lift_reason, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4 = 'paused' THEN clock_timestamp() ELSE NULL END, NULL, NULL, NULL, clock_timestamp())
           ON CONFLICT (scope, scope_key) DO UPDATE
             SET hold_type = EXCLUDED.hold_type,
                 status = EXCLUDED.status,
                 actor = EXCLUDED.actor,
                 reason = EXCLUDED.reason,
                 activated_at = clock_timestamp(),
                 paused_at = CASE WHEN EXCLUDED.status = 'paused' THEN clock_timestamp() ELSE NULL END,
                 lifted_at = NULL,
                 lifted_by = NULL,
                 lift_reason = NULL,
                 updated_at = clock_timestamp()
           WHERE control_holds.status = 'lifted'
              OR (CASE control_holds.hold_type WHEN 'emergency-stop' THEN 3 WHEN 'emergency-pause' THEN 2 ELSE 1 END)
                 <= (CASE EXCLUDED.hold_type WHEN 'emergency-stop' THEN 3 WHEN 'emergency-pause' THEN 2 ELSE 1 END)
           RETURNING *`,
          [input.scope, scopeKey, input.holdType, status, input.actor.trim(), reason],
        );
        // A lower-severity command must never implicitly lift a stronger hold.
        if (!rows[0]) {
          const preserved = await readHoldRow(client, input.scope, scopeKey);
          if (!preserved) throw new Error('Control hold was not found after a rejected downgrade');
          return preserved;
        }
        await client.query(
          `INSERT INTO control_hold_events (scope, scope_key, control_action, actor, reason, detail)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [input.scope, scopeKey, input.holdType, input.actor.trim(), reason, JSON.stringify(input.detail ?? {})],
        );
        return toHold(rows[0]);
      });
    },

    async liftHold(input: {
      scope: ControlScope;
      projectKey?: string | null;
      actor: string;
      reason?: string;
      detail?: Record<string, unknown>;
    }): Promise<ControlHold | null> {
      const scopeKey = normalizeScopeKey(input.scope, input.projectKey);
      const reason = input.reason?.trim() || null;

      return transact(pool, async (client) => {
        const { rows } = await client.query<ControlHoldRow>(
          `UPDATE control_holds
           SET status = 'lifted',
               lifted_at = clock_timestamp(),
               lifted_by = $3,
               lift_reason = $4,
               updated_at = clock_timestamp()
           WHERE scope = $1 AND scope_key = $2 AND status <> 'lifted'
           RETURNING *`,
          [input.scope, scopeKey, input.actor.trim(), reason],
        );
        await client.query(
          `INSERT INTO control_hold_events (scope, scope_key, control_action, actor, reason, detail)
           VALUES ($1, $2, 'resume', $3, $4, $5::jsonb)`,
          [input.scope, scopeKey, input.actor.trim(), reason, JSON.stringify(input.detail ?? {})],
        );
        return rows[0] ? toHold(rows[0]) : null;
      });
    },

    async recordControlAction(input: {
      actionId: string;
      action: ControlAction;
      actor: string;
      reason?: string;
      detail: Record<string, unknown>;
    }): Promise<void> {
      await pool.query(
        `INSERT INTO control_actions (action_id, action, actor, reason, detail)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (action_id) DO NOTHING`,
        [input.actionId, input.action, input.actor.trim(), input.reason?.trim() || null, JSON.stringify(input.detail)],
      );
    },

    async recordPausedRunRequest(input: {
      jiraKey: string;
      run: number;
      projectKey?: string;
      workflowId: string;
      executionId?: string | null;
      holdScope: ControlScope;
      holdScopeKey: string;
      actor: string;
      reason?: string;
      status?: 'pausing' | 'paused';
      checkpointStep?: string | null;
      checkpointStepNumber?: number | null;
      checkpointDetail?: string | null;
    }): Promise<PausedRunRecord> {
      const projectKey = input.projectKey ?? projectKeyFromJiraKey(input.jiraKey);
      const status = input.status ?? 'pausing';
      const { rows } = await pool.query<PausedRunRow>(
        `INSERT INTO paused_runs (
           jira_key, run, project_key, workflow_id, execution_id,
           hold_scope, hold_scope_key, status,
           checkpoint_step, checkpoint_step_number, checkpoint_detail,
           paused_by, pause_reason, paused_at, updated_at
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11,
           $12, $13, CASE WHEN $8 = 'paused' THEN clock_timestamp() ELSE NULL END, clock_timestamp()
         )
         ON CONFLICT (jira_key, run) DO UPDATE
           SET workflow_id = EXCLUDED.workflow_id,
               execution_id = COALESCE(EXCLUDED.execution_id, paused_runs.execution_id),
               hold_scope = EXCLUDED.hold_scope,
               hold_scope_key = EXCLUDED.hold_scope_key,
               status = CASE
                 WHEN paused_runs.status = 'paused' AND EXCLUDED.status = 'pausing' THEN 'paused'
                 ELSE EXCLUDED.status
               END,
               checkpoint_step = COALESCE(EXCLUDED.checkpoint_step, paused_runs.checkpoint_step),
               checkpoint_step_number = COALESCE(EXCLUDED.checkpoint_step_number, paused_runs.checkpoint_step_number),
               checkpoint_detail = COALESCE(EXCLUDED.checkpoint_detail, paused_runs.checkpoint_detail),
               paused_by = EXCLUDED.paused_by,
               pause_reason = COALESCE(EXCLUDED.pause_reason, paused_runs.pause_reason),
               paused_at = CASE
                 WHEN EXCLUDED.status = 'paused' THEN COALESCE(paused_runs.paused_at, clock_timestamp())
                 ELSE paused_runs.paused_at
               END,
               resumed_at = NULL,
               resumed_by = NULL,
               resume_choice = NULL,
               updated_at = clock_timestamp()
         RETURNING *`,
        [
          input.jiraKey,
          input.run,
          projectKey,
          input.workflowId,
          input.executionId ?? null,
          input.holdScope,
          input.holdScopeKey,
          status,
          input.checkpointStep ?? null,
          input.checkpointStepNumber ?? null,
          input.checkpointDetail ?? null,
          input.actor.trim(),
          input.reason?.trim() || null,
        ],
      );
      return toPausedRun(rows[0]);
    },

    async markRunReachedSafeCheckpoint(input: {
      jiraKey: string;
      run: number;
      workflowId: string;
      executionId?: string | null;
      checkpointStep: string;
      checkpointStepNumber: number;
      checkpointDetail?: string;
      actor?: string;
      reason?: string;
      holdScope?: ControlScope;
      holdScopeKey?: string;
    }): Promise<PausedRunRecord> {
      const projectKey = projectKeyFromJiraKey(input.jiraKey);
      return transact(pool, async (client) => {
        const { rows } = await client.query<PausedRunRow>(
          `INSERT INTO paused_runs (
             jira_key, run, project_key, workflow_id, execution_id,
             hold_scope, hold_scope_key, status,
             checkpoint_step, checkpoint_step_number, checkpoint_detail,
             paused_by, pause_reason, paused_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, 'paused',
             $8, $9, $10,
             $11, $12, clock_timestamp(), clock_timestamp()
           )
           ON CONFLICT (jira_key, run) DO UPDATE
             SET workflow_id = EXCLUDED.workflow_id,
                 execution_id = COALESCE(EXCLUDED.execution_id, paused_runs.execution_id),
                 status = 'paused',
                 checkpoint_step = EXCLUDED.checkpoint_step,
                 checkpoint_step_number = EXCLUDED.checkpoint_step_number,
                 checkpoint_detail = COALESCE(EXCLUDED.checkpoint_detail, paused_runs.checkpoint_detail),
                 paused_at = COALESCE(paused_runs.paused_at, clock_timestamp()),
                 updated_at = clock_timestamp()
           RETURNING *`,
          [
            input.jiraKey,
            input.run,
            projectKey,
            input.workflowId,
            input.executionId ?? null,
            input.holdScope ?? 'global',
            input.holdScopeKey ?? 'global',
            input.checkpointStep,
            input.checkpointStepNumber,
            input.checkpointDetail ?? null,
            input.actor?.trim() || 'system',
            input.reason?.trim() || null,
          ],
        );
        await refreshEmergencyPauseStatusTx(client, 'global', 'global');
        await refreshEmergencyPauseStatusTx(client, 'project', projectKey);
        return toPausedRun(rows[0]);
      });
    },

    async recordChildPauseState(input: {
      parentJiraKey: string;
      parentRun: number;
      childWorkflowId: string;
      subtaskId: string;
      status: PausedChildStatus;
      checkpointDetail?: string;
    }): Promise<PausedRunChild> {
      const projectKey = projectKeyFromJiraKey(input.parentJiraKey);
      return transact(pool, async (client) => {
        const { rows } = await client.query<PausedRunChildRow>(
          `INSERT INTO paused_run_children (
             parent_jira_key, parent_run, child_workflow_id, subtask_id,
             status, checkpoint_detail, paused_at, resumed_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4,
             $5, $6,
             CASE WHEN $5 = 'paused' THEN clock_timestamp() ELSE NULL END,
             CASE WHEN $5 = 'resumed' THEN clock_timestamp() ELSE NULL END,
             clock_timestamp()
           )
           ON CONFLICT (parent_jira_key, parent_run, child_workflow_id) DO UPDATE
             SET status = EXCLUDED.status,
                 checkpoint_detail = COALESCE(EXCLUDED.checkpoint_detail, paused_run_children.checkpoint_detail),
                 paused_at = CASE WHEN EXCLUDED.status = 'paused' THEN COALESCE(paused_run_children.paused_at, clock_timestamp()) ELSE paused_run_children.paused_at END,
                 resumed_at = CASE WHEN EXCLUDED.status = 'resumed' THEN COALESCE(paused_run_children.resumed_at, clock_timestamp()) ELSE NULL END,
                 updated_at = clock_timestamp()
           RETURNING *`,
          [
            input.parentJiraKey,
            input.parentRun,
            input.childWorkflowId,
            input.subtaskId,
            input.status,
            input.checkpointDetail ?? null,
          ],
        );
        await refreshEmergencyPauseStatusTx(client, 'global', 'global');
        await refreshEmergencyPauseStatusTx(client, 'project', projectKey);
        return toChild(rows[0]);
      });
    },

    async markPausedRunResumed(input: {
      jiraKey: string;
      run: number;
      actor: string;
      choice: ResumeChoice;
      restartedRun?: number | null;
    }): Promise<PausedRunRecord | null> {
      if (input.choice === 'keep-paused') {
        const { rows } = await pool.query<PausedRunRow>(
          `UPDATE paused_runs
           SET resume_choice = 'keep-paused', updated_at = clock_timestamp()
           WHERE jira_key = $1 AND run = $2
           RETURNING *`,
          [input.jiraKey, input.run],
        );
        return rows[0] ? toPausedRun(rows[0]) : null;
      }

      const nextStatus: PausedRunStatus = input.choice === 'restart-from-beginning' ? 'restarted' : 'resumed';
      return transact(pool, async (client) => {
        const { rows } = await client.query<PausedRunRow>(
          `UPDATE paused_runs
           SET status = $3,
               resumed_at = clock_timestamp(),
               resumed_by = $4,
               resume_choice = $5,
               restarted_run = COALESCE($6, restarted_run),
               updated_at = clock_timestamp()
           WHERE jira_key = $1 AND run = $2
           RETURNING *`,
          [input.jiraKey, input.run, nextStatus, input.actor.trim(), input.choice, input.restartedRun ?? null],
        );
        await client.query(
          `UPDATE paused_run_children
           SET status = 'resumed', resumed_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE parent_jira_key = $1 AND parent_run = $2 AND status <> 'resumed'`,
          [input.jiraKey, input.run],
        );
        return rows[0] ? toPausedRun(rows[0]) : null;
      });
    },

    async refreshEmergencyPauseStatus(scope: ControlScope, projectKey?: string | null): Promise<ControlHold | null> {
      const scopeKey = normalizeScopeKey(scope, projectKey);
      return transact(pool, (client) => refreshEmergencyPauseStatusTx(client, scope, scopeKey));
    },

    async listPausedRuns(options?: {
      projectKey?: string;
      includeResumed?: boolean;
    }): Promise<PausedRunRecord[]> {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (!options?.includeResumed) {
        conditions.push(`status IN ('pausing', 'paused')`);
      }
      if (options?.projectKey) {
        params.push(options.projectKey.trim().toUpperCase());
        conditions.push(`project_key = $${params.length}`);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await pool.query<PausedRunRow>(
        `SELECT * FROM paused_runs ${where} ORDER BY requested_at ASC, jira_key ASC, run ASC`,
        params,
      );
      if (rows.length === 0) return [];
      const { rows: childRows } = await pool.query<PausedRunChildRow>(
        `SELECT * FROM paused_run_children ORDER BY requested_at ASC, child_workflow_id ASC`,
      );
      const childrenByRun = new Map<string, PausedRunChild[]>();
      for (const row of childRows) {
        const key = `${row.parent_jira_key}#${row.parent_run}`;
        const list = childrenByRun.get(key) ?? [];
        list.push(toChild(row));
        childrenByRun.set(key, list);
      }
      return rows.map((row) => toPausedRun(row, childrenByRun.get(`${row.jira_key}#${row.run}`) ?? []));
    },

    async readPausedRun(key: RunKey): Promise<PausedRunRecord | null> {
      const { rows } = await pool.query<PausedRunRow>(
        'SELECT * FROM paused_runs WHERE jira_key = $1 AND run = $2',
        [key.jiraKey, key.run],
      );
      if (!rows[0]) return null;
      const { rows: childRows } = await pool.query<PausedRunChildRow>(
        'SELECT * FROM paused_run_children WHERE parent_jira_key = $1 AND parent_run = $2 ORDER BY child_workflow_id ASC',
        [key.jiraKey, key.run],
      );
      return toPausedRun(rows[0], childRows.map(toChild));
    },

    async enqueueHeldTask(input: {
      jiraKey: string;
      run: number;
      projectKey?: string;
      source: IntakeQueueSource;
      priority?: string;
      priorityRank?: number;
      blockedBy?: string[];
      payload?: Record<string, unknown>;
      holdReason: string;
    }): Promise<{ task: QueuedIntakeTask; duplicate: boolean }> {
      const projectKey = input.projectKey ?? projectKeyFromJiraKey(input.jiraKey);
      const priority = (input.priority ?? 'medium').toLowerCase();
      const priorityRank = input.priorityRank ?? ({ highest: 0, high: 1, medium: 2, low: 3, lowest: 4 }[priority] ?? 2);
      const blockedBy = [...new Set(input.blockedBy ?? [])];

      const { rows: inserted } = await pool.query<QueuedIntakeRow>(
        `INSERT INTO intake_hold_queue (
           jira_key, run, project_key, source, priority, priority_rank,
           blocked_by, payload, status, hold_reason, last_eligibility_reason, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, 'queued', $9, $9, clock_timestamp())
         ON CONFLICT (jira_key, run) DO NOTHING
         RETURNING *`,
        [
          input.jiraKey,
          input.run,
          projectKey,
          input.source,
          priority,
          priorityRank,
          blockedBy,
          JSON.stringify(input.payload ?? {}),
          input.holdReason,
        ],
      );
      if (inserted[0]) {
        return { task: toQueuedTask(inserted[0]), duplicate: false };
      }

      const { rows: existing } = await pool.query<QueuedIntakeRow>(
        `UPDATE intake_hold_queue
         SET hold_reason = CASE WHEN status IN ('queued', 'deferred') THEN $3 ELSE hold_reason END,
             last_eligibility_reason = CASE WHEN status IN ('queued', 'deferred') THEN $3 ELSE last_eligibility_reason END,
             updated_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2
         RETURNING *`,
        [input.jiraKey, input.run, input.holdReason],
      );
      return { task: toQueuedTask(existing[0]), duplicate: true };
    },

    async listQueuedTasks(options?: {
      projectKey?: string;
      includeSettled?: boolean;
    }): Promise<QueuedIntakeTask[]> {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (!options?.includeSettled) {
        conditions.push(`status IN ('queued', 'deferred')`);
      }
      if (options?.projectKey) {
        params.push(options.projectKey.trim().toUpperCase());
        conditions.push(`project_key = $${params.length}`);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await pool.query<QueuedIntakeRow>(
        `SELECT * FROM intake_hold_queue ${where} ORDER BY priority_rank ASC, enqueued_at ASC, jira_key ASC, run ASC`,
        params,
      );
      return rows.map(toQueuedTask);
    },

    async markQueuedTaskAdmitted(key: RunKey, workflowId: string, executionId: string): Promise<void> {
      await pool.query(
        `UPDATE intake_hold_queue
         SET status = 'admitted',
             admitted_at = clock_timestamp(),
             admitted_workflow_id = $3,
             admitted_execution_id = $4,
             last_eligibility_reason = 'Admitted after hold resume',
             updated_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2`,
        [key.jiraKey, key.run, workflowId, executionId],
      );
    },

    async updateQueuedTaskStatus(
      key: RunKey,
      status: Exclude<IntakeQueueStatus, 'admitted'>,
      reason: string,
    ): Promise<void> {
      await pool.query(
        `UPDATE intake_hold_queue
         SET status = $3,
             last_eligibility_reason = $4,
             updated_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2`,
        [key.jiraKey, key.run, status, reason],
      );
    },

    async listRecentEvents(limit = 30): Promise<ControlHoldEvent[]> {
      const { rows } = await pool.query<ControlHoldEventRow>(
        `SELECT * FROM control_hold_events ORDER BY event_id DESC LIMIT $1`,
        [Math.max(1, Math.min(limit, 200))],
      );
      return rows.map(toEvent);
    },

    async isEmergencyPauseActiveForProject(projectKey: string): Promise<{
      paused: boolean;
      hold: ControlHold | null;
    }> {
      const state = await this.effectiveControlForProject(projectKey);
      if (isActiveHold(state.globalHold) && state.globalHold.holdType === 'emergency-pause') {
        return { paused: true, hold: state.globalHold };
      }
      if (isActiveHold(state.projectHold) && state.projectHold.holdType === 'emergency-pause') {
        return { paused: true, hold: state.projectHold };
      }
      return { paused: false, hold: null };
    },
  };
}

export type EmergencyControlsStore = ReturnType<typeof pgEmergencyControlsStore>;
