import type { Pool, PoolClient } from 'pg';
import { readCapacityForAdmission } from './provider-capacity-store.js';
import type { AgentProvider } from './acp-validation.js';
import {
  accountHasExecutableEvidence,
  accountSupportsModel,
  catalogEntry,
  type ModelTier,
} from './agent-assignments.js';
import { projectKeyFromJiraKey } from './auth.js';
import type { RunIdentity, RunKey } from './contracts.js';
import {
  consentApplies,
  selectReviewer,
  type ReviewConsentGrant,
  type ReviewConsentKind,
  type ReviewerCandidate,
  type ReviewerSelection,
  type ReviewerSelectionInput,
  type ReviewHoldReason,
} from './review-consent.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type ReviewHoldStage = 'intake' | 'independent-review';

export interface ReviewPolicyNotice {
  noticeId: string;
  projectKey: string;
  kind: 'hold' | 'consent-expired';
  detail: string;
}

export interface ReviewConsentRecord extends ReviewConsentGrant {
  status: 'active' | 'revoked' | 'expired';
  grantedBy: string;
  grantedAt: string;
  endedBy: string | null;
  endedAt: string | null;
  endReason: 'revoked' | 'second-provider-available' | 'interruption-ended' | null;
}

export interface ReviewHoldRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  stage: ReviewHoldStage;
  reason: ReviewHoldReason;
  continueAvailable: boolean;
  heldAt: string;
}

interface CandidateRow {
  agent: AgentProvider;
  model: string;
  model_provider: string;
  tier: ModelTier;
  default_rank: number;
  account_id: string;
  account_alias: string;
  connection_state: 'available' | 'unavailable' | 'disconnected';
  validation_status: 'available' | 'unavailable';
  billing: { choice?: string; paidApiOptIn?: boolean } | null;
  capabilities: unknown;
  validation_sample: unknown;
  health: string | null;
  capacity_provider?: string | null;
}

interface ConsentRow {
  consent_id: string;
  kind: ReviewConsentKind;
  status: ReviewConsentRecord['status'];
  granted_by: string;
  granted_at: Date;
  ended_by: string | null;
  ended_at: Date | null;
  end_reason: ReviewConsentRecord['endReason'];
}

const holdDetail: Record<ReviewHoldReason, string> = {
  'no-second-provider': 'No second provider is available for independent review.',
  'provider-outage': 'The separate review provider is interrupted.',
};

