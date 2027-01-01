import { accountHasExecutableEvidence, accountSupportsModel, type AssignmentAccountEvidence } from './agent-assignments.js';
import { randomUUID } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/activity';
import type { Pool, PoolClient } from 'pg';
import { hasProjectPermission, projectKeyFromJiraKey, type UserPrincipal } from './auth.js';
import { isProductionMode } from './deployment-security.js';
import type { RunIdentity, RunKey, TokenPrice } from './contracts.js';
import { modelPolicyViolation } from './provider-policy.js';
import { resolveRunPolicy } from './project-policy-store.js';
import { estimateCapacityTokens, quotaLimitError, readingFreshness, refreshQuotaReading, type CapacityAccountBinding } from './provider-capacity-runtime.js';
import { pgAgentAssignmentStore } from './agent-assignment-store.js';
import { isJiraDispatchPayload, type SchedulerTask } from './task-scheduler.js';
import { pgProviderCapacityStore, observeSchedulerCapacity } from './provider-capacity-store.js';
import { emitTelemetry } from './telemetry.js';
import type { WorkPriority } from './provider-capacity.js';

type Queryable = Pick<Pool | PoolClient, 'query'>;
interface VerifiedModel {
  provider: string;
  is_free: boolean;
  trains_on_customer_data: boolean;
  input_price_micro_usd_per_million: string;
  output_price_micro_usd_per_million: string;
}
interface Account {
  account_id: string;
  connection_revision: string;
  validation_id: string;
  evidence: AssignmentAccountEvidence;
  billing: {choice: 'subscription' | 'paid-api'; paidApiOptIn?: boolean};
}

function reject(reason: string, retryAfter?: string | null): never {
  // Not an automatic provider-fallback instruction; a held/rejected operation remains in the
  // existing Lead recovery path. An operator must explicitly change a pinned assignment.
  emitTelemetry('lead.capacity.decision', {outcome: 'denied'});
  throw ApplicationFailure.nonRetryable(`Provider capacity admission denied: ${reason}${retryAfter ? `; next reset ${retryAfter}` : ''}`, 'ProviderCapacityHeld', {reason, retryAfter:retryAfter??null});
}

export async function readEligibleModel(db: Queryable, adapter: string, model: string, billingChoice: 'paid-api' | 'subscription', ignoreHealth=false): Promise<VerifiedModel | null> {
  const {rows} = await db.query<VerifiedModel>(
    `SELECT provider, is_free, trains_on_customer_data, input_price_micro_usd_per_million, output_price_micro_usd_per_million
     FROM provider_routing_models WHERE adapter = $1 AND model = $2 AND $3 = ANY(billing_choices)
       AND ($4::boolean OR NOT EXISTS (SELECT 1 FROM provider_routing_health h WHERE h.provider = provider_routing_models.provider AND h.state <> 'healthy'))
       AND enabled AND adapter_supported AND adapter_verified_at IS NOT NULL
       AND terms_verified AND terms_verified_at IS NOT NULL AND terms_reference IS NOT NULL
       AND pricing_verified AND pricing_verified_at IS NOT NULL
       AND input_price_micro_usd_per_million > 0 AND output_price_micro_usd_per_million > 0
       AND data_use_policy_verified AND data_use_verified_at IS NOT NULL AND data_retention_policy IS NOT NULL
       AND (NOT is_optional OR (evaluation_passed AND evaluated_at IS NOT NULL))`, [adapter, model, billingChoice, ignoreHealth]);
  return rows.length === 1 ? rows[0] : null;
}

export async function readAccount(db: Queryable, adapter: string, accountAlias: string, projectKey?: string): Promise<Account | null> {
  const {rows} = await db.query<Account>(
    `SELECT a.account_id, a.connection_revision, a.validation_id, a.billing,
            jsonb_build_object('accountId',a.account_id,'provider',a.provider,'accountAlias',a.account_alias,'connectionState',a.connection_state,
              'validationStatus',a.validation_status,'capabilities',a.capabilities,'validationSample',a.validation_sample) AS evidence
      FROM subscription_accounts a JOIN subscription_account_validations v ON v.account_id=a.account_id AND v.validation_id=a.validation_id AND v.status='available'
      WHERE a.provider = $1 AND a.account_alias = $2 AND a.connection_state = 'available' AND a.validation_status = 'available' AND subscription_account_owned(a.account_id)
      AND ($3::text IS NULL OR subscription_project_authorized(a.account_id,$3))`, [adapter, accountAlias,projectKey??null]);
  return rows.length === 1 && accountHasExecutableEvidence(rows[0].evidence) ? rows[0] : null;
}

