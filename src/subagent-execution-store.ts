import type { Pool } from 'pg';
import { projectKeyFromJiraKey } from './auth';
import { readAppsPolicies } from './apps-defaults-store';
import type { RunIdentity, RunKey } from './contracts';
import type { SubagentExecutionSchedule, SubagentScheduleItem } from './subagent-execution';
import { validateSubagentSchedule, applySubagentScheduleCaps } from './subagent-execution';

export type SubagentExecutionStatus = 'running' | 'succeeded' | 'failed';
export type SubagentChildStatus = 'pending' | 'running' | 'implemented' | 'succeeded' | 'failed';
export type SubagentReviewStatus = 'not-required' | 'pending' | 'approved' | 'rejected';

export interface SubagentChildRunRecord {
  subtaskId: string;
  ordinal: number;
  group: number;
  workflowId: string | null;
  executionId: string | null;
  files: string[];
  module: string | null;
  dependsOn: string[];
  needsSeparateContext: boolean;
  writeKeys: string[];
  estimatedCostMicros: number;
  actualCostMicros: number | null;
  requiresReview: boolean;
  reviewStatus: SubagentReviewStatus;
  status: SubagentChildStatus;
  attemptCount: number;
  detail: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface SubagentExecutionRunRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  mode: 'subagent-driven';
  reasons: string[];
  parentBudgetMicros: number;
  totalEstimatedCostMicros: number;
  schedule: SubagentExecutionSchedule;
  status: SubagentExecutionStatus;
  detail: string | null;
  createdAt: string;
  completedAt: string | null;
  children: SubagentChildRunRecord[];
}

export interface StartSubagentExecutionInput {
  mode: 'subagent-driven';
  reasons: string[];
  schedule: SubagentExecutionSchedule;
}

export interface FinishChildImplementationInput {
  status: 'implemented' | 'failed';
  actualCostMicros: number;
  detail: string;
}

export interface FinishChildReviewInput {
  status: 'approved' | 'rejected';
  detail: string;
}

export interface StartSubagentExecutionOptions {
  overwrite?: boolean;
  generation?: number;
}

export interface SubagentExecutionStore {
  startRun(
    run: RunIdentity,
    input: StartSubagentExecutionInput,
    options?: StartSubagentExecutionOptions,
  ): Promise<SubagentExecutionRunRecord>;
  readRun(run: RunKey): Promise<SubagentExecutionRunRecord | null>;
  readChild(run: RunKey, subtaskId: string): Promise<SubagentChildRunRecord | null>;
  markChildStarted(run: RunKey, subtaskId: string, child: { workflowId: string; executionId: string }, attempt: number): Promise<SubagentChildRunRecord>;
  finishChildImplementation(run: RunKey, subtaskId: string, input: FinishChildImplementationInput): Promise<SubagentChildRunRecord>;
  finishChildReview(run: RunKey, subtaskId: string, input: FinishChildReviewInput): Promise<SubagentChildRunRecord>;
  cancelRun(run: RunKey, detail: string): Promise<SubagentExecutionRunRecord | null>;
  finishRun(run: RunKey, status: Exclude<SubagentExecutionStatus, 'running'>, detail: string): Promise<SubagentExecutionRunRecord>;
}

function requireDetail(detail: string, label: string): void {
  if (typeof detail !== 'string' || !detail.trim() || detail.length > 2000) {
    throw new Error(`${label} must be a nonempty string of at most 2000 characters.`);
  }
}

function validateStartInput(input: StartSubagentExecutionInput): void {
  if (input.mode !== 'subagent-driven') throw new Error('Subagent execution mode must be subagent-driven.');
  if (!Array.isArray(input.reasons) || input.reasons.some((reason) => typeof reason !== 'string' || !reason.trim())) {
    throw new Error('Subagent execution mode reasons must be nonempty strings.');
  }
  validateSubagentSchedule(input.schedule);
  if (input.schedule.totalEstimatedCostMicros > input.schedule.parentBudgetMicros) {
    throw new Error('Subagent child allocations exceed the parent budget.');
  }
}