async function transact<T>(pool: Pool, projectKey: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-consent:${projectKey}`]);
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

export async function readReviewerCandidates(db: Queryable,projectKey:string): Promise<ReviewerCandidate[]> {
  const { rows } = await db.query<CandidateRow>(
    `SELECT decision.agent, decision.model, decision.model_provider, decision.tier, decision.default_rank,
            account.account_id, account.account_alias, account.connection_state, account.validation_status,
            account.billing, account.capabilities, account.validation_sample, health.state AS health, capacity.provider AS capacity_provider
       FROM agent_assignment_decision_options decision
       JOIN subscription_accounts account
         ON account.provider = decision.agent AND account.connection_state <> 'disconnected'
       LEFT JOIN provider_routing_health health ON health.provider = decision.model_provider
       LEFT JOIN LATERAL (SELECT provider FROM provider_capacity_policies
         WHERE provider IN (decision.model_provider, decision.model_provider || ':' || account.account_id::text)
         ORDER BY (provider = decision.model_provider || ':' || account.account_id::text) DESC LIMIT 1) capacity ON true
      WHERE decision.role = 'reviewer' AND subscription_project_granted(account.account_id,$1)`,[projectKey]
  );
  const now = new Date();
  const capacityChecks = new Map<string, Awaited<ReturnType<typeof readCapacityForAdmission>>>();
  return Promise.all(rows.map(async (row) => {
    const account = {
      accountId: row.account_id,
      provider: row.agent,
      accountAlias: row.account_alias,
      connectionState: row.connection_state,
      validationStatus: row.validation_status,
      capabilities: row.capabilities,
      validationSample: row.validation_sample,
    };
    if (row.capacity_provider && !capacityChecks.has(row.capacity_provider)) capacityChecks.set(row.capacity_provider, await readCapacityForAdmission(db,row.capacity_provider,now));
    const capacity = row.capacity_provider ? capacityChecks.get(row.capacity_provider) : null;
    // Only hard verified/provider-local limits are availability interruptions under ADR-0013.
    // An unknown reading or an unresolved/manual pace decision cannot grant outage consent.
    const capacityInterrupted = capacity?.status === 'limit-blocked' && capacity.reason !== 'quota-reading-unavailable';
    const explicitFallback = capacity?.status === 'fallback-required';
    const healthy = (row.health === null || row.health === 'healthy') && !capacityInterrupted && !explicitFallback;
    const available = row.connection_state === 'available' && row.validation_status === 'available';
    const paidApi = row.billing?.choice === 'paid-api';
    return {
      agent: row.agent,
      model: row.model,
      modelProvider: row.model_provider,
      tier: row.tier,
      rank: row.default_rank,
      free: catalogEntry(row.model)?.free ?? true,
      accountAlias: row.account_alias,
      billingPermitted: row.billing?.choice === 'subscription' || (paidApi && row.billing?.paidApiOptIn === true),
      paidApi,
      // Discovery retains interrupted granted accounts only as outage evidence. Availability
      // and the independent execution/capacity guards continue to deny dispatch.
      executable: available && healthy && accountHasExecutableEvidence(account) && accountSupportsModel(account, row.model),
      interrupted: (row.health !== null && row.health !== 'healthy') || !available || capacityInterrupted,
    };
  }));
}

export async function readActiveReviewConsent(db: Queryable, projectKey: string): Promise<ReviewConsentGrant | null> {
  const { rows } = await db.query<{ consent_id: string; kind: ReviewConsentKind }>(
    `SELECT consent_id, kind FROM project_review_consents WHERE project_key = $1 AND status = 'active'`,
    [projectKey],
  );
  return rows[0] ? { consentId: rows[0].consent_id, kind: rows[0].kind } : null;
}

type EvaluationInput = Omit<ReviewerSelectionInput, 'candidates' | 'consent'>;

async function evaluate(db: Queryable, projectKey: string, input: EvaluationInput): Promise<ReviewerSelection> {
  const consent = await readActiveReviewConsent(db, projectKey);
  const selection = selectReviewer({ ...input, candidates: await readReviewerCandidates(db,projectKey), consent });
  const separate = selection.status === 'selected' && selection.authorization.separation === 'different-provider';
  const outdated = consent !== null && selection.status === 'held' && !consentApplies(consent, selection.reason);
  if (consent && (separate || outdated)) {
    await db.query(
      `UPDATE project_review_consents
          SET status = 'expired', ended_at = clock_timestamp(), end_reason = $2
        WHERE consent_id = $1 AND status = 'active'`,
      [consent.consentId, separate ? 'second-provider-available' : 'interruption-ended'],
    );
  }
  return selection;
}

export async function evaluateRunReviewer(pool: Pool, input: EvaluationInput & { run: RunKey }): Promise<ReviewerSelection> {
  const { run, ...selection } = input;
  const projectKey = projectKeyFromJiraKey(run.jiraKey);
  return transact(pool, projectKey, (client) => evaluate(client, projectKey, selection));
}

export async function recordReviewHold(
  pool: Pool,
  run: RunIdentity,
  stage: ReviewHoldStage,
  hold: Extract<ReviewerSelection, { status: 'held' }>,
): Promise<void> {
  const projectKey = projectKeyFromJiraKey(run.jiraKey);
  await transact(pool, projectKey, async (client) => {
    const { rows } = await client.query<{ reason: ReviewHoldReason; continue_available: boolean }>(
      `SELECT reason, continue_available FROM run_review_holds WHERE project_key = $1 AND status = 'held'`,
      [projectKey],
    );
    await client.query(
      `INSERT INTO run_review_holds (jira_key, run, project_key, workflow_id, stage, reason, continue_available)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (jira_key, run) DO UPDATE SET
         stage = EXCLUDED.stage, reason = EXCLUDED.reason, continue_available = EXCLUDED.continue_available,
         held_at = CASE WHEN run_review_holds.status = 'held' THEN run_review_holds.held_at ELSE clock_timestamp() END,
         status = 'held', released_at = NULL`,
      [run.jiraKey, run.run, projectKey, run.workflowId, stage, hold.reason, hold.continueAvailable],
    );
    if (rows.some((open) => open.reason === hold.reason && open.continue_available === hold.continueAvailable)) return;
    await client.query(
      `INSERT INTO review_policy_notices (project_key, kind, detail) VALUES ($1, 'hold', $2)`,
      [projectKey, `${holdDetail[hold.reason]} New work is held. ${hold.continueAvailable
        ? 'Connect or restore another provider, or select Continue in Settings to review on the same provider.'
        : 'Connect or restore another permitted provider. Continue is unavailable because no other reviewer meets the Project policy.'}`],
    );
  });
}

export async function releaseReviewHold(db: Queryable, run: RunKey): Promise<void> {
  await db.query(
    `UPDATE run_review_holds SET status = 'released', released_at = clock_timestamp()
      WHERE jira_key = $1 AND run = $2 AND status = 'held'`,
    [run.jiraKey, run.run],
  );
}

/** Claims unsent notices. A claim that was never confirmed can be retried after ten minutes. */
export async function claimReviewNotices(db: Queryable, projectKey: string): Promise<ReviewPolicyNotice[]> {
  const { rows } = await db.query<{ notice_id: string; project_key: string; kind: ReviewPolicyNotice['kind']; detail: string }>(
    `UPDATE review_policy_notices SET claimed_at = clock_timestamp()
      WHERE notice_id IN (
        SELECT notice_id FROM review_policy_notices
         WHERE project_key = $1 AND sent_at IS NULL
           AND (claimed_at IS NULL OR claimed_at < clock_timestamp() - interval '10 minutes')
         ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED)
      RETURNING notice_id, project_key, kind, detail`,
    [projectKey],
  );
  return rows.map((row) => ({ noticeId: row.notice_id, projectKey: row.project_key, kind: row.kind, detail: row.detail }));
}

export async function markReviewNoticeSent(db: Queryable, noticeId: string): Promise<void> {
  await db.query('UPDATE review_policy_notices SET sent_at = clock_timestamp() WHERE notice_id = $1', [noticeId]);
}

export type GrantReviewConsentResult =
  | { status: 'granted' | 'already-active'; consent: ReviewConsentGrant }
  | { status: 'not-needed' | 'not-eligible' };

export async function grantReviewConsent(
  pool: Pool,
  projectKey: string,
  actor: string,
  input: EvaluationInput,
): Promise<GrantReviewConsentResult> {
  return transact(pool, projectKey, async (client) => {
    const selection = await evaluate(client, projectKey, input);
    if (selection.status === 'selected') {
      const consent = await readActiveReviewConsent(client, projectKey);
      return consent ? { status: 'already-active', consent } : { status: 'not-needed' };
    }
    if (!selection.continueAvailable) return { status: 'not-eligible' };
    const kind: ReviewConsentKind = selection.reason === 'provider-outage' ? 'outage' : 'standing';
    // Policy is checked when a provider returns, so one permitted later still ends this consent.
    const { rows: awaited } = await client.query<{ model_provider: string }>(
      `SELECT DISTINCT model_provider FROM agent_assignment_decision_options
        WHERE role = 'reviewer' AND model_provider <> $1`,
      [input.implementer.modelProvider.trim().toLowerCase()],
    );
    const { rows } = await client.query<{ consent_id: string }>(
      `INSERT INTO project_review_consents (project_key, kind, awaited_providers, granted_by)
       VALUES ($1, $2, $3, $4) RETURNING consent_id`,
      [projectKey, kind, awaited.map((option) => option.model_provider), actor],
    );
    return { status: 'granted', consent: { consentId: rows[0].consent_id, kind } };
  });
}

export async function revokeReviewConsent(pool: Pool, projectKey: string, actor: string): Promise<boolean> {
  return transact(pool, projectKey, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE project_review_consents
          SET status = 'revoked', ended_by = $2, ended_at = clock_timestamp(), end_reason = 'revoked'
        WHERE project_key = $1 AND status = 'active'`,
      [projectKey, actor],
    );
    return rowCount === 1;
  });
}