/** Only a recent explicit outage recorded by a current global human administrator,
 * rather than a model error or generic connection failure, is a fallback trigger. */
export async function verifiedProviderOutage(db:Queryable,provider:string):Promise<boolean>{
  const {rows}=await db.query(`SELECT 1 FROM provider_routing_health WHERE provider=$1 AND state='outage' AND updated_at<=clock_timestamp() AND updated_at>clock_timestamp()-interval '15 minutes' AND can_apply_provider_fallback(updated_by,'',true)`,[provider]);
  return rows.length===1;
}

export function providerCapacityKey(provider: string, accountId: string): string {
  return `${provider}:${accountId}`;
}
export function adapterProvider(adapter: string): string | null {
  return adapter === 'claude-code' ? 'anthropic' : adapter === 'codex' ? 'openai' : null;
}

interface PolicySelection { provider: string; last_reading_at: Date | null; reliable_local_usage: boolean; quota_source: string }
export async function findCapacityPolicy(db: Queryable, provider: string, accountId?: string): Promise<PolicySelection | null> {
  const key = accountId ? providerCapacityKey(provider, accountId) : provider;
  const {rows} = await db.query<PolicySelection>(
    `SELECT provider, last_reading_at, reliable_local_usage, quota_source FROM provider_capacity_policies
      WHERE provider = ANY($1::text[]) ORDER BY (provider = $2) DESC LIMIT 1`, [[key, provider], key]);
  return rows[0] ?? null;
}

// A host operator configures read-only account quota collectors after confirming data access.
// No user input, adapter output, model or project field may define a URL or credential.
export function quotaRelayConfiguration(env: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  if (!env.ERWIN_QUOTA_RELAY_URLS) return {};
  const source: unknown = JSON.parse(env.ERWIN_QUOTA_RELAY_URLS);
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('ERWIN_QUOTA_RELAY_URLS must be a provider-to-HTTPS-URL mapping');
  const entries = Object.entries(source);
  if (entries.length > 32 || entries.some(([key, value]) => !/^[a-z0-9][a-z0-9:_-]{0,99}$/.test(key) || typeof value !== 'string' || value.length > 1024)) throw new Error('Invalid quota relay configuration');
  return Object.freeze(Object.fromEntries(entries)) as Readonly<Record<string, string>>;
}

export async function refreshProviderCapacity(pool: Pool, policy: PolicySelection, env: NodeJS.ProcessEnv, now: Date): Promise<void> {
  const freshness = readingFreshness(policy.last_reading_at, now, policy.reliable_local_usage);
  if (!freshness.refreshRequired) return;
  const configured = quotaRelayConfiguration(env);
  const url = Object.hasOwn(configured, policy.provider) ? configured[policy.provider] : undefined;
  if (!url) return;
  const receipt = await refreshQuotaReading(url, now, {allowLoopback: !isProductionMode(env), clock: () => new Date()});
  if (receipt) await pgProviderCapacityStore(pool).recordQuotaReading({provider: policy.provider, ...receipt});
}

/** The scheduler attempts configured read-only receipts before taking its global lease lock.
 * A stale/failing relay does not renew the prior receipt. The worker separately rechecks after budget approval. */
export async function refreshScheduledProviderCapacity(pool: Pool, now: Date, env = process.env): Promise<void> {
  const config = quotaRelayConfiguration(env);
  const providers = Object.keys(config);
  if (!providers.length) return;
  const {rows} = await pool.query<PolicySelection>(`SELECT provider, last_reading_at, reliable_local_usage, quota_source
    FROM provider_capacity_policies WHERE provider = ANY($1::text[])`, [providers]);
  // Bound simultaneous refreshes; no network work inside the scheduler transaction.
  for (let i=0; i<rows.length; i+=4) await Promise.all(rows.slice(i,i+4).map(row => refreshProviderCapacity(pool,row,env,now)));
}

function fixtureAllowsMissingPolicy(env: NodeJS.ProcessEnv): boolean {
  return !isProductionMode(env) && env.PC_ERWIN_TEST_UNCONFIGURED_CAPACITY === 'true';
}

function priorityFor(value: string | undefined): WorkPriority {
  return value === 'highest' ? 'critical' : value === 'high' ? 'high' : value === 'low' || value === 'lowest' ? 'low' : 'normal';
}