function validatePositiveMicros(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer number of micros.`);
}

function childFromItem(item: SubagentScheduleItem): SubagentChildRunRecord {
  return {
    subtaskId: item.id,
    ordinal: item.ordinal,
    group: item.group,
    workflowId: null,
    executionId: null,
    files: [...item.files],
    module: item.module,
    dependsOn: [...item.dependsOn],
    needsSeparateContext: item.needsSeparateContext,
    writeKeys: [...item.writeKeys],
    estimatedCostMicros: item.estimatedCostMicros,
    actualCostMicros: null,
    requiresReview: item.requiresReview,
    reviewStatus: item.requiresReview ? 'pending' : 'not-required',
    status: 'pending',
    attemptCount: 0,
    detail: null,
    startedAt: null,
    completedAt: null,
  };
}

function parentRecord(run: RunIdentity, input: StartSubagentExecutionInput, now: string): SubagentExecutionRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    mode: input.mode,
    reasons: [...input.reasons],
    parentBudgetMicros: input.schedule.parentBudgetMicros,
    totalEstimatedCostMicros: input.schedule.totalEstimatedCostMicros,
    schedule: structuredClone(input.schedule),
    status: 'running',
    detail: null,
    createdAt: now,
    completedAt: null,
    children: input.schedule.items.map(childFromItem),
  };
}

function ensureChild(record: SubagentExecutionRunRecord, subtaskId: string): SubagentChildRunRecord {
  const child = record.children.find((item) => item.subtaskId === subtaskId);
  if (!child) throw new Error(`No subagent child exists for subtask '${subtaskId}'.`);
  return child;
}

function finishImplementation(child: SubagentChildRunRecord, input: FinishChildImplementationInput, now: string): void {
  if (child.status === 'failed') {
    if (input.status === 'failed' && child.actualCostMicros === input.actualCostMicros) return;
    throw new Error(`Subagent child '${child.subtaskId}' has already failed and cannot complete implementation.`);
  }
  if (child.attemptCount < 1) throw new Error(`Subagent child '${child.subtaskId}' cannot finish before it starts.`);
  validatePositiveMicros(input.actualCostMicros, 'Child actual cost');
  requireDetail(input.detail, 'Child implementation detail');
  if (input.actualCostMicros > child.estimatedCostMicros) {
    throw new Error(`Subagent child '${child.subtaskId}' exceeded its parent-budget allocation.`);
  }
  if (child.actualCostMicros !== null && child.actualCostMicros !== input.actualCostMicros) {
    throw new Error(`Subagent child '${child.subtaskId}' already has different implementation evidence.`);
  }
  child.actualCostMicros = input.actualCostMicros;
  child.detail = input.detail;
  child.completedAt = child.completedAt ?? now;
  if (input.status === 'failed') {
    child.status = 'failed';
  } else {
    child.status = child.requiresReview ? 'implemented' : 'succeeded';
  }
}

function finishReview(child: SubagentChildRunRecord, input: FinishChildReviewInput, now: string): void {
  requireDetail(input.detail, 'Child review detail');
  if (!child.requiresReview) throw new Error(`Subagent child '${child.subtaskId}' does not require review.`);
  if (child.reviewStatus === 'approved' || child.reviewStatus === 'rejected') {
    if (child.reviewStatus !== input.status) throw new Error(`Subagent child '${child.subtaskId}' already has a different review result.`);
    return;
  }
  child.reviewStatus = input.status;
  child.detail = input.detail;
  child.completedAt = now;
  child.status = input.status === 'approved' ? 'succeeded' : 'failed';
}

function cancellationBeforeStartDetail(actor: string): string {
  const detail = `Run cancelled by ${actor} before subagent execution preparation completed`;
  return detail.length <= 2000 ? detail : `${detail.slice(0, 1950)}… [truncated]`;
}

function cancelRecord(record: SubagentExecutionRunRecord, detail: string, now: string): void {
  if (record.status !== 'running') return;
  record.status = 'failed';
  record.detail = detail;
  record.completedAt = record.completedAt ?? now;
  for (const child of record.children) {
    if (child.status !== 'pending' && child.status !== 'running' && child.status !== 'implemented') continue;
    child.status = 'failed';
    child.detail = detail;
    child.completedAt = child.completedAt ?? now;
  }
}

interface ChildRow {
  subtaskId: string;
  ordinal: number;
  group: number;
  workflowId: string | null;
  executionId: string | null;
  files: string[];
  module: string | null;
  dependsOn: string[];
  needsSeparateContext: boolean;
  writeKeys: string[];
  estimatedCostMicros: string | number;
  actualCostMicros: string | number | null;
  requiresReview: boolean;
  reviewStatus: SubagentReviewStatus;
  status: SubagentChildStatus;
  attemptCount: number;
  detail: string | null;
  startedAt: Date | string | null;
  completedAt: Date | string | null;
}

interface RunRow {
  workflowId: string;
  executionId: string;
  mode: 'subagent-driven';
  reasons: string[];
  parentBudgetMicros: string | number;
  totalEstimatedCostMicros: string | number;
  schedule: SubagentExecutionSchedule;
  status: SubagentExecutionStatus;
  detail: string | null;
  createdAt: Date | string;
  completedAt: Date | string | null;
}

const timestamp = (value: Date | string | null): string | null => value instanceof Date ? value.toISOString() : value;
const numberValue = (value: string | number | null): number | null => value === null ? null : Number(value);

function rowToChild(row: ChildRow): SubagentChildRunRecord {
  return {
    ...row,
    estimatedCostMicros: Number(row.estimatedCostMicros),
    actualCostMicros: numberValue(row.actualCostMicros),
    startedAt: timestamp(row.startedAt),
    completedAt: timestamp(row.completedAt),
  };
}

function rowToRecord(row: RunRow, children: ChildRow[], run: RunKey): SubagentExecutionRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflowId,
    executionId: row.executionId,
    mode: row.mode,
    reasons: row.reasons,
    parentBudgetMicros: Number(row.parentBudgetMicros),
    totalEstimatedCostMicros: Number(row.totalEstimatedCostMicros),
    schedule: row.schedule,
    status: row.status,
    detail: row.detail,
    createdAt: timestamp(row.createdAt) as string,
    completedAt: timestamp(row.completedAt),
    children: children.map(rowToChild),
  };
}

const parentColumns = `workflow_id AS "workflowId", execution_id AS "executionId", mode, reasons,
  parent_budget_micros AS "parentBudgetMicros", total_estimated_cost_micros AS "totalEstimatedCostMicros",
  schedule, status, detail, created_at AS "createdAt", completed_at AS "completedAt"`;
const childColumns = `subtask_id AS "subtaskId", ordinal, group_number AS "group", child_workflow_id AS "workflowId",
  child_execution_id AS "executionId", files, module, depends_on AS "dependsOn", needs_separate_context AS "needsSeparateContext",
  write_keys AS "writeKeys", estimated_cost_micros AS "estimatedCostMicros", actual_cost_micros AS "actualCostMicros",
  requires_review AS "requiresReview", review_status AS "reviewStatus", status, attempt_count AS "attemptCount",
  detail, started_at AS "startedAt", completed_at AS "completedAt"`;

export function pgSubagentExecutionStore(pool: Pool): SubagentExecutionStore {
  async function latestGeneration(run: RunKey): Promise<number | null> {
    const { rows } = await pool.query<{ max_gen: number | null }>(
      'SELECT MAX(generation) AS max_gen FROM subagent_execution_runs WHERE jira_key = $1 AND run = $2',
      [run.jiraKey, run.run],
    );
    return rows[0]?.max_gen ?? null;
  }

  async function readChildren(run: RunKey, generation: number): Promise<ChildRow[]> {
    const { rows } = await pool.query<ChildRow>(
      `SELECT ${childColumns} FROM subagent_child_runs WHERE jira_key = $1 AND run = $2 AND generation = $3 ORDER BY ordinal`,
      [run.jiraKey, run.run, generation],
    );
    return rows;
  }

  async function readRun(run: RunKey): Promise<SubagentExecutionRunRecord | null> {
    const { rows } = await pool.query<RunRow & { generation: number }>(
      `SELECT ${parentColumns}, generation FROM subagent_execution_runs WHERE jira_key = $1 AND run = $2 ORDER BY generation DESC LIMIT 1`,
      [run.jiraKey, run.run],
    );
    if (!rows[0]) return null;
    return rowToRecord(rows[0], await readChildren(run, rows[0].generation), run);
  }

  async function readChild(run: RunKey, subtaskId: string): Promise<SubagentChildRunRecord | null> {
    const generation = await latestGeneration(run);
    if (generation === null) return null;
    const { rows } = await pool.query<ChildRow>(
      `SELECT ${childColumns} FROM subagent_child_runs WHERE jira_key = $1 AND run = $2 AND generation = $3 AND subtask_id = $4`,
      [run.jiraKey, run.run, generation, subtaskId],
    );
    return rows[0] ? rowToChild(rows[0]) : null;
  }

  async function requireRecord(run: RunKey): Promise<SubagentExecutionRunRecord> {
    const record = await readRun(run);
    if (!record) throw new Error(`No subagent execution exists for ${run.jiraKey} Run ${run.run}`);
    return record;
  }

  return {
    async startRun(run, input, options) {
      validateStartInput(input);
      const overwrite = options?.overwrite === true;
      const explicitGeneration = options?.generation;
      if (explicitGeneration !== undefined && (!Number.isInteger(explicitGeneration) || explicitGeneration < 0)) {
        throw new Error('Subagent execution generation must be a non-negative integer.');
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const projectKey = projectKeyFromJiraKey(run.jiraKey);
        const policy = (await readAppsPolicies(client, [projectKey])).get(projectKey)!;
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), $2)', [run.jiraKey, run.run]);
        const { rows: maxRows } = await client.query<{ max_gen: number | null }>(
          'SELECT MAX(generation) AS max_gen FROM subagent_execution_runs WHERE jira_key = $1 AND run = $2',
          [run.jiraKey, run.run],
        );
        const existingMax = maxRows[0]?.max_gen ?? null;
        const generation = explicitGeneration !== undefined
          ? explicitGeneration
          : (existingMax === null ? 0 : (overwrite ? existingMax + 1 : existingMax));
        // A retry must not add children or alter a previously admitted generation.
        const admitted = await client.query(
          'SELECT 1 FROM subagent_execution_runs WHERE jira_key=$1 AND run=$2 AND generation=$3',
          [run.jiraKey, run.run, generation],
        );
        if (admitted.rowCount) {
          await client.query('COMMIT');
          return requireRecord(run);
        }
        // On a fresh generation constrain the schedule atomically while the
        // current Apps policy read lock is held. Existing evidence is immutable.
        const cappedInput = { ...input, schedule: applySubagentScheduleCaps(input.schedule, {
          maxChildren: policy.maxChildren.value ?? 100, childConcurrency: policy.childConcurrency.value ?? 100,
        }) };
        const record = parentRecord(run, cappedInput, new Date().toISOString());
        const { rows: cancellations } = await client.query<{ actor: string }>(
          'SELECT actor FROM run_cancellations WHERE jira_key = $1 AND run = $2',
          [run.jiraKey, run.run],
        );
        const cancellationDetail = cancellations[0] ? cancellationBeforeStartDetail(cancellations[0].actor) : null;
        const initialStatus = cancellationDetail ? 'failed' : 'running';
        const initialChildStatus = cancellationDetail ? 'failed' : 'pending';
        await client.query(
          `INSERT INTO subagent_execution_runs
            (jira_key, run, generation, workflow_id, execution_id, mode, reasons, parent_budget_micros,
             total_estimated_cost_micros, schedule, status, detail, created_at, completed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb,$11,$12,clock_timestamp(),
             CASE WHEN $11 = 'failed' THEN clock_timestamp() ELSE NULL END)
           ON CONFLICT (jira_key, run, generation) DO NOTHING`,
          [run.jiraKey, run.run, generation, run.workflowId, run.executionId, input.mode, JSON.stringify(input.reasons),
            cappedInput.schedule.parentBudgetMicros, cappedInput.schedule.totalEstimatedCostMicros, JSON.stringify(cappedInput.schedule),
            initialStatus, cancellationDetail],
        );
        for (const child of record.children) {
          await client.query(
            `INSERT INTO subagent_child_runs
              (jira_key, run, generation, subtask_id, ordinal, group_number, files, module, depends_on,
               needs_separate_context, write_keys, estimated_cost_micros, requires_review, review_status, status,
               detail, completed_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11::jsonb,$12,$13,$14,$15,$16,
               CASE WHEN $15 = 'failed' THEN clock_timestamp() ELSE NULL END)
             ON CONFLICT (jira_key, run, generation, subtask_id) DO NOTHING`,
            [run.jiraKey, run.run, generation, child.subtaskId, child.ordinal, child.group, JSON.stringify(child.files), child.module,
              JSON.stringify(child.dependsOn), child.needsSeparateContext, JSON.stringify(child.writeKeys),
              child.estimatedCostMicros, child.requiresReview, child.reviewStatus, initialChildStatus, cancellationDetail],
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return requireRecord(run);
    },
    readRun,
    readChild,
    async markChildStarted(run, subtaskId, child, attempt) {
      validatePositiveMicros(attempt, 'Child attempt');
      const generation = await latestGeneration(run);
      if (generation === null) throw new Error(`No subagent child exists for subtask '${subtaskId}'.`);
      const { rows } = await pool.query<ChildRow>(
        `UPDATE subagent_child_runs
         SET child_workflow_id = $5, child_execution_id = $6,
             attempt_count = GREATEST(attempt_count, $7),
             status = CASE WHEN status IN ('pending', 'running') THEN 'running' ELSE status END,
             started_at = COALESCE(started_at, clock_timestamp())
         WHERE jira_key = $1 AND run = $2 AND generation = $3 AND subtask_id = $4
         RETURNING ${childColumns}`,
        [run.jiraKey, run.run, generation, subtaskId, child.workflowId, child.executionId, attempt],
      );
      if (!rows[0]) throw new Error(`No subagent child exists for subtask '${subtaskId}'.`);
      return rowToChild(rows[0]);
    },
    async finishChildImplementation(run, subtaskId, input) {
      const generation = await latestGeneration(run);
      const record = await requireRecord(run);
      const child = ensureChild(record, subtaskId);
      finishImplementation(child, input, new Date().toISOString());
      await pool.query(
        `UPDATE subagent_child_runs
         SET actual_cost_micros = $5, detail = $6, status = $7, completed_at = COALESCE(completed_at, clock_timestamp())
         WHERE jira_key = $1 AND run = $2 AND generation = $3 AND subtask_id = $4`,
        [run.jiraKey, run.run, generation ?? 0, subtaskId, child.actualCostMicros, child.detail, child.status],
      );
      const stored = await readChild(run, subtaskId);
      if (!stored) throw new Error(`Failed to read subagent child '${subtaskId}'.`);
      return stored;
    },
    async finishChildReview(run, subtaskId, input) {
      const generation = await latestGeneration(run);
      const record = await requireRecord(run);
      const child = ensureChild(record, subtaskId);
      finishReview(child, input, new Date().toISOString());
      await pool.query(
        `UPDATE subagent_child_runs
         SET review_status = $5, detail = $6, status = $7, completed_at = COALESCE(completed_at, clock_timestamp())
         WHERE jira_key = $1 AND run = $2 AND generation = $3 AND subtask_id = $4`,
        [run.jiraKey, run.run, generation ?? 0, subtaskId, child.reviewStatus, child.detail, child.status],
      );
      const stored = await readChild(run, subtaskId);
      if (!stored) throw new Error(`Failed to read subagent child '${subtaskId}'.`);
      return stored;
    },
    async cancelRun(run, detail) {
      requireDetail(detail, 'Subagent execution cancellation detail');
      const generation = await latestGeneration(run);
      const existing = await readRun(run);
      if (!existing || generation === null) return null;
      if (existing.status !== 'running') return existing;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE subagent_execution_runs
           SET status = 'failed', detail = $4, completed_at = COALESCE(completed_at, clock_timestamp())
           WHERE jira_key = $1 AND run = $2 AND generation = $3 AND status = 'running'`,
          [run.jiraKey, run.run, generation, detail],
        );
        await client.query(
          `UPDATE subagent_child_runs
           SET status = 'failed', detail = $4, completed_at = COALESCE(completed_at, clock_timestamp())
           WHERE jira_key = $1 AND run = $2 AND generation = $3 AND status IN ('pending', 'running', 'implemented')`,
          [run.jiraKey, run.run, generation, detail],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return requireRecord(run);
    },
    async finishRun(run, status, detail) {
      requireDetail(detail, 'Subagent execution detail');
      const generation = await latestGeneration(run);
      const record = await requireRecord(run);
      if (status === 'succeeded' && !record.children.every((child) => child.status === 'succeeded')) {
        throw new Error('Subagent execution cannot succeed until every child succeeds.');
      }
      await pool.query(
        `UPDATE subagent_execution_runs
         SET status = $4, detail = $5, completed_at = COALESCE(completed_at, clock_timestamp())
         WHERE jira_key = $1 AND run = $2 AND generation = $3`,
        [run.jiraKey, run.run, generation ?? 0, status, detail],
      );
      return requireRecord(run);
    },
  };
}

