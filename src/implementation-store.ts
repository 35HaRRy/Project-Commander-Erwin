import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type { WorkspaceRevision } from './workspace-checkpoint';

export type ImplementationStatus = 'in-progress' | 'dependency-approval-required' | 'succeeded' | 'failed' | 'rejected';
export type ImplementationCheckpointPhase = 'red' | 'green';

export interface ImplementationCheckpoint {
  phase: ImplementationCheckpointPhase;
  workspaceRevision?: WorkspaceRevision;
  correctionKey?: string;
  delivery?: { commitSha: string; pullRequestNumber: number };
  status: 'failing-test-observed' | 'passing-test-observed';
  evidencePath: string | null;
  evidenceSha256: string | null;
  testsPassed: number | null;
  testsFailed: number | null;
  detail: string;
  recordedAt: string;
}

export interface DependencyChange {
  manifest: string;
  field: 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies';
  name: string;
  version: string;
}

export interface ImplementationDependencyState {
  newDependencies?: DependencyChange[];
  fingerprint?: string;
  approval?: {
    actor: string;
    action: 'approve' | 'reject';
    revision: string;
    decidedAt: string;
    reason?: string | null;
  };
}

export interface ImplementationPullRequest {
  number: number;
  url: string;
  title: string;
}

export interface ImplementationRunRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  mode: 'native';
  status: ImplementationStatus;
  planSha256: string;
  baseRef: string | null;
  branch: string | null;
  detail: string;
  checkpoints: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
  dependency: ImplementationDependencyState;
  modelUsage: Record<string, unknown>;
  pullRequest: ImplementationPullRequest | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveImplementationInput {
  status: ImplementationStatus;
  planSha256: string;
  baseRef?: string | null;
  branch?: string | null;
  detail?: string;
  checkpoints?: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
  dependency?: ImplementationDependencyState;
  modelUsage?: Record<string, unknown>;
  pullRequest?: ImplementationPullRequest | null;
}

export interface ImplementationStore {
  read(run: RunKey): Promise<ImplementationRunRecord | null>;
  save(run: RunIdentity, input: SaveImplementationInput): Promise<ImplementationRunRecord>;
}

interface ImplementationRow {
  workflow_id: string;
  execution_id: string;
  status: ImplementationStatus;
  plan_sha256: string;
  base_ref: string | null;
  branch: string | null;
  detail: string;
  checkpoints: Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>>;
  dependency: ImplementationDependencyState;
  model_usage: Record<string, unknown>;
  pull_request: ImplementationPullRequest | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToRecord(row: ImplementationRow, run: RunKey): ImplementationRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    mode: 'native',
    status: row.status,
    planSha256: row.plan_sha256,
    baseRef: row.base_ref,
    branch: row.branch,
    detail: row.detail,
    checkpoints: row.checkpoints ?? {},
    dependency: row.dependency ?? {},
    modelUsage: row.model_usage ?? {},
    pullRequest: row.pull_request,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function normalize(run: RunIdentity, input: SaveImplementationInput): Omit<ImplementationRunRecord, 'createdAt' | 'updatedAt'> {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    mode: 'native',
    status: input.status,
    planSha256: input.planSha256,
    baseRef: input.baseRef ?? null,
    branch: input.branch ?? null,
    detail: input.detail ?? '',
    checkpoints: input.checkpoints ?? {},
    dependency: input.dependency ?? {},
    modelUsage: input.modelUsage ?? {},
    pullRequest: input.pullRequest ?? null,
  };
}

export function pgImplementationStore(pool: Pool): ImplementationStore {
  async function read(run: RunKey): Promise<ImplementationRunRecord | null> {
    const { rows } = await pool.query<ImplementationRow>(
      `SELECT workflow_id, execution_id, status, plan_sha256, base_ref, branch, detail, checkpoints, dependency,
              model_usage, pull_request, created_at, updated_at
       FROM implementation_runs WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  return {
    read,
    async save(run, input) {
      const record = normalize(run, input);
      await pool.query(
        `INSERT INTO implementation_runs
          (jira_key, run, workflow_id, execution_id, mode, status, plan_sha256, base_ref, branch, detail,
           checkpoints, dependency, model_usage, pull_request)
         VALUES ($1,$2,$3,$4,'native',$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = EXCLUDED.status,
           plan_sha256 = EXCLUDED.plan_sha256,
           base_ref = EXCLUDED.base_ref,
           branch = EXCLUDED.branch,
           detail = EXCLUDED.detail,
           checkpoints = EXCLUDED.checkpoints,
           dependency = EXCLUDED.dependency,
           model_usage = EXCLUDED.model_usage,
           pull_request = EXCLUDED.pull_request,
           updated_at = clock_timestamp()`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, record.status, record.planSha256,
          record.baseRef, record.branch, record.detail, JSON.stringify(record.checkpoints), JSON.stringify(record.dependency),
          JSON.stringify(record.modelUsage), JSON.stringify(record.pullRequest)],
      );
      const stored = await read(run);
      if (!stored) throw new Error(`Failed to read native implementation state for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
  };
}

export function inMemoryImplementationStore(): ImplementationStore {
  const records = new Map<string, ImplementationRunRecord>();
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
      } satisfies ImplementationRunRecord;
      records.set(key, structuredClone(record));
      return structuredClone(record);
    },
  };
}

/** Match only this correction round, not a prior green result from the same Run.
 * The durable checkpoint marker works even if the original checkout was lost.
 */
export function resumeCorrectionCheckpoints(record: Pick<ImplementationRunRecord, 'planSha256' | 'checkpoints'>, planSha256: string, correctionKey: string): Partial<Record<ImplementationCheckpointPhase, ImplementationCheckpoint>> {
  if (record.planSha256 !== planSha256) return {};
  if (!record.checkpoints.red && record.checkpoints.green?.correctionKey === correctionKey) return record.checkpoints;
  if (record.checkpoints.red?.correctionKey !== correctionKey) return {};
  const green = record.checkpoints.green;
  if (green && green.correctionKey !== correctionKey) return { red: record.checkpoints.red };
  return record.checkpoints;
}
