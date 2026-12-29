import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type { Tier } from './triage-rules';
import type {
  IndependentReviewContext,
  IndependentReviewEscalation,
  IndependentReviewLoopRecord,
  IndependentReviewRoundRecord,
  IndependentReviewStatus,
} from './independent-review';
import type { VerificationTarget } from './verification';
import type { ReviewAuthorization, ReviewSeparation } from './review-consent';

export type IndependentReviewMode = 'native' | 'simulated';

export interface IndependentReviewRunRecord extends IndependentReviewLoopRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  mode: IndependentReviewMode;
  createdAt: string;
  updatedAt: string;
}

export interface SaveIndependentReviewInput {
  mode: IndependentReviewMode;
  status: IndependentReviewStatus;
  currentRound: number;
  implementationProvider: string;
  implementationTier: Tier;
  reviewerProvider: string;
  reviewerTier: Tier;
  reviewerModel?: string | null;
  reviewAuthorization?: ReviewAuthorization | null;
  target: VerificationTarget;
  context: IndependentReviewContext;
  rounds: IndependentReviewRoundRecord[];
  detail: string;
  supervisorEscalation: IndependentReviewEscalation | null;
}

export interface IndependentReviewStore {
  read(run: RunKey): Promise<IndependentReviewRunRecord | null>;
  save(run: RunIdentity, input: SaveIndependentReviewInput): Promise<IndependentReviewRunRecord>;
}

interface IndependentReviewRow {
  workflow_id: string;
  execution_id: string;
  mode: IndependentReviewMode;
  status: IndependentReviewStatus;
  current_round: number;
  implementation_provider: string;
  implementation_tier: Tier;
  reviewer_provider: string;
  reviewer_tier: Tier;
  reviewer_model: string | null;
  reviewer_separation: ReviewSeparation;
  review_consent_id: string | null;
  pull_request: VerificationTarget;
  context: IndependentReviewContext;
  rounds: IndependentReviewRoundRecord[];
  detail: string;
  supervisor_escalation: IndependentReviewEscalation | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToRecord(row: IndependentReviewRow, run: RunKey): IndependentReviewRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    mode: row.mode,
    status: row.status,
    currentRound: row.current_round,
    implementationProvider: row.implementation_provider,
    implementationTier: row.implementation_tier,
    reviewerProvider: row.reviewer_provider,
    reviewerTier: row.reviewer_tier,
    reviewerModel: row.reviewer_model,
    reviewAuthorization: { separation: row.reviewer_separation, consentId: row.review_consent_id },
    target: row.pull_request,
    context: row.context,
    rounds: row.rounds ?? [],
    detail: row.detail,
    supervisorEscalation: row.supervisor_escalation,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function normalize(run: RunIdentity, input: SaveIndependentReviewInput): Omit<IndependentReviewRunRecord, 'createdAt' | 'updatedAt'> {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    mode: input.mode,
    status: input.status,
    currentRound: input.currentRound,
    implementationProvider: input.implementationProvider,
    implementationTier: input.implementationTier,
    reviewerProvider: input.reviewerProvider,
    reviewerTier: input.reviewerTier,
    reviewerModel: input.reviewerModel ?? null,
    reviewAuthorization: input.reviewAuthorization ?? { separation: 'different-provider', consentId: null },
    target: input.target,
    context: input.context,
    rounds: input.rounds,
    detail: input.detail,
    supervisorEscalation: input.supervisorEscalation,
  };
}

export function pgIndependentReviewStore(pool: Pool): IndependentReviewStore {
  async function read(run: RunKey): Promise<IndependentReviewRunRecord | null> {
    const { rows } = await pool.query<IndependentReviewRow>(
      `SELECT workflow_id, execution_id, mode, status, current_round,
              implementation_provider, implementation_tier, reviewer_provider, reviewer_tier,
              reviewer_model, reviewer_separation, review_consent_id,
              pull_request, context, rounds, detail, supervisor_escalation, created_at, updated_at
       FROM independent_review_runs WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  return {
    read,
    async save(run, input) {
      const record = normalize(run, input);
      await pool.query(
        `INSERT INTO independent_review_runs
          (jira_key, run, workflow_id, execution_id, mode, status, current_round,
           implementation_provider, implementation_tier, reviewer_provider, reviewer_tier,
           pull_request, context, rounds, detail, supervisor_escalation,
           reviewer_model, reviewer_separation, review_consent_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16::jsonb,$17,$18,$19)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = EXCLUDED.status,
           current_round = EXCLUDED.current_round,
           implementation_provider = EXCLUDED.implementation_provider,
           implementation_tier = EXCLUDED.implementation_tier,
           reviewer_provider = EXCLUDED.reviewer_provider,
           reviewer_tier = EXCLUDED.reviewer_tier,
           reviewer_model = EXCLUDED.reviewer_model,
           reviewer_separation = EXCLUDED.reviewer_separation,
           review_consent_id = EXCLUDED.review_consent_id,
           pull_request = EXCLUDED.pull_request,
           context = EXCLUDED.context,
           rounds = EXCLUDED.rounds,
           detail = EXCLUDED.detail,
           supervisor_escalation = EXCLUDED.supervisor_escalation,
           updated_at = clock_timestamp()`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, record.mode, record.status, record.currentRound,
          record.implementationProvider, record.implementationTier, record.reviewerProvider, record.reviewerTier,
          JSON.stringify(record.target), JSON.stringify(record.context), JSON.stringify(record.rounds),
          record.detail, JSON.stringify(record.supervisorEscalation),
          record.reviewerModel ?? null, record.reviewAuthorization?.separation ?? 'different-provider',
          record.reviewAuthorization?.consentId ?? null],
      );
      const stored = await read(run);
      if (!stored) throw new Error(`Failed to read independent review state for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
  };
}

export function inMemoryIndependentReviewStore(): IndependentReviewStore {
  const records = new Map<string, IndependentReviewRunRecord>();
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
      } satisfies IndependentReviewRunRecord;
      records.set(key, structuredClone(record));
      return structuredClone(record);
    },
  };
}
