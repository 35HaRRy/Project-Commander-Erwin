import type { Pool, PoolClient } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type {
  DeploymentExecutionResult,
  DeploymentRunRecord,
  DeploymentRunStatus,
  RollbackDecisionRecord,
  RollbackExecutionResult,
  RollbackProposal,
  SmokeCheckResult,
} from './deployment';

export interface SaveDeploymentInput {
  status: DeploymentRunStatus;
  deployRequired: boolean;
  target: string | null;
  mergeCommitSha: string | null;
  idempotencyKey: string | null;
  deployment: DeploymentExecutionResult | null;
  smokeCheck: SmokeCheckResult | null;
  rollbackProposal: RollbackProposal | null;
  rollbackDecision: RollbackDecisionRecord | null;
  rollbackExecution: RollbackExecutionResult | null;
  recoveryCheck: SmokeCheckResult | null;
  interventionRequired: boolean;
  interventionDetail: string | null;
  detail: string;
}

export interface DeploymentStore {
  read(run: RunKey): Promise<DeploymentRunRecord | null>;
  readByIdempotencyKey(idempotencyKey: string): Promise<DeploymentRunRecord | null>;
  listInterventions(limit?: number, offset?: number): Promise<DeploymentRunRecord[]>;
  save(run: RunIdentity, input: SaveDeploymentInput): Promise<DeploymentRunRecord>;
  update(run: RunKey, mutate: (record: DeploymentRunRecord) => DeploymentRunRecord): Promise<DeploymentRunRecord>;
}

