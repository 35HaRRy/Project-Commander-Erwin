import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type { MergeQueueEntrySnapshot, MergeQueueProtection, MergeQueueTarget } from './merge-queue';

export type MergeQueueRunStatus = 'queued' | 'merging' | 'conflict' | 'correcting' | 'merged' | 'blocked' | 'failed';

export interface MergeQueueAttemptRecord {
  round: number;
  approvedRevision: string;
  entry: MergeQueueEntrySnapshot | null;
  outcome: string;
  detail: string;
  observedAt: string;
}

export interface MergeQueueLoopRecord {
  status: MergeQueueRunStatus;
  currentRound: number;
  target: MergeQueueTarget;
  protection: MergeQueueProtection;
  attempts: MergeQueueAttemptRecord[];
  approvedRevision: string;
  approvedBy: string;
  mergedRevision: string | null;
  mergeCommitSha: string | null;
  detail: string;
}

export interface MergeQueueRunRecord extends MergeQueueLoopRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  createdAt: string;
  updatedAt: string;
}

export interface MergeQueueStore {
  read(run: RunKey): Promise<MergeQueueRunRecord | null>;
  save(run: RunIdentity, input: MergeQueueLoopRecord): Promise<MergeQueueRunRecord>;
  update(run: RunIdentity, update: (record: MergeQueueRunRecord) => MergeQueueLoopRecord | null): Promise<MergeQueueRunRecord | null>;
}

interface MergeQueueRow {
  workflow_id: string;
  execution_id: string;
  status: MergeQueueRunStatus;
  current_round: number;
  pull_request: MergeQueueTarget;
  protection: MergeQueueProtection;
  attempts: MergeQueueAttemptRecord[];
  approved_revision: string;
  approved_by: string;
  merged_revision: string | null;
  merge_commit_sha: string | null;
  detail: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToRecord(row: MergeQueueRow, run: RunKey): MergeQueueRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    status: row.status,
    currentRound: row.current_round,
    target: row.pull_request,
    protection: row.protection,
    attempts: row.attempts ?? [],
    approvedRevision: row.approved_revision,
    approvedBy: row.approved_by,
    mergedRevision: row.merged_revision,
    mergeCommitSha: row.merge_commit_sha,
    detail: row.detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function normalize(run: RunIdentity, input: MergeQueueLoopRecord): Omit<MergeQueueRunRecord, 'createdAt' | 'updatedAt'> {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    status: input.status,
    currentRound: input.currentRound,
    target: input.target,
    protection: input.protection,
    attempts: input.attempts,
    approvedRevision: input.approvedRevision,
    approvedBy: input.approvedBy,
    mergedRevision: input.mergedRevision,
    mergeCommitSha: input.mergeCommitSha,
    detail: input.detail,
  };
}

export function pgMergeQueueStore(pool: Pool): MergeQueueStore {
  async function read(run: RunKey): Promise<MergeQueueRunRecord | null> {
    const { rows } = await pool.query<MergeQueueRow>(
      `SELECT workflow_id, execution_id, status, current_round, pull_request, protection, attempts,
              approved_revision, approved_by, merged_revision, merge_commit_sha, detail, created_at, updated_at
       FROM merge_queue_runs WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  return {
    read,
    async save(run, input) {
      const record = normalize(run, input);
      await pool.query(
        `INSERT INTO merge_queue_runs
          (jira_key, run, workflow_id, execution_id, status, current_round, pull_request, protection, attempts,
           approved_revision, approved_by, merged_revision, merge_commit_sha, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = EXCLUDED.status,
           current_round = EXCLUDED.current_round,
           pull_request = EXCLUDED.pull_request,
           protection = EXCLUDED.protection,
           attempts = EXCLUDED.attempts,
           approved_revision = EXCLUDED.approved_revision,
           approved_by = EXCLUDED.approved_by,
           merged_revision = EXCLUDED.merged_revision,
           merge_commit_sha = EXCLUDED.merge_commit_sha,
           detail = EXCLUDED.detail,
           updated_at = clock_timestamp()`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, record.status, record.currentRound,
          JSON.stringify(record.target), JSON.stringify(record.protection), JSON.stringify(record.attempts),
          record.approvedRevision, record.approvedBy, record.mergedRevision, record.mergeCommitSha, record.detail],
      );
      const stored = await read(run);
      if (!stored) throw new Error(`Failed to read merge queue state for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
    async update(run, update) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<MergeQueueRow>(
          `SELECT workflow_id, execution_id, status, current_round, pull_request, protection, attempts,
                  approved_revision, approved_by, merged_revision, merge_commit_sha, detail, created_at, updated_at
           FROM merge_queue_runs WHERE jira_key = $1 AND run = $2 FOR UPDATE`,
          [run.jiraKey, run.run],
        );
        if (!rows[0]) {
          await client.query('COMMIT');
          return null;
        }
        const current = rowToRecord(rows[0], run);
        const replacement = update(current);
        if (!replacement) {
          await client.query('COMMIT');
          return current;
        }
        const record = normalize(run, replacement);
        await client.query(
          `UPDATE merge_queue_runs SET
             status = $3,
             current_round = $4,
             pull_request = $5::jsonb,
             protection = $6::jsonb,
             attempts = $7::jsonb,
             approved_revision = $8,
             approved_by = $9,
             merged_revision = $10,
             merge_commit_sha = $11,
             detail = $12,
             updated_at = clock_timestamp()
           WHERE jira_key = $1 AND run = $2`,
          [run.jiraKey, run.run, record.status, record.currentRound,
            JSON.stringify(record.target), JSON.stringify(record.protection), JSON.stringify(record.attempts),
            record.approvedRevision, record.approvedBy, record.mergedRevision, record.mergeCommitSha, record.detail],
        );
        const { rows: updatedRows } = await client.query<MergeQueueRow>(
          `SELECT workflow_id, execution_id, status, current_round, pull_request, protection, attempts,
                  approved_revision, approved_by, merged_revision, merge_commit_sha, detail, created_at, updated_at
           FROM merge_queue_runs WHERE jira_key = $1 AND run = $2`,
          [run.jiraKey, run.run],
        );
        await client.query('COMMIT');
        if (!updatedRows[0]) throw new Error(`Failed to read merge queue state for ${run.jiraKey} Run ${run.run}`);
        return rowToRecord(updatedRows[0], run);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export function inMemoryMergeQueueStore(): MergeQueueStore {
  const records = new Map<string, MergeQueueRunRecord>();
  return {
    async read(run) {
      const record = records.get(`${run.jiraKey}/${run.run}`);
      return record ? structuredClone(record) : null;
    },
    async save(run, input) {
      const key = `${run.jiraKey}/${run.run}`;
      const existing = records.get(key);
      const now = new Date().toISOString();
      const record = {
        ...normalize(run, input),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      } satisfies MergeQueueRunRecord;
      records.set(key, structuredClone(record));
      return structuredClone(record);
    },
    async update(run, update) {
      const key = `${run.jiraKey}/${run.run}`;
      const existing = records.get(key);
      if (!existing) return null;
      const replacement = update(structuredClone(existing));
      if (!replacement) return structuredClone(existing);
      const record = {
        ...normalize(run, replacement),
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      } satisfies MergeQueueRunRecord;
      records.set(key, structuredClone(record));
      return structuredClone(record);
    },
  };
}
