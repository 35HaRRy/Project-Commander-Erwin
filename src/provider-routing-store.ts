import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { projectKeyFromJiraKey } from './auth.js';
import { resolveRunPolicy } from './project-policy-store.js';
import { readActiveReviewConsent } from './review-consent-store.js';
import {
  DEFAULT_MAX_ESCALATION_ROUNDS,
  normalizeProviderId,
  planEscalation,
  ProviderRoutingInputError,
  resolveStepRoute,
  validateEscalationTrigger,
  validateModelEnablement,
  validateProviderHealthState,
  validateRoutingBillingChoice,
  validateRoutingEffort,
  validateRoutingRole,
  validateRoutingTier,
  type EscalationTrigger,
  type HumanInterventionReason,
  type ModelEnablementRequirement,
  type ProviderHealthSnapshot,
  type ProviderHealthState,
  type RoutingBillingChoice,
  type RoutingEffort,
  type RoutingModelRecord,
  type RoutingProjectPolicy,
  type RoutingRole,
  type RoutingSelectionKind,
  type RoutingTier,
  type SessionHandoffSummary,
  type SkippedRoutingCandidate,
} from './provider-routing';

export class ProviderRoutingNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderRoutingNotFoundError';
  }
}

export class ProviderRoutingConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderRoutingConflictError';
  }
}

export class ProviderRoutingGateError extends Error {
  readonly missingRequirements: ModelEnablementRequirement[];

  constructor(message: string, missingRequirements: ModelEnablementRequirement[]) {
    super(message);
    this.name = 'ProviderRoutingGateError';
    this.missingRequirements = missingRequirements;
  }
}

export interface RegisterRoutingModelInput {
  modelKey?: string;
  provider: string;
  model: string;
  tier: RoutingTier;
  rank?: number;
  adapter: string;
  free?: boolean;
  billingChoices?: RoutingBillingChoice[];
  optional?: boolean;
  actor?: string;
}

export interface RecordModelVerificationInput {
  adapterSupported: boolean;
  termsVerified: boolean;
  termsReference: string;
  pricingVerified: boolean;
  inputPriceMicroUsdPerMillion: number;
  outputPriceMicroUsdPerMillion: number;
  dataUsePolicyVerified: boolean;
  dataRetentionPolicy: string;
  trainsOnCustomerData: boolean;
  actor?: string;
  verifiedAt?: Date;
}

export interface RecordModelEvaluationInput {
  passed: boolean;
  evaluationReference: string;
  score?: number | null;
  actor?: string;
  evaluatedAt?: Date;
}

export interface SetProviderHealthInput {
  state: ProviderHealthState;
  reason?: string | null;
  actor?: string;
  now?: Date;
}

