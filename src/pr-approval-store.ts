import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type { PrApprovalLoopRecord } from './pr-approval';

export interface PrApprovalRunRecord extends PrApprovalLoopRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrApprovalStore {
  read(run: RunKey): Promise<PrApprovalRunRecord | null>;
  save(run: RunIdentity, input: PrApprovalLoopRecord): Promise<PrApprovalRunRecord>;
}

interface PrApprovalRow {
  workflow_id: string;
  execution_id: string;
  status: PrApprovalLoopRecord['status'];
  current_round: number;
  pull_request: PrApprovalLoopRecord['target'];
  rounds: PrApprovalLoopRecord['rounds'];
  approved_revision: string | null;
  approved_by: string | null;
  detail: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToRecord(row: PrApprovalRow, run: RunKey): PrApprovalRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    status: row.status,
    currentRound: row.current_round,
    target: row.pull_request,
    rounds: row.rounds ?? [],
    approvedRevision: row.approved_revision,
    approvedBy: row.approved_by,
    detail: row.detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function normalize(run: RunIdentity, input: PrApprovalLoopRecord): Omit<PrApprovalRunRecord, 'createdAt' | 'updatedAt'> {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    status: input.status,
    currentRound: input.currentRound,
    target: input.target,
    rounds: input.rounds,
    approvedRevision: input.approvedRevision,
    approvedBy: input.approvedBy,
    detail: input.detail,
  };
}

export function pgPrApprovalStore(pool: Pool): PrApprovalStore {
  async function read(run: RunKey): Promise<PrApprovalRunRecord | null> {
    const { rows } = await pool.query<PrApprovalRow>(
      `SELECT workflow_id, execution_id, status, current_round, pull_request, rounds,
              approved_revision, approved_by, detail, created_at, updated_at
       FROM pr_approval_runs WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  return {
    read,
    async save(run, input) {
      const record = normalize(run, input);
      await pool.query(
        `INSERT INTO pr_approval_runs
          (jira_key, run, workflow_id, execution_id, status, current_round, pull_request, rounds,
           approved_revision, approved_by, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = EXCLUDED.status,
           current_round = EXCLUDED.current_round,
           pull_request = EXCLUDED.pull_request,
           rounds = EXCLUDED.rounds,
           approved_revision = EXCLUDED.approved_revision,
           approved_by = EXCLUDED.approved_by,
           detail = EXCLUDED.detail,
           updated_at = clock_timestamp()`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, record.status, record.currentRound,
          JSON.stringify(record.target), JSON.stringify(record.rounds), record.approvedRevision, record.approvedBy, record.detail],
      );
      const stored = await read(run);
      if (!stored) throw new Error(`Failed to read PR approval state for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
  };
}

export function inMemoryPrApprovalStore(): PrApprovalStore {
  const records = new Map<string, PrApprovalRunRecord>();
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
      } satisfies PrApprovalRunRecord;
      records.set(key, structuredClone(record));
      return structuredClone(record);
    },
  };
}