export async function listReviewHolds(db: Queryable, projectKey: string): Promise<ReviewHoldRecord[]> {
  const { rows } = await db.query<{
    jira_key: string; run: number; workflow_id: string; stage: ReviewHoldStage;
    reason: ReviewHoldReason; continue_available: boolean; held_at: Date;
  }>(
    `SELECT jira_key, run, workflow_id, stage, reason, continue_available, held_at
       FROM run_review_holds WHERE project_key = $1 AND status = 'held' ORDER BY held_at`,
    [projectKey],
  );
  return rows.map((row) => ({
    jiraKey: row.jira_key,
    run: row.run,
    workflowId: row.workflow_id,
    stage: row.stage,
    reason: row.reason,
    continueAvailable: row.continue_available,
    heldAt: row.held_at.toISOString(),
  }));
}

export async function listReviewConsents(db: Queryable, projectKey: string): Promise<ReviewConsentRecord[]> {
  const { rows } = await db.query<ConsentRow>(
    `SELECT consent_id, kind, status, granted_by, granted_at, ended_by, ended_at, end_reason
       FROM project_review_consents WHERE project_key = $1 ORDER BY granted_at DESC LIMIT 20`,
    [projectKey],
  );
  return rows.map((row) => ({
    consentId: row.consent_id,
    kind: row.kind,
    status: row.status,
    grantedBy: row.granted_by,
    grantedAt: row.granted_at.toISOString(),
    endedBy: row.ended_by,
    endedAt: row.ended_at?.toISOString() ?? null,
    endReason: row.end_reason,
  }));
}

/** Read-only view of the Reviewer the Project would get now. Unlike a Run, it never expires consent. */
export async function previewReviewer(db: Queryable, projectKey: string, input: EvaluationInput): Promise<ReviewerSelection> {
  return selectReviewer({
    ...input,
    candidates: await readReviewerCandidates(db,projectKey),
    consent: await readActiveReviewConsent(db, projectKey),
  });
}
