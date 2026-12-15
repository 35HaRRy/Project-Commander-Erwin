import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type { Effort } from './triage-rules';
import type {
  RequiredVerificationCheck,
  VerificationEscalation,
  VerificationLoopStatus,
  VerificationRoundRecord,
  VerificationTarget,
} from './verification';

export type VerificationMode = 'native' | 'simulated';

export interface VerificationRunRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  mode: VerificationMode;
  status: VerificationLoopStatus;
  currentRound: number;
  baseEffort: Effort;
  target: VerificationTarget;
  requiredChecks: RequiredVerificationCheck[];
  rounds: VerificationRoundRecord[];
  detail: string;
  supervisorEscalation: VerificationEscalation | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveVerificationInput {
  mode: VerificationMode;
  status: VerificationLoopStatus;
  currentRound: number;
  baseEffort: Effort;
  target: VerificationTarget;
  requiredChecks: RequiredVerificationCheck[];
  rounds: VerificationRoundRecord[];
  detail: string;
  supervisorEscalation: VerificationEscalation | null;
}

export interface VerificationStore {
  read(run: RunKey): Promise<VerificationRunRecord | null>;
  save(run: RunIdentity, input: SaveVerificationInput): Promise<VerificationRunRecord>;
}

interface VerificationRow {
  workflow_id: string;
  execution_id: string;
  mode: VerificationMode;
  status: VerificationLoopStatus;
  current_round: number;
  base_effort: Effort;
  pull_request: VerificationTarget;
  required_checks: RequiredVerificationCheck[];
  rounds: VerificationRoundRecord[];
  detail: string;
  supervisor_escalation: VerificationEscalation | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToRecord(row: VerificationRow, run: RunKey): VerificationRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    mode: row.mode,
    status: row.status,
    currentRound: row.current_round,
    baseEffort: row.base_effort,
    target: row.pull_request,
    requiredChecks: row.required_checks ?? [],
    rounds: row.rounds ?? [],
    detail: row.detail,
    supervisorEscalation: row.supervisor_escalation,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function normalize(run: RunIdentity, input: SaveVerificationInput): Omit<VerificationRunRecord, 'createdAt' | 'updatedAt'> {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    mode: input.mode,
    status: input.status,
    currentRound: input.currentRound,
    baseEffort: input.baseEffort,
    target: input.target,
    requiredChecks: input.requiredChecks,
    rounds: input.rounds,
    detail: input.detail,
    supervisorEscalation: input.supervisorEscalation,
  };
}

export function pgVerificationStore(pool: Pool): VerificationStore {
  async function read(run: RunKey): Promise<VerificationRunRecord | null> {
    const { rows } = await pool.query<VerificationRow>(
      `SELECT workflow_id, execution_id, mode, status, current_round, base_effort, pull_request,
              required_checks, rounds, detail, supervisor_escalation, created_at, updated_at
       FROM verification_runs WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  return {
    read,
    async save(run, input) {
      const record = normalize(run, input);
      await pool.query(
        `INSERT INTO verification_runs
          (jira_key, run, workflow_id, execution_id, mode, status, current_round, base_effort,
           pull_request, required_checks, rounds, detail, supervisor_escalation)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13::jsonb)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = EXCLUDED.status,
           current_round = EXCLUDED.current_round,
           base_effort = EXCLUDED.base_effort,
           pull_request = EXCLUDED.pull_request,
           required_checks = EXCLUDED.required_checks,
           rounds = EXCLUDED.rounds,
           detail = EXCLUDED.detail,
           supervisor_escalation = EXCLUDED.supervisor_escalation,
           updated_at = clock_timestamp()`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, record.mode, record.status, record.currentRound,
          record.baseEffort, JSON.stringify(record.target), JSON.stringify(record.requiredChecks), JSON.stringify(record.rounds),
          record.detail, JSON.stringify(record.supervisorEscalation)],
      );
      const stored = await read(run);
      if (!stored) throw new Error(`Failed to read verification state for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
  };
}

export function inMemoryVerificationStore(): VerificationStore {
  const records = new Map<string, VerificationRunRecord>();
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
      } satisfies VerificationRunRecord;
      records.set(key, structuredClone(record));
      return structuredClone(record);
    },
  };
}