/** Holds only new native Jira starts on unavailable assigned Planner capacity. A paid consent
 * follows approved monetary reservation inside the Run, so it is never fabricated at intake.
 * Ordinary scheduler dependencies, WIP and manual holds still apply to every reset/retry. */
export async function schedulerProviderHolds(pool: Pool, client: PoolClient, tasks: SchedulerTask[], now: Date, env = process.env): Promise<Set<string>> {
  const held = new Set<string>();
  const queued = tasks.filter(task => task.status === 'queued' && isJiraDispatchPayload(task.payload));
  if (!queued.length) return held;
  const {rows: configured} = await client.query<{provider:string}>(
    `SELECT provider FROM provider_capacity_policies WHERE provider IN ('anthropic','openai') OR provider ~ '^(anthropic|openai):[0-9a-f-]{36}$'`);
  if (!configured.length && fixtureAllowsMissingPolicy(env)) return held;
  const assignments = pgAgentAssignmentStore(pool);
  const planners = new Map<string, Awaited<ReturnType<typeof assignments.resolveExecutableEffective>>['effective']['planner']>();
  const candidates: {task:SchedulerTask;provider:string}[]=[];
  for (const task of queued) {
    let planner = planners.get(task.projectKey);
    if (!planner) {
      planner = (await assignments.resolveExecutableEffective(task.projectKey, client)).effective.planner;
      planners.set(task.projectKey, planner);
    }
    const account = planner.accountAlias ? await readAccount(client, planner.agent, planner.accountAlias,task.projectKey) : null;
    const policy = await findCapacityPolicy(client, planner.modelProvider, account?.account_id);
    if (!policy) {
      if (!fixtureAllowsMissingPolicy(env)) held.add(`${task.jiraKey}/${task.run}`);
      continue;
    }
    if (!account || !accountSupportsModel(account.evidence,planner.model)) {held.add(`${task.jiraKey}/${task.run}`);continue;}
    const model = await readEligibleModel(client, planner.agent, planner.model, account.billing.choice);
    const project = await resolveRunPolicy(client,task);
    if (!model || modelPolicyViolation(project,{provider:model.provider,model:planner.model,free:model.is_free}) ||
      (project.confidential && model.trains_on_customer_data)) held.add(`${task.jiraKey}/${task.run}`);
    else candidates.push({task,provider:policy.provider});
  }
  // Worker capacity checks also lock multiple policies in ascending provider order.
  // Keep that order inside the scheduler transaction; only a genuine pending pace
  // decision takes a lock, and no budget or provider step is reserved at intake.
  candidates.sort((a,b)=>a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0);
  for (const {task,provider} of candidates) {
    const status=await observeSchedulerCapacity(client,provider,now,priorityFor(task.priority),task);
    if(!status || status.status !== 'allowed') held.add(`${task.jiraKey}/${task.run}`);
  }
  return held;
}

interface NativeAdmission {
  callId: string;
  run: RunIdentity;
  reservationId: string;
  stepNumber: number;
  reservedMicros: number;
  adapter: string;
  model: string;
  billingMode: 'subscription' | 'api';
  account?: CapacityAccountBinding;
}

export interface NativeCapacityLease {
  complete(tokens?: number, error?: unknown): Promise<void>;
}

/** Independent quota admission runs AFTER the monetary reservation and before prompt bytes.
 * Existing explicitly simulated development fixture workflows may lack quota configuration;
 * production and every paid call fail closed, and configured quotas are enforced in every mode. */