export interface PersistedProviderHealth {
  provider: string;
  state: ProviderHealthState;
  reason: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface PersistedRoutingSession {
  sessionId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  role: RoutingRole;
  attemptNumber: number;
  round: number;
  previousSessionId: string | null;
  requestedTier: RoutingTier;
  tier: RoutingTier;
  effort: RoutingEffort;
  modelKey: string;
  model: string;
  provider: string;
  adapter: string;
  selection: RoutingSelectionKind;
  promotedFromTier: RoutingTier | null;
  securitySensitive: boolean;
  billingChoice: RoutingBillingChoice | null;
  projectConfidential: boolean;
  permittedProviders: string[] | null;
  implementerActualProvider: string | null;
  status: 'active' | 'completed' | 'handed-off' | 'escalated-to-human';
  handoffSummary: SessionHandoffSummary | null;
  skippedCandidates: SkippedRoutingCandidate[];
  reasons: string[];
  createdAt: string;
  closedAt: string | null;
}

export interface PersistedHumanIntervention {
  interventionId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  role: RoutingRole;
  sessionId: string | null;
  trigger: string;
  reason: HumanInterventionReason;
  failureContext: string | null;
  skippedCandidates: SkippedRoutingCandidate[];
  reasons: string[];
  createdAt: string;
}

export interface ResolveAndStartSessionInput {
  jiraKey: string;
  run: number;
  stepNumber: number;
  role: RoutingRole;
  workType?: string | null;
  requestedTier?: RoutingTier;
  requestedEffort?: RoutingEffort;
  securitySensitive?: boolean;
  billingChoice?: RoutingBillingChoice | null;
  implementerActualProvider?: string | null;
  project?: RoutingProjectPolicy | null;
  excludeProviders?: readonly string[];
  excludeModelKeys?: readonly string[];
  now?: Date;
}

export type ResolveAndStartSessionResult =
  | {
    status: 'routed';
    session: PersistedRoutingSession;
  }
  | {
    status: 'human-intervention-required';
    intervention: PersistedHumanIntervention;
  };

export interface EscalateSessionInput {
  trigger: EscalationTrigger;
  failureContext: string;
  completedWork?: string;
  nextInstructions?: string;
  maxRounds?: number;
  actor?: string;
  now?: Date;
}

export type EscalateSessionResult =
  | {
    status: 'escalated';
    action: 'effort-escalation' | 'tier-escalation' | 'fallback-switch';
    handoffRequired: true;
    previousSession: PersistedRoutingSession;
    session: PersistedRoutingSession;
    handoffSummary: SessionHandoffSummary;
  }
  | {
    status: 'human-intervention-required';
    previousSession: PersistedRoutingSession;
    intervention: PersistedHumanIntervention;
  };

export interface RunRoutingState {
  jiraKey: string;
  run: number;
  implementerActualProvider: string | null;
  sessions: PersistedRoutingSession[];
  interventions: PersistedHumanIntervention[];
}

interface ModelRow {
  model_key: string;
  provider: string;
  model: string;
  tier: RoutingTier;
  rank: number;
  adapter: string;
  is_free: boolean;
  billing_choices: string[];
  enabled: boolean;
  is_optional: boolean;
  adapter_supported: boolean;
  adapter_verified_at: Date | string | null;
  terms_verified: boolean;
  terms_reference: string | null;
  terms_verified_at: Date | string | null;
  pricing_verified: boolean;
  input_price_micro_usd_per_million: string | number | null;
  output_price_micro_usd_per_million: string | number | null;
  pricing_verified_at: Date | string | null;
  data_use_policy_verified: boolean;
  data_retention_policy: string | null;
  trains_on_customer_data: boolean;
  data_use_verified_at: Date | string | null;
  evaluation_passed: boolean;
  evaluation_reference: string | null;
  evaluation_score: number | null;
  evaluated_at: Date | string | null;
}

interface HealthRow {
  provider: string;
  state: ProviderHealthState;
  reason: string | null;
  updated_by: string;
  updated_at: Date | string;
}

interface SessionRow {
  session_id: string;
  jira_key: string;
  run: number;
  step_number: number;
  role: RoutingRole;
  attempt_number: number;
  round: number;
  previous_session_id: string | null;
  requested_tier: RoutingTier;
  tier: RoutingTier;
  effort: RoutingEffort;
  model_key: string;
  model: string;
  provider: string;
  adapter: string;
  selection: RoutingSelectionKind;
  promoted_from_tier: RoutingTier | null;
  security_sensitive: boolean;
  billing_choice: RoutingBillingChoice | null;
  project_confidential: boolean;
  permitted_providers: string[] | null;
  implementer_actual_provider: string | null;
  status: 'active' | 'completed' | 'handed-off' | 'escalated-to-human';
  handoff_summary: SessionHandoffSummary | null;
  skipped_candidates: SkippedRoutingCandidate[];
  reasons: string[];
  created_at: Date | string;
  closed_at: Date | string | null;
}

interface InterventionRow {
  intervention_id: string;
  jira_key: string;
  run: number;
  step_number: number;
  role: RoutingRole;
  session_id: string | null;
  trigger: string;
  reason: HumanInterventionReason;
  failure_context: string | null;
  skipped_candidates: SkippedRoutingCandidate[];
  reasons: string[];
  created_at: Date | string;
}

function toIso(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableInt(value: string | number | null): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function mapModelRow(row: ModelRow): RoutingModelRecord {
  return {
    modelKey: row.model_key,
    provider: row.provider,
    model: row.model,
    tier: row.tier,
    rank: row.rank,
    adapter: row.adapter,
    free: row.is_free,
    billingChoices: row.billing_choices as RoutingBillingChoice[],
    enabled: row.enabled,
    optional: row.is_optional,
    adapterSupported: row.adapter_supported,
    adapterVerifiedAt: toIso(row.adapter_verified_at),
    termsVerified: row.terms_verified,
    termsReference: row.terms_reference,
    termsVerifiedAt: toIso(row.terms_verified_at),
    pricingVerified: row.pricing_verified,
    inputPriceMicroUsdPerMillion: toNullableInt(row.input_price_micro_usd_per_million),
    outputPriceMicroUsdPerMillion: toNullableInt(row.output_price_micro_usd_per_million),
    pricingVerifiedAt: toIso(row.pricing_verified_at),
    dataUsePolicyVerified: row.data_use_policy_verified,
    dataRetentionPolicy: row.data_retention_policy,
    trainsOnCustomerData: row.trains_on_customer_data,
    dataUseVerifiedAt: toIso(row.data_use_verified_at),
    evaluationPassed: row.evaluation_passed,
    evaluationReference: row.evaluation_reference,
    evaluationScore: row.evaluation_score,
    evaluatedAt: toIso(row.evaluated_at),
  };
}

function mapHealthRow(row: HealthRow): PersistedProviderHealth {
  return {
    provider: row.provider,
    state: row.state,
    reason: row.reason,
    updatedBy: row.updated_by,
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function mapSessionRow(row: SessionRow): PersistedRoutingSession {
  return {
    sessionId: row.session_id,
    jiraKey: row.jira_key,
    run: row.run,
    stepNumber: row.step_number,
    role: row.role,
    attemptNumber: row.attempt_number,
    round: row.round,
    previousSessionId: row.previous_session_id,
    requestedTier: row.requested_tier,
    tier: row.tier,
    effort: row.effort,
    modelKey: row.model_key,
    model: row.model,
    provider: row.provider,
    adapter: row.adapter,
    selection: row.selection,
    promotedFromTier: row.promoted_from_tier,
    securitySensitive: row.security_sensitive,
    billingChoice: row.billing_choice,
    projectConfidential: row.project_confidential,
    permittedProviders: row.permitted_providers,
    implementerActualProvider: row.implementer_actual_provider,
    status: row.status,
    handoffSummary: row.handoff_summary,
    skippedCandidates: row.skipped_candidates ?? [],
    reasons: row.reasons ?? [],
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    closedAt: toIso(row.closed_at),
  };
}

function mapInterventionRow(row: InterventionRow): PersistedHumanIntervention {
  return {
    interventionId: row.intervention_id,
    jiraKey: row.jira_key,
    run: row.run,
    stepNumber: row.step_number,
    role: row.role,
    sessionId: row.session_id,
    trigger: row.trigger,
    reason: row.reason,
    failureContext: row.failure_context,
    skippedCandidates: row.skipped_candidates ?? [],
    reasons: row.reasons ?? [],
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function readCatalog(client: PoolClient | Pool): Promise<RoutingModelRecord[]> {
  const result = await client.query<ModelRow>(
    `SELECT * FROM provider_routing_models ORDER BY tier, rank, model_key`,
  );
  return result.rows.map(mapModelRow);
}

async function readHealthMap(
  client: PoolClient | Pool,
): Promise<Record<string, ProviderHealthSnapshot>> {
  const result = await client.query<HealthRow>(
    `SELECT provider, state, reason, updated_by, updated_at FROM provider_routing_health`,
  );
  const health: Record<string, ProviderHealthSnapshot> = {};
  for (const row of result.rows) {
    health[row.provider] = {
      state: row.state,
      reason: row.reason,
      updatedAt: toIso(row.updated_at),
    };
  }
  return health;
}

async function latestImplementerSession(
  client: PoolClient | Pool,
  jiraKey: string,
  run: number,
): Promise<{ provider: string; model_key: string } | null> {
  const result = await client.query<{ provider: string; model_key: string }>(
    `SELECT provider, model_key
       FROM provider_routing_sessions
      WHERE jira_key = $1 AND run = $2 AND role = 'implementer'
      ORDER BY created_at DESC, attempt_number DESC
      LIMIT 1`,
    [jiraKey, run],
  );
  return result.rows[0] ?? null;
}

export function pgProviderRoutingStore(pool: Pool) {
  return {
    async listModels(): Promise<RoutingModelRecord[]> {
      return readCatalog(pool);
    },

    async getModel(modelKey: string): Promise<RoutingModelRecord | null> {
      const result = await pool.query<ModelRow>(
        `SELECT * FROM provider_routing_models WHERE model_key = $1`,
        [modelKey],
      );
      return result.rows[0] ? mapModelRow(result.rows[0]) : null;
    },

    async registerModel(input: RegisterRoutingModelInput): Promise<RoutingModelRecord> {
      const provider = normalizeProviderId(input.provider);
      const model = input.model.trim();
      if (!model || model.length > 150) {
        throw new ProviderRoutingInputError('model must be a non-empty string up to 150 characters');
      }
      const tier = validateRoutingTier(input.tier);
      const adapter = input.adapter.trim().toLowerCase();
      if (!adapter || adapter.length > 100) {
        throw new ProviderRoutingInputError('adapter must be a non-empty string');
      }
      const rank = input.rank ?? 10;
      if (!Number.isInteger(rank) || rank < 0) {
        throw new ProviderRoutingInputError('rank must be a non-negative integer');
      }
      const billingChoices = (input.billingChoices ?? ['paid-api']).map((b) =>
        validateRoutingBillingChoice(b),
      );
      if (billingChoices.length === 0) {
        throw new ProviderRoutingInputError('billingChoices must contain at least one choice');
      }
      const modelKey = (input.modelKey?.trim() || `${provider}:${model}`);
      if (modelKey.length === 0 || modelKey.length > 200) {
        throw new ProviderRoutingInputError('modelKey must be between 1 and 200 characters');
      }
      const actor = input.actor?.trim() || 'operator';

      try {
        const result = await pool.query<ModelRow>(
          `INSERT INTO provider_routing_models (
             model_key, provider, model, tier, rank, adapter, is_free, billing_choices,
             enabled, is_optional, updated_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10)
           RETURNING *`,
          [
            modelKey,
            provider,
            model,
            tier,
            rank,
            adapter,
            input.free === true,
            billingChoices,
            input.optional !== false,
            actor,
          ],
        );
        return mapModelRow(result.rows[0]);
      } catch (error) {
        const pgErr = error as { code?: string };
        if (pgErr.code === '23505') {
          throw new ProviderRoutingConflictError(`Model '${modelKey}' already exists`);
        }
        throw error;
      }
    },

    async recordModelVerification(
      modelKey: string,
      input: RecordModelVerificationInput,
    ): Promise<RoutingModelRecord> {
      const verifiedAt = (input.verifiedAt ?? new Date()).toISOString();
      if (!Number.isSafeInteger(input.inputPriceMicroUsdPerMillion) || input.inputPriceMicroUsdPerMillion < 0) {
        throw new ProviderRoutingInputError('inputPriceMicroUsdPerMillion must be a non-negative integer');
      }
      if (!Number.isSafeInteger(input.outputPriceMicroUsdPerMillion) || input.outputPriceMicroUsdPerMillion < 0) {
        throw new ProviderRoutingInputError('outputPriceMicroUsdPerMillion must be a non-negative integer');
      }
      const termsReference = input.termsReference.trim();
      const dataRetentionPolicy = input.dataRetentionPolicy.trim();
      if (!termsReference) {
        throw new ProviderRoutingInputError('termsReference must be non-empty');
      }
      if (!dataRetentionPolicy) {
        throw new ProviderRoutingInputError('dataRetentionPolicy must be non-empty');
      }
      const actor = input.actor?.trim() || 'operator';

      const result = await pool.query<ModelRow>(
        `UPDATE provider_routing_models
            SET adapter_supported = $2,
                adapter_verified_at = CASE WHEN $2 THEN $3::timestamptz ELSE NULL END,
                terms_verified = $4,
                terms_reference = $5,
                terms_verified_at = CASE WHEN $4 THEN $3::timestamptz ELSE NULL END,
                pricing_verified = $6,
                input_price_micro_usd_per_million = $7,
                output_price_micro_usd_per_million = $8,
                pricing_verified_at = CASE WHEN $6 THEN $3::timestamptz ELSE NULL END,
                data_use_policy_verified = $9,
                data_retention_policy = $10,
                trains_on_customer_data = $11,
                data_use_verified_at = CASE WHEN $9 THEN $3::timestamptz ELSE NULL END,
                updated_by = $12,
                updated_at = clock_timestamp()
          WHERE model_key = $1
          RETURNING *`,
        [
          modelKey,
          input.adapterSupported,
          verifiedAt,
          input.termsVerified,
          termsReference,
          input.pricingVerified,
          input.inputPriceMicroUsdPerMillion,
          input.outputPriceMicroUsdPerMillion,
          input.dataUsePolicyVerified,
          dataRetentionPolicy,
          input.trainsOnCustomerData,
          actor,
        ],
      );
      if (!result.rows[0]) {
        throw new ProviderRoutingNotFoundError(`Model '${modelKey}' not found`);
      }
      return mapModelRow(result.rows[0]);
    },

    async recordModelEvaluation(
      modelKey: string,
      input: RecordModelEvaluationInput,
    ): Promise<RoutingModelRecord> {
      const evaluatedAt = (input.evaluatedAt ?? new Date()).toISOString();
      const reference = input.evaluationReference.trim();
      if (!reference) {
        throw new ProviderRoutingInputError('evaluationReference must be non-empty');
      }
      if (
        input.score !== undefined
        && input.score !== null
        && (typeof input.score !== 'number' || Number.isNaN(input.score) || input.score < 0 || input.score > 1)
      ) {
        throw new ProviderRoutingInputError('score must be between 0 and 1');
      }
      const actor = input.actor?.trim() || 'operator';

      const result = await pool.query<ModelRow>(
        `UPDATE provider_routing_models
            SET evaluation_passed = $2,
                evaluation_reference = $3,
                evaluation_score = $4,
                evaluated_at = $5::timestamptz,
                updated_by = $6,
                updated_at = clock_timestamp()
          WHERE model_key = $1
          RETURNING *`,
        [modelKey, input.passed, reference, input.score ?? null, evaluatedAt, actor],
      );
      if (!result.rows[0]) {
        throw new ProviderRoutingNotFoundError(`Model '${modelKey}' not found`);
      }
      return mapModelRow(result.rows[0]);
    },

    async setModelEnabled(
      modelKey: string,
      enabled: boolean,
      actor = 'operator',
    ): Promise<RoutingModelRecord> {
      return withTransaction(pool, async (client) => {
        const existingRes = await client.query<ModelRow>(
          `SELECT * FROM provider_routing_models WHERE model_key = $1 FOR UPDATE`,
          [modelKey],
        );
        if (!existingRes.rows[0]) {
          throw new ProviderRoutingNotFoundError(`Model '${modelKey}' not found`);
        }
        const record = mapModelRow(existingRes.rows[0]);
        if (enabled) {
          const check = validateModelEnablement(record);
          if (!check.eligible) {
            throw new ProviderRoutingGateError(
              `Cannot enable '${modelKey}': missing ${check.missingRequirements.join(', ')}`,
              check.missingRequirements,
            );
          }
        }
        const updated = await client.query<ModelRow>(
          `UPDATE provider_routing_models
              SET enabled = $2,
                  updated_by = $3,
                  updated_at = clock_timestamp()
            WHERE model_key = $1
            RETURNING *`,
          [modelKey, enabled, actor.trim() || 'operator'],
        );
        return mapModelRow(updated.rows[0]);
      });
    },

    async setProviderHealth(
      provider: string,
      input: SetProviderHealthInput,
    ): Promise<PersistedProviderHealth> {
      const normalized = normalizeProviderId(provider);
      const state = validateProviderHealthState(input.state);
      const reason = input.reason?.trim() || null;
      const actor = input.actor?.trim() || 'operator';
      const updatedAt = (input.now ?? new Date()).toISOString();

      const result = await pool.query<HealthRow>(
        `INSERT INTO provider_routing_health (provider, state, reason, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)
         ON CONFLICT (provider) DO UPDATE
           SET state = EXCLUDED.state,
               reason = EXCLUDED.reason,
               updated_by = EXCLUDED.updated_by,
               updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [normalized, state, reason, actor, updatedAt],
      );
      return mapHealthRow(result.rows[0]);
    },

    async listProviderHealth(): Promise<PersistedProviderHealth[]> {
      const result = await pool.query<HealthRow>(
        `SELECT provider, state, reason, updated_by, updated_at
           FROM provider_routing_health
          ORDER BY provider`,
      );
      return result.rows.map(mapHealthRow);
    },

    async resolveAndStartSession(
      input: ResolveAndStartSessionInput,
    ): Promise<ResolveAndStartSessionResult> {
      const role = validateRoutingRole(input.role);
      const jiraKey = input.jiraKey.trim();
      if (!jiraKey) throw new ProviderRoutingInputError('jiraKey is required');
      if (!Number.isInteger(input.run) || input.run < 1) {
        throw new ProviderRoutingInputError('run must be a positive integer');
      }
      if (!Number.isInteger(input.stepNumber) || input.stepNumber < 1 || input.stepNumber > 11) {
        throw new ProviderRoutingInputError('stepNumber must be an integer between 1 and 11');
      }
      if (input.requestedTier) validateRoutingTier(input.requestedTier);
      if (input.requestedEffort) validateRoutingEffort(input.requestedEffort);
      if (input.billingChoice) validateRoutingBillingChoice(input.billingChoice);

      return withTransaction(pool, async (client) => {
        const catalog = await readCatalog(client);
        const providerHealth = await readHealthMap(client);

        let effectiveImplementerProvider = input.implementerActualProvider
          ? normalizeProviderId(input.implementerActualProvider)
          : null;
        const implementer = role === 'reviewer'
          ? await latestImplementerSession(client, jiraKey, input.run)
          : null;
        effectiveImplementerProvider ??= implementer?.provider ?? null;
        const policy = await resolveRunPolicy(client, { jiraKey, run: input.run }, input.project);
        const reviewConsent = role === 'reviewer'
          ? await readActiveReviewConsent(client, projectKeyFromJiraKey(jiraKey))
          : null;

        const route = resolveStepRoute({
          catalog,
          role,
          workType: input.workType,
          requestedTier: input.requestedTier,
          requestedEffort: input.requestedEffort,
          securitySensitive: input.securitySensitive,
          billingChoice: input.billingChoice,
          implementerActualProvider: effectiveImplementerProvider,
          implementerModelKey: implementer?.model_key,
          reviewConsent,
          project: policy,
          providerHealth,
          excludeProviders: input.excludeProviders,
          excludeModelKeys: input.excludeModelKeys,
        });

        const nowIso = (input.now ?? new Date()).toISOString();

        if (route.status === 'human-intervention-required') {
          const interventionId = `hint-${randomUUID()}`;
          const res = await client.query<InterventionRow>(
            `INSERT INTO provider_routing_interventions (
               intervention_id, jira_key, run, step_number, role, session_id,
               trigger, reason, failure_context, skipped_candidates, reasons, created_at
             ) VALUES ($1, $2, $3, $4, $5, NULL, 'step-resolve', $6, NULL, $7::jsonb, $8::jsonb, $9::timestamptz)
             RETURNING *`,
            [
              interventionId,
              jiraKey,
              input.run,
              input.stepNumber,
              role,
              route.reason,
              JSON.stringify(route.skippedCandidates),
              JSON.stringify(route.reasons),
              nowIso,
            ],
          );
          return {
            status: 'human-intervention-required',
            intervention: mapInterventionRow(res.rows[0]),
          };
        }

        const sessionId = `rsess-${randomUUID()}`;
        const inserted = await client.query<SessionRow>(
          `INSERT INTO provider_routing_sessions (
             session_id, jira_key, run, step_number, role, attempt_number, round,
             previous_session_id, requested_tier, tier, effort, model_key, model,
             provider, adapter, selection, promoted_from_tier, security_sensitive,
             billing_choice, project_confidential, permitted_providers,
             implementer_actual_provider, status, handoff_summary,
             skipped_candidates, reasons, created_at, review_consent_id
           ) VALUES (
             $1, $2, $3, $4, $5, 1, 1,
             NULL, $6, $7, $8, $9, $10,
             $11, $12, $13, $14, $15,
             $16, $17, $18,
             $19, 'active', NULL,
             $20::jsonb, $21::jsonb, $22::timestamptz, $23
           )
           RETURNING *`,
          [
            sessionId,
            jiraKey,
            input.run,
            input.stepNumber,
            role,
            route.requestedTier,
            route.tier,
            route.effort,
            route.modelKey,
            route.model,
            route.provider,
            route.adapter,
            route.selection,
            route.promotedFromTier,
            input.securitySensitive === true,
            input.billingChoice ?? null,
            policy.confidential,
            policy.permittedProviders,
            effectiveImplementerProvider,
            JSON.stringify(route.skippedCandidates),
            JSON.stringify(route.reasons),
            nowIso,
            route.reviewConsentId ?? null,
          ],
        );
        return {
          status: 'routed',
          session: mapSessionRow(inserted.rows[0]),
        };
      });
    },

    async escalateSession(
      sessionId: string,
      input: EscalateSessionInput,
    ): Promise<EscalateSessionResult> {
      const trigger = validateEscalationTrigger(input.trigger);
      const failureContext = input.failureContext.trim();
      if (!failureContext) {
        throw new ProviderRoutingInputError('failureContext must be non-empty');
      }
      const now = input.now ?? new Date();
      const nowIso = now.toISOString();

      return withTransaction(pool, async (client) => {
        const currentRes = await client.query<SessionRow>(
          `SELECT * FROM provider_routing_sessions WHERE session_id = $1 FOR UPDATE`,
          [sessionId],
        );
        if (!currentRes.rows[0]) {
          throw new ProviderRoutingNotFoundError(`Routing session '${sessionId}' not found`);
        }
        const current = mapSessionRow(currentRes.rows[0]);
        if (current.status !== 'active') {
          throw new ProviderRoutingConflictError(
            `Routing session '${sessionId}' is already '${current.status}' and cannot be escalated again`,
          );
        }

        if (trigger === 'provider-outage' || trigger === 'connection-lost') {
          const healthState: ProviderHealthState = trigger === 'provider-outage'
            ? 'outage'
            : 'connection-lost';
          await client.query(
            `INSERT INTO provider_routing_health (provider, state, reason, updated_by, updated_at)
             VALUES ($1, $2, $3, $4, $5::timestamptz)
             ON CONFLICT (provider) DO UPDATE
               SET state = EXCLUDED.state,
                   reason = EXCLUDED.reason,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = EXCLUDED.updated_at`,
            [current.provider, healthState, failureContext, input.actor?.trim() || 'router', nowIso],
          );
        }

        const catalog = await readCatalog(client);
        const providerHealth = await readHealthMap(client);

        let implementerProvider = current.implementerActualProvider;
        let implementer: Awaited<ReturnType<typeof latestImplementerSession>> = null;
        if (current.role === 'reviewer') {
          implementer = await latestImplementerSession(client, current.jiraKey, current.run);
          implementerProvider = implementer?.provider ?? implementerProvider;
        }
        const policy = await resolveRunPolicy(client, { jiraKey: current.jiraKey, run: current.run }, {
          confidential: current.projectConfidential,
          permittedProviders: current.permittedProviders,
        });

        const plan = planEscalation({
          catalog,
          trigger,
          currentSession: {
            sessionId: current.sessionId,
            role: current.role,
            tier: current.tier,
            effort: current.effort,
            modelKey: current.modelKey,
            model: current.model,
            provider: current.provider,
            adapter: current.adapter,
            attemptNumber: current.attemptNumber,
            round: current.round,
            securitySensitive: current.securitySensitive,
            billingChoice: current.billingChoice,
            implementerActualProvider: implementerProvider,
          },
          failureContext,
          completedWork: input.completedWork,
          nextInstructions: input.nextInstructions,
          maxRounds: input.maxRounds ?? DEFAULT_MAX_ESCALATION_ROUNDS,
          implementerModelKey: implementer?.model_key,
          reviewConsent: current.role === 'reviewer'
            ? await readActiveReviewConsent(client, projectKeyFromJiraKey(current.jiraKey))
            : null,
          project: policy,
          providerHealth,
          now,
        });

        if (plan.status === 'human-intervention-required') {
          const closedRes = await client.query<SessionRow>(
            `UPDATE provider_routing_sessions
                SET status = 'escalated-to-human',
                    closed_at = $2::timestamptz
              WHERE session_id = $1
              RETURNING *`,
            [current.sessionId, nowIso],
          );

          const interventionId = `hint-${randomUUID()}`;
          const intRes = await client.query<InterventionRow>(
            `INSERT INTO provider_routing_interventions (
               intervention_id, jira_key, run, step_number, role, session_id,
               trigger, reason, failure_context, skipped_candidates, reasons, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::timestamptz)
             RETURNING *`,
            [
              interventionId,
              current.jiraKey,
              current.run,
              current.stepNumber,
              current.role,
              current.sessionId,
              trigger,
              plan.reason,
              failureContext,
              JSON.stringify(plan.skippedCandidates),
              JSON.stringify(plan.reasons),
              nowIso,
            ],
          );

          return {
            status: 'human-intervention-required',
            previousSession: mapSessionRow(closedRes.rows[0]),
            intervention: mapInterventionRow(intRes.rows[0]),
          };
        }

        const handedOffRes = await client.query<SessionRow>(
          `UPDATE provider_routing_sessions
              SET status = 'handed-off',
                  closed_at = $2::timestamptz
            WHERE session_id = $1
            RETURNING *`,
          [current.sessionId, nowIso],
        );

        const nextRound = trigger === 'ci-failure' || trigger === 'review-rejection'
          ? current.round + 1
          : current.round;
        const newSessionId = `rsess-${randomUUID()}`;
        const createdRes = await client.query<SessionRow>(
          `INSERT INTO provider_routing_sessions (
             session_id, jira_key, run, step_number, role, attempt_number, round,
             previous_session_id, requested_tier, tier, effort, model_key, model,
             provider, adapter, selection, promoted_from_tier, security_sensitive,
             billing_choice, project_confidential, permitted_providers,
             implementer_actual_provider, status, handoff_summary,
             skipped_candidates, reasons, created_at, review_consent_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, $12, $13,
             $14, $15, $16, $17, $18,
             $19, $20, $21,
             $22, 'active', $23::jsonb,
             $24::jsonb, $25::jsonb, $26::timestamptz, $27
           )
           RETURNING *`,
          [
            newSessionId,
            current.jiraKey,
            current.run,
            current.stepNumber,
            current.role,
            current.attemptNumber + 1,
            nextRound,
            current.sessionId,
            plan.route.requestedTier,
            plan.route.tier,
            plan.route.effort,
            plan.route.modelKey,
            plan.route.model,
            plan.route.provider,
            plan.route.adapter,
            plan.route.selection,
            plan.route.promotedFromTier,
            current.securitySensitive,
            current.billingChoice,
            policy.confidential,
            policy.permittedProviders,
            implementerProvider,
            JSON.stringify(plan.handoffSummary),
            JSON.stringify(plan.route.skippedCandidates),
            JSON.stringify(plan.route.reasons),
            nowIso,
            plan.route.reviewConsentId ?? null,
          ],
        );

        return {
          status: 'escalated',
          action: plan.action,
          handoffRequired: true,
          previousSession: mapSessionRow(handedOffRes.rows[0]),
          session: mapSessionRow(createdRes.rows[0]),
          handoffSummary: plan.handoffSummary,
        };
      });
    },

    async getRunRoutingState(jiraKey: string, run: number): Promise<RunRoutingState> {
      const [sessionsRes, interventionsRes] = await Promise.all([
        pool.query<SessionRow>(
          `SELECT * FROM provider_routing_sessions
            WHERE jira_key = $1 AND run = $2
            ORDER BY created_at ASC, attempt_number ASC`,
          [jiraKey, run],
        ),
        pool.query<InterventionRow>(
          `SELECT * FROM provider_routing_interventions
            WHERE jira_key = $1 AND run = $2
            ORDER BY created_at ASC`,
          [jiraKey, run],
        ),
      ]);
      const sessions = sessionsRes.rows.map(mapSessionRow);
      const implementerSessions = sessions.filter((s) => s.role === 'implementer');
      const implementerActualProvider = implementerSessions.length > 0
        ? implementerSessions[implementerSessions.length - 1].provider
        : null;

      return {
        jiraKey,
        run,
        implementerActualProvider,
        sessions,
        interventions: interventionsRes.rows.map(mapInterventionRow),
      };
    },

    async listHumanInterventions(
      jiraKey?: string,
      run?: number,
    ): Promise<PersistedHumanIntervention[]> {
      if (jiraKey && run !== undefined) {
        const res = await pool.query<InterventionRow>(
          `SELECT * FROM provider_routing_interventions
            WHERE jira_key = $1 AND run = $2
            ORDER BY created_at DESC`,
          [jiraKey, run],
        );
        return res.rows.map(mapInterventionRow);
      }
      if (jiraKey) {
        const res = await pool.query<InterventionRow>(
          `SELECT * FROM provider_routing_interventions
            WHERE jira_key = $1
            ORDER BY created_at DESC`,
          [jiraKey],
        );
        return res.rows.map(mapInterventionRow);
      }
      if (run !== undefined) {
        const res = await pool.query<InterventionRow>(
          `SELECT * FROM provider_routing_interventions
            WHERE run = $1
            ORDER BY created_at DESC`,
          [run],
        );
        return res.rows.map(mapInterventionRow);
      }
      const res = await pool.query<InterventionRow>(
        `SELECT * FROM provider_routing_interventions ORDER BY created_at DESC`,
      );
      return res.rows.map(mapInterventionRow);
    },
  };
}

export type ProviderRoutingStore = ReturnType<typeof pgProviderRoutingStore>;