interface DeploymentRow {
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  status: DeploymentRunStatus;
  deploy_required: boolean;
  target: string | null;
  merge_commit_sha: string | null;
  idempotency_key: string | null;
  deployment: unknown;
  smoke_check: unknown;
  rollback_proposal: unknown;
  rollback_decision: unknown;
  rollback_execution: unknown;
  recovery_check: unknown;
  intervention_required: boolean;
  intervention_detail: string | null;
  detail: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function optionalJson<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

function mapRow(row: DeploymentRow): DeploymentRunRecord {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    status: row.status,
    deployRequired: row.deploy_required,
    target: row.target,
    mergeCommitSha: row.merge_commit_sha,
    idempotencyKey: row.idempotency_key,
    deployment: optionalJson<DeploymentExecutionResult>(row.deployment),
    smokeCheck: optionalJson<SmokeCheckResult>(row.smoke_check),
    rollbackProposal: optionalJson<RollbackProposal>(row.rollback_proposal),
    rollbackDecision: optionalJson<RollbackDecisionRecord>(row.rollback_decision),
    rollbackExecution: optionalJson<RollbackExecutionResult>(row.rollback_execution),
    recoveryCheck: optionalJson<SmokeCheckResult>(row.recovery_check),
    interventionRequired: row.intervention_required,
    interventionDetail: row.intervention_detail,
    detail: row.detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function pgDeploymentStore(pool: Pick<Pool | PoolClient, 'query'>): DeploymentStore {
  return {
    async read(run) {
      const { rows } = await pool.query<DeploymentRow>(
        'SELECT * FROM deployment_runs WHERE jira_key = $1 AND run = $2',
        [run.jiraKey, run.run],
      );
      return rows[0] ? mapRow(rows[0]) : null;
    },

    async readByIdempotencyKey(idempotencyKey) {
      const { rows } = await pool.query<DeploymentRow>(
        'SELECT * FROM deployment_runs WHERE idempotency_key = $1',
        [idempotencyKey],
      );
      return rows[0] ? mapRow(rows[0]) : null;
    },

    async listInterventions(limit = 50, offset = 0) {
      const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
      const boundedOffset = Math.max(0, Math.trunc(offset));
      const { rows } = await pool.query<DeploymentRow>(
        `SELECT * FROM deployment_runs
         WHERE intervention_required = true
         ORDER BY updated_at DESC, jira_key ASC, run ASC
         LIMIT $1 OFFSET $2`,
        [boundedLimit, boundedOffset],
      );
      return rows.map(mapRow);
    },

    async save(run, input) {
      const { rows } = await pool.query<DeploymentRow>(
        `INSERT INTO deployment_runs
         (jira_key, run, workflow_id, execution_id, status, deploy_required, target,
          merge_commit_sha, idempotency_key, deployment, smoke_check, rollback_proposal,
          rollback_decision, rollback_execution, recovery_check,
          intervention_required, intervention_detail, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb,
                 $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = EXCLUDED.status,
           deploy_required = EXCLUDED.deploy_required,
           target = EXCLUDED.target,
           merge_commit_sha = EXCLUDED.merge_commit_sha,
           idempotency_key = EXCLUDED.idempotency_key,
           deployment = EXCLUDED.deployment,
           smoke_check = EXCLUDED.smoke_check,
           rollback_proposal = EXCLUDED.rollback_proposal,
           rollback_decision = EXCLUDED.rollback_decision,
           rollback_execution = EXCLUDED.rollback_execution,
           recovery_check = EXCLUDED.recovery_check,
           intervention_required = EXCLUDED.intervention_required,
           intervention_detail = EXCLUDED.intervention_detail,
           detail = EXCLUDED.detail,
           updated_at = clock_timestamp()
         RETURNING *`,
        [
          run.jiraKey,
          run.run,
          run.workflowId,
          run.executionId,
          input.status,
          input.deployRequired,
          input.target,
          input.mergeCommitSha,
          input.idempotencyKey,
          input.deployment ? JSON.stringify(input.deployment) : null,
          input.smokeCheck ? JSON.stringify(input.smokeCheck) : null,
          input.rollbackProposal ? JSON.stringify(input.rollbackProposal) : null,
          input.rollbackDecision ? JSON.stringify(input.rollbackDecision) : null,
          input.rollbackExecution ? JSON.stringify(input.rollbackExecution) : null,
          input.recoveryCheck ? JSON.stringify(input.recoveryCheck) : null,
          input.interventionRequired,
          input.interventionDetail,
          input.detail.slice(0, 10_000),
        ],
      );
      return mapRow(rows[0]);
    },

    async update(run, mutate) {
      const current = await this.read(run);
      if (!current) throw new Error(`No deployment record exists for ${run.jiraKey} Run ${run.run}`);
      const next = mutate(structuredClone(current));
      const { rows } = await pool.query<DeploymentRow>(
        `UPDATE deployment_runs
         SET status = $3,
             deployment = $4::jsonb,
             smoke_check = $5::jsonb,
             rollback_proposal = $6::jsonb,
             rollback_decision = $7::jsonb,
             rollback_execution = $8::jsonb,
             recovery_check = $9::jsonb,
             intervention_required = $10,
             intervention_detail = $11,
             detail = $12,
             updated_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2
         RETURNING *`,
        [
          run.jiraKey,
          run.run,
          next.status,
          next.deployment ? JSON.stringify(next.deployment) : null,
          next.smokeCheck ? JSON.stringify(next.smokeCheck) : null,
          next.rollbackProposal ? JSON.stringify(next.rollbackProposal) : null,
          next.rollbackDecision ? JSON.stringify(next.rollbackDecision) : null,
          next.rollbackExecution ? JSON.stringify(next.rollbackExecution) : null,
          next.recoveryCheck ? JSON.stringify(next.recoveryCheck) : null,
          next.interventionRequired,
          next.interventionDetail,
          next.detail.slice(0, 10_000),
        ],
      );
      return mapRow(rows[0]);
    },
  };
}

export function inMemoryDeploymentStore(now: () => Date = () => new Date()): DeploymentStore {
  const byRun = new Map<string, DeploymentRunRecord>();
  const keyFor = (run: RunKey) => `${run.jiraKey}#${run.run}`;

  return {
    async read(run) {
      const existing = byRun.get(keyFor(run));
      return existing ? structuredClone(existing) : null;
    },

    async readByIdempotencyKey(idempotencyKey) {
      for (const record of byRun.values()) {
        if (record.idempotencyKey === idempotencyKey) return structuredClone(record);
      }
      return null;
    },

    async listInterventions(limit = 50, offset = 0) {
      const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
      const boundedOffset = Math.max(0, Math.trunc(offset));
      return [...byRun.values()]
        .filter((record) => record.interventionRequired)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
          || a.jiraKey.localeCompare(b.jiraKey)
          || a.run - b.run)
        .slice(boundedOffset, boundedOffset + boundedLimit)
        .map((record) => structuredClone(record));
    },

    async save(run, input) {
      const timestamp = now().toISOString();
      const existing = byRun.get(keyFor(run));
      const record: DeploymentRunRecord = {
        jiraKey: run.jiraKey,
        run: run.run,
        workflowId: run.workflowId,
        executionId: run.executionId,
        ...structuredClone(input),
        detail: input.detail.slice(0, 10_000),
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      byRun.set(keyFor(run), record);
      return structuredClone(record);
    },

    async update(run, mutate) {
      const current = byRun.get(keyFor(run));
      if (!current) throw new Error(`No deployment record exists for ${run.jiraKey} Run ${run.run}`);
      const next = mutate(structuredClone(current));
      next.updatedAt = now().toISOString();
      next.detail = next.detail.slice(0, 10_000);
      byRun.set(keyFor(run), next);
      return structuredClone(next);
    },
  };
}