export async function admitNativeCapacity(pool: Pool, input: NativeAdmission, env: NodeJS.ProcessEnv = process.env): Promise<NativeCapacityLease | undefined> {
  const billingChoice = input.billingMode === 'api' ? 'paid-api' : 'subscription';
  const modelProvider = adapterProvider(input.adapter);
  if (!modelProvider) reject('unverified-provider');
  const policy = await findCapacityPolicy(pool, modelProvider, input.account?.accountId);
  if (!policy) {
    if (!fixtureAllowsMissingPolicy(env) || billingChoice === 'paid-api') reject('capacity-policy-missing');
    return; // Only explicit nonproduction synthetic subscription fixtures may take this branch.
  }
  if (!input.account) reject('account-binding-required');
  const account = await readAccount(pool, input.adapter, input.account.accountAlias,projectKeyFromJiraKey(input.run.jiraKey));
  // Do not let a missing or changed account skip the narrower capacity and billing gate.
  if (input.account && (!account || !accountSupportsModel(account.evidence,input.model) || account.billing.choice !== billingChoice || account.account_id !== input.account.accountId
      || account.connection_revision !== input.account.connectionRevision || account.validation_id !== input.account.validationId)) reject('account-or-billing-changed');
  if (billingChoice === 'paid-api' && !account) reject('task-paid-consent-required');
  const healthyModel = await readEligibleModel(pool, input.adapter, input.model, billingChoice);
  const outage = !healthyModel && billingChoice==='subscription' && await verifiedProviderOutage(pool,modelProvider);
  const model = healthyModel ?? (outage ? await readEligibleModel(pool,input.adapter,input.model,billingChoice,true) : null);
  if (!model || model.provider !== modelProvider) reject('model-eligibility-unverified');
  const project = await resolveRunPolicy(pool, input.run);
  if (modelPolicyViolation(project, {provider:model.provider, model:input.model, free:model.is_free}) || (project.confidential && model.trains_on_customer_data)) reject('model-policy-denied');
  if(outage)reject('verified-provider-outage');
  const price: TokenPrice = {inputMicrosPerMillionTokens: Number(model.input_price_micro_usd_per_million), outputMicrosPerMillionTokens: Number(model.output_price_micro_usd_per_million)};
  const estimatedTokens = estimateCapacityTokens(input.reservedMicros, price);
  if (!estimatedTokens) reject('capacity-estimate-unavailable');
  const now = new Date();
  await refreshProviderCapacity(pool, policy, env, now);
  const { rows: priorityRows } = await pool.query<{ priority: string }>('SELECT priority FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2', [input.run.jiraKey, input.run.run]);
  const priority = priorityFor(priorityRows[0]?.priority);
  const store = pgProviderCapacityStore(pool);
  const checked = await store.checkStepCapacity({budgetReservationId:input.reservationId, jiraKey:input.run.jiraKey, run:input.run.run,
    stepNumber:input.stepNumber, provider:policy.provider, model:input.model, estimatedTokens, priority, billingChoice},
    {callId:input.callId, adapter:input.adapter, accountId:account?.account_id, accountAlias:input.account.accountAlias, connectionRevision:input.account.connectionRevision, validationId:input.account.validationId, estimatedAdditionalCostMicros:billingChoice === 'paid-api' ? input.reservedMicros : undefined});
  if (checked.status !== 'allowed' || !checked.stepCheckId || checked.assignedProvider !== policy.provider) reject(checked.reason ?? checked.status,checked.retryAfter);
  emitTelemetry('lead.capacity.decision', {outcome:'allowed'});
  const id = checked.stepCheckId;
  return {
    async complete(tokens, error) {
      // Unknown usage consumes the conservative estimate. A durable unfinished lease is
      // kept across crashes, so restart cannot silently restore quota within the window.
      const actual = tokens ?? estimatedTokens;
      const limit = quotaLimitError(error, new Date());
      if (limit && account && policy.provider === providerCapacityKey(modelProvider, account.account_id)) {
        // A verified account's limit is not provider-wide health evidence. Keep paid consent
        // consumption and capacity audit even on partial/uncertain result.
        await store.recordLimitError({provider:policy.provider, ...limit});
      }
      await store.completeStepUsage({stepCheckId:id, actualTokens:actual});
      emitTelemetry('lead.capacity.decision', {outcome:error ? 'failure' : 'success'});
    },
  };
}

export interface PaidConsentInput extends RunKey {
  adapter: string;
  model: string;
  accountAlias: string;
  approvedAdditionalCostMicros: number;
}

async function pendingPaidEstimate(db: Queryable, input: RunKey & {model:string}, accountId:string): Promise<number> {
  const {rows} = await db.query<{estimate:string}>(`SELECT GREATEST(
       (SELECT COALESCE(sum(reserved_cost_micros),0) FROM step_budget_reservations WHERE jira_key=$1 AND run=$2 AND status='reserved'),
       COALESCE((SELECT estimated_additional_cost_micros FROM provider_capacity_steps WHERE jira_key=$1 AND run=$2
         AND native_account_id=$3 AND assigned_model=$4 AND lifecycle_status='blocked' AND hold_reason IN ('task-paid-consent-required','task-paid-consent-ceiling')
         ORDER BY started_at DESC LIMIT 1),0))::text AS estimate`,[input.jiraKey,input.run,accountId,input.model]);
  return Number(rows[0]?.estimate??0);
}