export function inMemorySubagentExecutionStore(): SubagentExecutionStore {
  const records = new Map<string, SubagentExecutionRunRecord>();
  const generations = new Map<string, number>();
  const key = (run: RunKey) => `${run.jiraKey}/${run.run}`;
  const clone = <T>(value: T): T => structuredClone(value);
  const requireRecord = (run: RunKey): SubagentExecutionRunRecord => {
    const record = records.get(key(run));
    if (!record) throw new Error(`No subagent execution exists for ${run.jiraKey} Run ${run.run}`);
    return record;
  };

  return {
    async startRun(run, input, options) {
      validateStartInput(input);
      const explicitGeneration = options?.generation;
      if (explicitGeneration !== undefined && (!Number.isInteger(explicitGeneration) || explicitGeneration < 0)) {
        throw new Error('Subagent execution generation must be a non-negative integer.');
      }
      const k = key(run);
      const existingGen = generations.get(k);
      if (explicitGeneration !== undefined) {
        if (existingGen !== explicitGeneration) {
          generations.set(k, explicitGeneration);
          records.set(k, parentRecord(run, input, new Date().toISOString()));
        }
      } else if (options?.overwrite || !records.has(k)) {
        generations.set(k, existingGen === undefined ? 0 : existingGen + 1);
        records.set(k, parentRecord(run, input, new Date().toISOString()));
      }
      return clone(requireRecord(run));
    },
    async readRun(run) {
      const record = records.get(key(run));
      return record ? clone(record) : null;
    },
    async readChild(run, subtaskId) {
      const record = records.get(key(run));
      const child = record?.children.find((item) => item.subtaskId === subtaskId);
      return child ? clone(child) : null;
    },
    async markChildStarted(run, subtaskId, childIdentity, attempt) {
      validatePositiveMicros(attempt, 'Child attempt');
      const record = requireRecord(run);
      const child = ensureChild(record, subtaskId);
      child.workflowId = childIdentity.workflowId;
      child.executionId = childIdentity.executionId;
      child.attemptCount = Math.max(child.attemptCount, attempt);
      if (child.status === 'pending' || child.status === 'running') {
        child.status = 'running';
        child.startedAt = child.startedAt ?? new Date().toISOString();
      }
      return clone(child);
    },
    async finishChildImplementation(run, subtaskId, input) {
      const record = requireRecord(run);
      const child = ensureChild(record, subtaskId);
      finishImplementation(child, input, new Date().toISOString());
      return clone(child);
    },
    async finishChildReview(run, subtaskId, input) {
      const record = requireRecord(run);
      const child = ensureChild(record, subtaskId);
      finishReview(child, input, new Date().toISOString());
      return clone(child);
    },
    async cancelRun(run, detail) {
      requireDetail(detail, 'Subagent execution cancellation detail');
      const record = records.get(key(run));
      if (!record) return null;
      cancelRecord(record, detail, new Date().toISOString());
      return clone(record);
    },
    async finishRun(run, status, detail) {
      requireDetail(detail, 'Subagent execution detail');
      const record = requireRecord(run);
      if (status === 'succeeded' && !record.children.every((child) => child.status === 'succeeded')) {
        throw new Error('Subagent execution cannot succeed until every child succeeds.');
      }
      record.status = status;
      record.detail = detail;
      record.completedAt = record.completedAt ?? new Date().toISOString();
      return clone(record);
    },
  };
}