export async function previewTaskPaidCost(pool: Pool, input: RunKey & Pick<PaidConsentInput,'adapter'|'model'|'accountAlias'>, actor: UserPrincipal): Promise<{estimatedAdditionalCostMicros:number} | null> {
  if (actor.kind !== 'user' || !hasProjectPermission(actor,'admin',projectKeyFromJiraKey(input.jiraKey))) return null;
  const account = await readAccount(pool,input.adapter,input.accountAlias,projectKeyFromJiraKey(input.jiraKey));
  const model = await readEligibleModel(pool,input.adapter,input.model,'paid-api');
  const policy = await resolveRunPolicy(pool,input);
  if (!account || !accountSupportsModel(account.evidence,input.model) || account.billing.choice !== 'paid-api' || account.billing.paidApiOptIn !== true || !model || modelPolicyViolation(policy,{provider:model.provider,model:input.model,free:model.is_free}) || (policy.confidential && model.trains_on_customer_data)) return null;
  const amount=await pendingPaidEstimate(pool,input,account.account_id);
  return Number.isSafeInteger(amount) && amount>0 ? {estimatedAdditionalCostMicros:amount} : null;
}

/** Immutable, exact account revision and Task/Run grant. Only a verified fresh human may
 * create one; service credentials and untrusted source fields cannot authorize billing. */
export async function grantTaskPaidConsent(pool: Pool, input: PaidConsentInput, actor: UserPrincipal): Promise<{consentId:string;approvedAdditionalCostMicros:number} | null> {
  const authAge=Date.now()-Date.parse(actor.authenticatedAt);
  if (actor.kind !== 'user' || !Number.isFinite(authAge) || authAge<0 || authAge>15*60_000 || !hasProjectPermission(actor, 'admin', projectKeyFromJiraKey(input.jiraKey))
    || !Number.isSafeInteger(input.approvedAdditionalCostMicros) || input.approvedAdditionalCostMicros <= 0) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('task-paid-consent'), hashtext($1))", [`${input.jiraKey}/${input.run}`]);
    const account = await readAccount(client, input.adapter, input.accountAlias,projectKeyFromJiraKey(input.jiraKey));
    const model = await readEligibleModel(client, input.adapter, input.model, 'paid-api');
    const project = await resolveRunPolicy(client, input);
    const estimate = account ? await pendingPaidEstimate(client,input,account.account_id) : 0;
    if (!account || !accountSupportsModel(account.evidence,input.model) || account.billing.choice !== 'paid-api' || account.billing.paidApiOptIn !== true || !model ||
      modelPolicyViolation(project,{provider:model.provider,model:input.model,free:model.is_free}) || (project.confidential && model.trains_on_customer_data)
      || !Number.isSafeInteger(estimate) || estimate <= 0 || input.approvedAdditionalCostMicros < estimate) {await client.query('ROLLBACK');return null;}
    const consentId = randomUUID();
    const {rows} = await client.query<{consent_id:string;approved_additional_cost_micros:string}>(
      `INSERT INTO task_paid_api_consents (consent_id,jira_key,run,adapter,model,account_id,connection_revision,validation_id,approved_additional_cost_micros,granted_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (jira_key,run,adapter,model,account_id,connection_revision,validation_id) DO NOTHING
       RETURNING consent_id, approved_additional_cost_micros::text`,
      [consentId,input.jiraKey,input.run,input.adapter,input.model,account.account_id,account.connection_revision,account.validation_id,input.approvedAdditionalCostMicros,actor.actor]);
    const existing = rows[0] ?? (await client.query<{consent_id:string;approved_additional_cost_micros:string}>(
      `SELECT consent_id, approved_additional_cost_micros::text FROM task_paid_api_consents WHERE jira_key=$1 AND run=$2 AND adapter=$3 AND model=$4 AND account_id=$5 AND connection_revision=$6 AND validation_id=$7`,
      [input.jiraKey,input.run,input.adapter,input.model,account.account_id,account.connection_revision,account.validation_id])).rows[0];
    await client.query('COMMIT');
    return existing && Number(existing.approved_additional_cost_micros) === input.approvedAdditionalCostMicros ? {consentId:existing.consent_id,approvedAdditionalCostMicros:input.approvedAdditionalCostMicros} : null;
  } catch (error) { await client.query('ROLLBACK').catch(()=>undefined); throw error; }
  finally {client.release();}
}
