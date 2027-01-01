import {authoritativeLimitReset} from './provider-capacity-runtime.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { readingFreshness, type ReadingFreshness } from './provider-capacity-runtime.js';
import { resolveRunPolicy } from './project-policy-store.js';
import {
  agentWeeklyLimitTokens,
  allowedPaceTokens,
  DEFAULT_PACE_BUFFER_PERCENT,
  evaluateProviderCapacity,
  FIVE_HOUR_WINDOW_MS,
  interactiveReserveTokens,
  normalizeProviderName,
  ProviderCapacityInputError,
  selectPermittedFallback,
  validateCapacityBillingChoice,
  validateCapacitySource,
  validateNonNegativeTokens,
  validatePaceBufferPercent,
  validateWeeklyPaceDecision,
  validateWorkPriority,
  WEEK_WINDOW_MS,
  weeklyPaceDecisions,
  type ProviderCapacityEvaluation,
  type CapacityBillingChoice,
  type CapacitySource,
  type FallbackCandidate,
  type FallbackRejection,
  type PaceStatus,
  type ProviderCapacityPolicy,
  type WeeklyPaceDecision,
  type WorkPriority,
} from './provider-capacity';

interface PolicyRow {
  provider: string;
  billing_choice: CapacityBillingChoice;
  quota_source: CapacitySource;
  five_hour_limit_tokens: string | number;
  five_hour_used_tokens: string | number;
  five_hour_window_started_at: Date;
  five_hour_reset_at: Date;
  five_hour_full_until: Date | null;
  weekly_limit_tokens: string | number;
  weekly_used_tokens: string | number;
  week_started_at: Date;
  weekly_reset_at: Date;
  weekly_full_until: Date | null;
  pace_buffer_percent: number;
  pace_status: PaceStatus;
  active_pace_decision: WeeklyPaceDecision | null;
  pace_decision_actor: string | null;
  pace_decision_reason: string | null;
  pace_decided_at: Date | null;
  last_reading_at: Date | null;
  reliable_local_usage: boolean;
  updated_at: Date;
}

interface StepRow {
  step_check_id: string;
  budget_reservation_id: string;
  jira_key: string;
  run: number;
  step_number: number;
  requested_provider: string;
  assigned_provider: string;
  assigned_model: string | null;
  billing_choice: CapacityBillingChoice;
  priority: WorkPriority;
  estimated_tokens: string | number;
  actual_tokens: string | number | null;
  native_call_id?: string | null;
  decision_status: string;
  lifecycle_status: 'running' | 'completed' | 'blocked';
  started_at: Date;
  completed_at: Date | null;
}

interface NotificationRow {
  notification_id: string;
  provider: string;
  event_type: NotificationEventType;
  billing_choice: CapacityBillingChoice;
  reason: string;
  reset_at: Date | null;
  fallback_provider: string | null;
  details: Record<string, unknown>;
  created_at: Date;
}

interface PaceResetRow {
  reset_id: string;
  provider: string;
  closed_week_started_at: Date;
  next_week_started_at: Date;
  next_weekly_reset_at: Date;
  closed_weekly_used_tokens: string | number;
  cleared_pace_decision: WeeklyPaceDecision | null;
  preserved_running_steps: number;
  trigger: string;
  actor: string;
  reset_at: Date;
}

export type NotificationEventType =
  | 'five-hour-window-full'
  | 'provider-limit-error'
  | 'interactive-reserve-reached'
  | 'weekly-pace-exceeded'
  | 'fallback-selected'
  | 'waiting-for-reset'
  | 'pace-decision-recorded'
  | 'pace-reset'
  | 'quota-reading-unavailable';

export interface ProviderCapacitySummary {
  provider: string;
  billingChoice: CapacityBillingChoice;
  quotaSource: CapacitySource;
  fiveHourLimitTokens: number;
  fiveHourUsedTokens: number;
  remainingFiveHourTokens: number;
  fiveHourWindowStartedAt: string;
  fiveHourResetAt: string;
  fiveHourFullUntil: string | null;
  weeklyLimitTokens: number;
  weeklyUsedTokens: number;
  interactiveReserveTokens: number;
  agentWeeklyLimitTokens: number;
  remainingAgentWeeklyTokens: number;
  allowedPaceTokens: number;
  weekStartedAt: string;
  weeklyResetAt: string;
  weeklyFullUntil: string | null;
  paceBufferPercent: number;
  paceStatus: PaceStatus;
  activePaceDecision: WeeklyPaceDecision | null;
  paceDecisionActor: string | null;
  paceDecisionReason: string | null;
  paceDecidedAt: string | null;
  lastReadingAt: string | null;
  reliableLocalUsage: boolean;
  reading: ReadingFreshness;
  runningStepsCount: number;
}

export interface ProviderCapacityNotificationRecord {
  notificationId: string;
  provider: string;
  eventType: NotificationEventType;
  billingChoice: CapacityBillingChoice;
  reason: string;
  resetAt: string | null;
  fallbackProvider: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ProviderCapacityStepRecord {
  stepCheckId: string;
  budgetReservationId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  requestedProvider: string;
  assignedProvider: string;
  assignedModel: string | null;
  billingChoice: CapacityBillingChoice;
  priority: WorkPriority;
  estimatedTokens: number;
  actualTokens: number | null;
  decisionStatus: string;
  lifecycleStatus: 'running' | 'completed' | 'blocked';
  startedAt: string;
  completedAt: string | null;
}

export interface ProviderPaceResetRecord {
  resetId: string;
  provider: string;
  closedWeekStartedAt: string;
  nextWeekStartedAt: string;
  nextWeeklyResetAt: string;
  closedWeeklyUsedTokens: number;
  clearedPaceDecision: WeeklyPaceDecision | null;
  preservedRunningSteps: number;
  trigger: string;
  actor: string;
  resetAt: string;
}

export interface ConfigureProviderInput {
  provider: string;
  billingChoice: CapacityBillingChoice;
  quotaSource?: CapacitySource;
  reliableLocalUsage?: boolean;
  fiveHourLimitTokens: number;
  fiveHourUsedTokens?: number;
  fiveHourWindowStartedAt?: string;
  fiveHourResetAt?: string;
  weeklyLimitTokens: number;
  weeklyUsedTokens?: number;
  weekStartedAt?: string;
  weeklyResetAt?: string;
  paceBufferPercent?: number;
  now?: string;
}

export interface RecordQuotaReadingInput {
  provider: string;
  fiveHourLimitTokens?: number;
  fiveHourUsedTokens?: number;
  fiveHourRemainingTokens?: number;
  fiveHourResetAt: string;
  weeklyLimitTokens?: number;
  weeklyUsedTokens?: number;
  weeklyRemainingTokens?: number;
  weeklyResetAt: string;
  recordedAt?: string;
}

export interface RecordLimitErrorInput {
  provider: string;
  scope?: 'five-hour' | 'weekly';
  resetAt: string;
  stepCheckId?: string;
  spentTokens?: number;
  reason?: string;
  now?: string;
}

export interface CheckStepCapacityInput {
  budgetReservationId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  provider: string;
  model?: string;
  billingChoice?: CapacityBillingChoice;
  estimatedTokens: number;
  priority?: WorkPriority;
  role?: 'planner' | 'implementer' | 'reviewer';
  implementerProvider?: string;
  permittedProviders?: string[];
  confidential?: boolean;
  fallbackCandidates?: FallbackCandidate[];
  now?: string;
}

export interface CheckStepCapacityResult {
  status:
    | 'budget-not-approved'
    | 'allowed'
    | 'fallback'
    | 'wait'
    | 'paused-for-pace-decision'
    | 'postponed-low-priority'
    | 'stopped-by-pace-decision';
  reason?: string;
  stepCheckId?: string;
  assignedProvider?: string;
  assignedModel?: string | null;
  billingChoice?: CapacityBillingChoice;
  quotaSource?: CapacitySource;
  retryAfter?: string | null;
  notifications?: ProviderCapacityNotificationRecord[];
  rejectedFallbacks?: FallbackRejection[];
  availableDecisions?: readonly WeeklyPaceDecision[];
  provider?: ProviderCapacitySummary;
}

export interface CompleteStepUsageInput {
  stepCheckId: string;
  actualTokens: number;
  now?: string;
}

export interface CompleteStepUsageResult {
  status: 'completed' | 'duplicate';
  duplicate: boolean;
  step: ProviderCapacityStepRecord;
  provider: ProviderCapacitySummary;
}

export interface RecordPaceDecisionInput {
  provider: string;
  decision: WeeklyPaceDecision;
  actor: string;
  reason?: string;
  now?: string;
}

export interface ResetWeeklyPaceInput {
  provider: string;
  nextWeekStartedAt: string;
  nextWeeklyResetAt?: string;
  trigger?: string;
  actor?: string;
  now?: string;
}

export interface ResetWeeklyPaceResult {
  duplicate: boolean;
  reset: ProviderPaceResetRecord;
  provider: ProviderCapacitySummary;
}

export interface ProviderCapacityOverview {
  providers: ProviderCapacitySummary[];
  notifications: ProviderCapacityNotificationRecord[];
  paceResets: ProviderPaceResetRecord[];
}

function parseTimestamp(value: string | undefined, field: string, fallback?: Date): Date {
  if (value === undefined) {
    if (fallback) return fallback;
    throw new ProviderCapacityInputError(`${field} is required`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ProviderCapacityInputError(`${field} must be a valid ISO-8601 timestamp`);
  }
  return date;
}

function toPolicy(row: PolicyRow): ProviderCapacityPolicy {
  return {
    provider: row.provider,
    billingChoice: row.billing_choice,
    quotaSource: row.quota_source,
    lastReadingAt: row.last_reading_at,
    reliableLocalUsage: row.reliable_local_usage,
    fiveHourLimitTokens: Number(row.five_hour_limit_tokens),
    fiveHourUsedTokens: Number(row.five_hour_used_tokens),
    fiveHourWindowStartedAt: row.five_hour_window_started_at,
    fiveHourResetAt: row.five_hour_reset_at,
    fiveHourFullUntil: row.five_hour_full_until,
    weeklyLimitTokens: Number(row.weekly_limit_tokens),
    weeklyUsedTokens: Number(row.weekly_used_tokens),
    weekStartedAt: row.week_started_at,
    weeklyResetAt: row.weekly_reset_at,
    weeklyFullUntil: row.weekly_full_until,
    paceBufferPercent: Number(row.pace_buffer_percent),
    paceStatus: row.pace_status,
    activePaceDecision: row.active_pace_decision,
  };
}

function toSummary(row: PolicyRow, now: Date, runningStepsCount: number): ProviderCapacitySummary {
  const policy = toPolicy(row);
  const fiveHourResetElapsed = now.getTime() >= policy.fiveHourResetAt.getTime();
  const weeklyResetElapsed = now.getTime() >= policy.weeklyResetAt.getTime();
  const effectiveFiveHourUsed = fiveHourResetElapsed ? 0 : policy.fiveHourUsedTokens;
  const effectiveWeeklyUsed = weeklyResetElapsed ? 0 : policy.weeklyUsedTokens;
  const reserve = interactiveReserveTokens(policy.weeklyLimitTokens);
  const agentLimit = agentWeeklyLimitTokens(policy.weeklyLimitTokens);
  const allowedPace = allowedPaceTokens(
    policy.weeklyLimitTokens,
    weeklyResetElapsed ? policy.weeklyResetAt : policy.weekStartedAt,
    now,
    policy.paceBufferPercent,
    weeklyResetElapsed ? new Date(policy.weeklyResetAt.getTime() + WEEK_WINDOW_MS) : policy.weeklyResetAt,
  );
  const activeFiveHourFull = policy.fiveHourFullUntil && now.getTime() < policy.fiveHourFullUntil.getTime()
    ? policy.fiveHourFullUntil.toISOString()
    : null;
  const activeWeeklyFull = policy.weeklyFullUntil && now.getTime() < policy.weeklyFullUntil.getTime()
    ? policy.weeklyFullUntil.toISOString()
    : null;

  return {
    provider: policy.provider,
    billingChoice: policy.billingChoice,
    quotaSource: policy.quotaSource,
    fiveHourLimitTokens: policy.fiveHourLimitTokens,
    fiveHourUsedTokens: effectiveFiveHourUsed,
    remainingFiveHourTokens: activeFiveHourFull
      ? 0
      : Math.max(0, policy.fiveHourLimitTokens - effectiveFiveHourUsed),
    fiveHourWindowStartedAt: policy.fiveHourWindowStartedAt.toISOString(),
    fiveHourResetAt: policy.fiveHourResetAt.toISOString(),
    fiveHourFullUntil: activeFiveHourFull,
    weeklyLimitTokens: policy.weeklyLimitTokens,
    weeklyUsedTokens: effectiveWeeklyUsed,
    interactiveReserveTokens: reserve,
    agentWeeklyLimitTokens: agentLimit,
    remainingAgentWeeklyTokens: activeWeeklyFull
      ? 0
      : Math.max(0, agentLimit - effectiveWeeklyUsed),
    allowedPaceTokens: allowedPace,
    weekStartedAt: policy.weekStartedAt.toISOString(),
    weeklyResetAt: policy.weeklyResetAt.toISOString(),
    weeklyFullUntil: activeWeeklyFull,
    paceBufferPercent: policy.paceBufferPercent,
    paceStatus: policy.paceStatus,
    activePaceDecision: policy.activePaceDecision,
    paceDecisionActor: row.pace_decision_actor,
    paceDecisionReason: row.pace_decision_reason,
    paceDecidedAt: row.pace_decided_at?.toISOString() ?? null,
    lastReadingAt: row.last_reading_at?.toISOString() ?? null,
    reliableLocalUsage: row.reliable_local_usage,
    reading: readingFreshness(row.last_reading_at, now, row.reliable_local_usage),
    runningStepsCount,
  };
}

function toStepRecord(row: StepRow): ProviderCapacityStepRecord {
  return {
    stepCheckId: row.step_check_id,
    budgetReservationId: row.budget_reservation_id,
    jiraKey: row.jira_key,
    run: Number(row.run),
    stepNumber: Number(row.step_number),
    requestedProvider: row.requested_provider,
    assignedProvider: row.assigned_provider,
    assignedModel: row.assigned_model,
    billingChoice: row.billing_choice,
    priority: row.priority,
    estimatedTokens: Number(row.estimated_tokens),
    actualTokens: row.actual_tokens === null ? null : Number(row.actual_tokens),
    decisionStatus: row.decision_status,
    lifecycleStatus: row.lifecycle_status,
    startedAt: row.started_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

function toNotificationRecord(row: NotificationRow): ProviderCapacityNotificationRecord {
  return {
    notificationId: row.notification_id,
    provider: row.provider,
    eventType: row.event_type,
    billingChoice: row.billing_choice,
    reason: row.reason,
    resetAt: row.reset_at?.toISOString() ?? null,
    fallbackProvider: row.fallback_provider,
    details: row.details ?? {},
    createdAt: row.created_at.toISOString(),
  };
}

function toPaceResetRecord(row: PaceResetRow): ProviderPaceResetRecord {
  return {
    resetId: row.reset_id,
    provider: row.provider,
    closedWeekStartedAt: row.closed_week_started_at.toISOString(),
    nextWeekStartedAt: row.next_week_started_at.toISOString(),
    nextWeeklyResetAt: row.next_weekly_reset_at.toISOString(),
    closedWeeklyUsedTokens: Number(row.closed_weekly_used_tokens),
    clearedPaceDecision: row.cleared_pace_decision,
    preservedRunningSteps: Number(row.preserved_running_steps),
    trigger: row.trigger,
    actor: row.actor,
    resetAt: row.reset_at.toISOString(),
  };
}

async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  } finally {
    client.release();
  }
}

async function runningStepsCountFor(client: PoolClient, provider: string): Promise<number> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM provider_capacity_steps
     WHERE assigned_provider = $1 AND lifecycle_status = 'running'`,
    [provider],
  );
  return Number(result.rows[0]?.count ?? 0);
}

interface RunningReservedTokens {
  fiveHourReserved: number;
  weeklyReserved: number;
}

async function runningReservedTokensFor(
  client: Pick<PoolClient, 'query'>,
  policies: Map<string, PolicyRow>,
): Promise<Map<string, RunningReservedTokens>> {
  const reserved = new Map<string, RunningReservedTokens>();
  const providers = Array.from(policies.keys());
  if (providers.length === 0) return reserved;
  const rows = await client.query<{
    assigned_provider: string;
    estimated_tokens: string;
    started_at: Date;
    native_call_id: string | null;
  }>(
    `SELECT assigned_provider, estimated_tokens::text, started_at, native_call_id
     FROM provider_capacity_steps
     WHERE assigned_provider = ANY($1::text[]) AND lifecycle_status = 'running'`,
    [providers],
  );
  for (const row of rows.rows) {
    const policy = policies.get(row.assigned_provider);
    if (!policy) continue;
    const tokens = Number(row.estimated_tokens);
    const current = reserved.get(row.assigned_provider) ?? { fiveHourReserved: 0, weeklyReserved: 0 };
    if (row.native_call_id || row.started_at.getTime() >= policy.five_hour_window_started_at.getTime()) {
      current.fiveHourReserved += tokens;
    }
    if (row.native_call_id || row.started_at.getTime() >= policy.week_started_at.getTime()) {
      current.weeklyReserved += tokens;
    }
    reserved.set(row.assigned_provider, current);
  }
  return reserved;
}

function toPolicyWithReserved(row: PolicyRow, reserved?: RunningReservedTokens): ProviderCapacityPolicy {
  const base = toPolicy(row);
  if (!reserved) return base;
  return {
    ...base,
    fiveHourUsedTokens: base.fiveHourUsedTokens + reserved.fiveHourReserved,
    weeklyUsedTokens: base.weeklyUsedTokens + reserved.weeklyReserved,
  };
}

/** Read-only projected rollovers use the same window boundaries as the durable
 * worker transition. Apply the rollover before adding in-flight reservations:
 * evaluateProviderCapacity otherwise zeros both old usage and reserved tokens. */
function projectQuotaWindows(row:PolicyRow,now:Date):PolicyRow {
  let effective=row;
  if (now >= row.five_hour_reset_at) {
    const start=new Date(+row.five_hour_reset_at+Math.floor((+now-+row.five_hour_reset_at)/FIVE_HOUR_WINDOW_MS)*FIVE_HOUR_WINDOW_MS);
    effective={...effective,five_hour_used_tokens:'0',five_hour_window_started_at:start,five_hour_reset_at:new Date(+start+FIVE_HOUR_WINDOW_MS),
      five_hour_full_until:row.five_hour_full_until && now<row.five_hour_full_until?row.five_hour_full_until:null};
  }
  if (now >= row.weekly_reset_at) {
    const start=new Date(+row.weekly_reset_at+Math.floor((+now-+row.weekly_reset_at)/WEEK_WINDOW_MS)*WEEK_WINDOW_MS);
    effective={...effective,weekly_used_tokens:'0',week_started_at:start,weekly_reset_at:new Date(+start+WEEK_WINDOW_MS),
      weekly_full_until:row.weekly_full_until && now<row.weekly_full_until?row.weekly_full_until:null,
      pace_status:'within-pace',active_pace_decision:null,pace_decision_actor:null,pace_decision_reason:null,pace_decided_at:null};
  }
  return effective;
}

/** Non-reserving scheduler/reviewer preflight; native admission still locks the budget and capacity rows. */
export async function readCapacityForAdmission(db: Pick<PoolClient,'query'>, provider: string, now: Date, priority: WorkPriority = 'normal', estimatedTokens=1) {
  const found = await db.query<PolicyRow>('SELECT * FROM provider_capacity_policies WHERE provider = $1', [provider]);
  const persisted = found.rows[0];
  if (!persisted) return null;
  const row=projectQuotaWindows(persisted,now);
  const reserved = await runningReservedTokensFor(db, new Map([[provider,row]]));
  return evaluateProviderCapacity({policy: toPolicyWithReserved(row,reserved.get(provider)), estimatedTokens, now, priority});
}

/** Persist the shared weekly pace transition once, under the caller's provider row
 * lock. No Task budget is reserved and no model prompt is implied by the notice. */
async function persistWeeklyPaceHold(
  client: PoolClient, row: PolicyRow, evaluation: ProviderCapacityEvaluation, estimatedTokens: number, now: Date,
  detail: Record<string,unknown> = {},
): Promise<{row:PolicyRow;notification:ProviderCapacityNotificationRecord} | null> {
  if (evaluation.status !== 'paused-for-pace-decision' || row.pace_status !== 'within-pace' || evaluation.weeklyResetElapsed) return null;
  const updated=await client.query<PolicyRow>(
    `UPDATE provider_capacity_policies SET pace_status='awaiting-decision', updated_at=$2
     WHERE provider=$1 AND pace_status='within-pace' AND weekly_reset_at > $2 RETURNING *`, [row.provider,now],
  );
  if (!updated.rows[0]) return null;
  const notification=await insertNotification(client,{
    provider:row.provider,eventType:'weekly-pace-exceeded',billingChoice:row.billing_choice,
    reason:`Weekly spending pace exceeded on ${row.provider}; pausing new starts until the operator chooses a pace decision.`,
    resetAt:evaluation.resetAt??null,
    details:{weeklyUsedTokens:evaluation.effectiveWeeklyUsedTokens,estimatedTokens,allowedPaceTokens:evaluation.allowedPaceTokens,
      availableDecisions:weeklyPaceDecisions,...detail},createdAt:now,
  });
  return {row:updated.rows[0],notification};
}

/** Scheduler-only observation. Review candidate discovery stays read-only; the
 * scheduler records the operator decision before withholding new starts. Recheck
 * under a row lock, because a refresh/another worker may have changed the policy. */
export async function observeSchedulerCapacity(client: PoolClient,provider:string,now:Date,priority:WorkPriority,run:{jiraKey:string;run:number}) {
  const observed=await readCapacityForAdmission(client,provider,now,priority);
  if (observed?.status !== 'paused-for-pace-decision' || observed.weeklyResetElapsed) return observed;
  const {rows}=await client.query<PolicyRow>('SELECT * FROM provider_capacity_policies WHERE provider = $1 FOR UPDATE',[provider]);
  if (!rows[0]) return null;
  const row=await rollOverExpiredWeeklyWindow(client,await rollOverExpiredFiveHourWindow(client,rows[0],now),now);
  const reserved=await runningReservedTokensFor(client,new Map([[provider,row]]));
  const evaluated=evaluateProviderCapacity({policy:toPolicyWithReserved(row,reserved.get(provider)),estimatedTokens:1,now,priority});
  await persistWeeklyPaceHold(client,row,evaluated,1,now,{source:'scheduler-admission',jiraKey:run.jiraKey,run:run.run});
  return evaluated;
}

async function insertNotification(
  client: PoolClient,
  input: {
    provider: string;
    eventType: NotificationEventType;
    billingChoice: CapacityBillingChoice;
    reason: string;
    resetAt?: Date | null;
    fallbackProvider?: string | null;
    details?: Record<string, unknown>;
    createdAt: Date;
  },
): Promise<ProviderCapacityNotificationRecord> {
  const notificationId = `pcap-notif-${randomUUID()}`;
  const result = await client.query<NotificationRow>(
    `INSERT INTO provider_capacity_notifications (
       notification_id, provider, event_type, billing_choice, reason,
       reset_at, fallback_provider, details, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     RETURNING *`,
    [
      notificationId,
      input.provider,
      input.eventType,
      input.billingChoice,
      input.reason,
      input.resetAt ?? null,
      input.fallbackProvider ?? null,
      JSON.stringify(input.details ?? {}),
      input.createdAt,
    ],
  );
  return toNotificationRecord(result.rows[0]);
}

async function rollOverExpiredFiveHourWindow(
  client: PoolClient,
  row: PolicyRow,
  now: Date,
): Promise<PolicyRow> {
  if (now.getTime() < row.five_hour_reset_at.getTime()) return row;
  const elapsedWindows = Math.floor((now.getTime() - row.five_hour_reset_at.getTime()) / FIVE_HOUR_WINDOW_MS);
  const nextStart = new Date(row.five_hour_reset_at.getTime() + elapsedWindows * FIVE_HOUR_WINDOW_MS);
  const nextReset = new Date(nextStart.getTime() + FIVE_HOUR_WINDOW_MS);
  const nextFullUntil = row.five_hour_full_until && now.getTime() < row.five_hour_full_until.getTime()
    ? row.five_hour_full_until
    : null;
  const updated = await client.query<PolicyRow>(
    `UPDATE provider_capacity_policies
     SET five_hour_used_tokens = 0,
         five_hour_window_started_at = $2,
         five_hour_reset_at = $3,
         five_hour_full_until = $4,
         updated_at = $5
     WHERE provider = $1
     RETURNING *`,
    [row.provider, nextStart, nextReset, nextFullUntil, now],
  );
  return updated.rows[0];
}

async function rollOverExpiredWeeklyWindow(
  client: PoolClient,
  row: PolicyRow,
  now: Date,
): Promise<PolicyRow> {
  if (now.getTime() < row.weekly_reset_at.getTime()) return row;
  const elapsedWeeks = Math.floor((now.getTime() - row.weekly_reset_at.getTime()) / WEEK_WINDOW_MS);
  const nextWeekStart = new Date(row.weekly_reset_at.getTime() + elapsedWeeks * WEEK_WINDOW_MS);
  const nextWeekReset = new Date(nextWeekStart.getTime() + WEEK_WINDOW_MS);
  const nextFullUntil = row.weekly_full_until && now.getTime() < row.weekly_full_until.getTime()
    ? row.weekly_full_until
    : null;
  const preservedRunningSteps = await runningStepsCountFor(client, row.provider);
  await client.query(
    `INSERT INTO provider_pace_resets (
       reset_id, provider, closed_week_started_at, next_week_started_at, next_weekly_reset_at,
       closed_weekly_used_tokens, cleared_pace_decision, preserved_running_steps,
       trigger, actor, reset_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (provider, next_week_started_at) DO NOTHING`,
    [
      `pcap-reset-${randomUUID()}`,
      row.provider,
      row.week_started_at,
      nextWeekStart,
      nextWeekReset,
      Number(row.weekly_used_tokens),
      row.active_pace_decision,
      preservedRunningSteps,
      'automatic-window-rollover',
      'system',
      now,
    ],
  );
  const updated = await client.query<PolicyRow>(
    `UPDATE provider_capacity_policies
     SET weekly_used_tokens = 0,
         week_started_at = $2,
         weekly_reset_at = $3,
         weekly_full_until = $4,
         pace_status = 'within-pace',
         active_pace_decision = NULL,
         pace_decision_actor = NULL,
         pace_decision_reason = NULL,
         pace_decided_at = NULL,
         updated_at = $5
     WHERE provider = $1
     RETURNING *`,
    [row.provider, nextWeekStart, nextWeekReset, nextFullUntil, now],
  );
  return updated.rows[0];
}

export function pgProviderCapacityStore(pool: Pool) {
  return {
    async configureProvider(input: ConfigureProviderInput): Promise<ProviderCapacitySummary> {
      const provider = normalizeProviderName(input.provider);
      const billingChoice = validateCapacityBillingChoice(input.billingChoice);
      const quotaSource = validateCapacitySource(input.quotaSource);
      const fiveHourLimit = validateNonNegativeTokens(input.fiveHourLimitTokens, 'fiveHourLimitTokens');
      const fiveHourUsed = validateNonNegativeTokens(input.fiveHourUsedTokens ?? 0, 'fiveHourUsedTokens');
      const weeklyLimit = validateNonNegativeTokens(input.weeklyLimitTokens, 'weeklyLimitTokens');
      const weeklyUsed = validateNonNegativeTokens(input.weeklyUsedTokens ?? 0, 'weeklyUsedTokens');
      const paceBufferPercent = validatePaceBufferPercent(
        input.paceBufferPercent ?? DEFAULT_PACE_BUFFER_PERCENT,
      );
      const now = parseTimestamp(input.now, 'now', new Date());
      const fiveHourStart = parseTimestamp(input.fiveHourWindowStartedAt, 'fiveHourWindowStartedAt', now);
      const fiveHourReset = parseTimestamp(
        input.fiveHourResetAt,
        'fiveHourResetAt',
        new Date(fiveHourStart.getTime() + FIVE_HOUR_WINDOW_MS),
      );
      if (fiveHourReset.getTime() <= fiveHourStart.getTime()) {
        throw new ProviderCapacityInputError('fiveHourResetAt must be after fiveHourWindowStartedAt');
      }
      const weekStart = parseTimestamp(input.weekStartedAt, 'weekStartedAt', now);
      const weekReset = parseTimestamp(
        input.weeklyResetAt,
        'weeklyResetAt',
        new Date(weekStart.getTime() + WEEK_WINDOW_MS),
      );
      if (weekReset.getTime() <= weekStart.getTime()) {
        throw new ProviderCapacityInputError('weeklyResetAt must be after weekStartedAt');
      }

      const hasExplicitFiveHourUsed = input.fiveHourUsedTokens !== undefined;
      const hasExplicitWeeklyUsed = input.weeklyUsedTokens !== undefined;
      const hasExplicitFiveHourStart = input.fiveHourWindowStartedAt !== undefined;
      const hasExplicitFiveHourReset = input.fiveHourResetAt !== undefined;
      const hasExplicitWeekStart = input.weekStartedAt !== undefined;
      const hasExplicitWeekReset = input.weeklyResetAt !== undefined;

      return withTransaction(pool, async (client) => {
        const result = await client.query<PolicyRow>(
          `INSERT INTO provider_capacity_policies (
             provider, billing_choice, quota_source,
             five_hour_limit_tokens, five_hour_used_tokens, five_hour_window_started_at, five_hour_reset_at, five_hour_full_until,
             weekly_limit_tokens, weekly_used_tokens, week_started_at, weekly_reset_at, weekly_full_until,
             pace_buffer_percent, pace_status, active_pace_decision,
             pace_decision_actor, pace_decision_reason, pace_decided_at, updated_at, reliable_local_usage
           ) VALUES (
             $1, $2, $3,
             $4, $5, $6, $7, NULL,
             $8, $9, $10, $11, NULL,
             $12, 'within-pace', NULL,
             NULL, NULL, NULL, $13, COALESCE($20::boolean, $3 = 'token-estimate')
           )
           ON CONFLICT (provider) DO UPDATE SET
             billing_choice = EXCLUDED.billing_choice,
             quota_source = EXCLUDED.quota_source,
             reliable_local_usage = COALESCE($20::boolean, CASE WHEN provider_capacity_policies.quota_source <> EXCLUDED.quota_source THEN EXCLUDED.reliable_local_usage ELSE provider_capacity_policies.reliable_local_usage END),
             five_hour_limit_tokens = EXCLUDED.five_hour_limit_tokens,
             five_hour_used_tokens = CASE
               WHEN $14 OR ($16 AND EXCLUDED.five_hour_window_started_at > provider_capacity_policies.five_hour_window_started_at)
                 THEN EXCLUDED.five_hour_used_tokens
               ELSE provider_capacity_policies.five_hour_used_tokens
             END,
             five_hour_window_started_at = CASE
               WHEN $16 THEN EXCLUDED.five_hour_window_started_at
               ELSE provider_capacity_policies.five_hour_window_started_at
             END,
             five_hour_reset_at = CASE
               WHEN $16 OR $17 THEN EXCLUDED.five_hour_reset_at
               ELSE provider_capacity_policies.five_hour_reset_at
             END,
             five_hour_full_until = CASE
               WHEN $16 AND EXCLUDED.five_hour_window_started_at > provider_capacity_policies.five_hour_window_started_at
                 THEN NULL
               ELSE provider_capacity_policies.five_hour_full_until
             END,
             weekly_limit_tokens = EXCLUDED.weekly_limit_tokens,
             weekly_used_tokens = CASE
               WHEN $15 OR ($18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at)
                 THEN EXCLUDED.weekly_used_tokens
               ELSE provider_capacity_policies.weekly_used_tokens
             END,
             week_started_at = CASE
               WHEN $18 THEN EXCLUDED.week_started_at
               ELSE provider_capacity_policies.week_started_at
             END,
             weekly_reset_at = CASE
               WHEN $18 OR $19 THEN EXCLUDED.weekly_reset_at
               ELSE provider_capacity_policies.weekly_reset_at
             END,
             weekly_full_until = CASE
               WHEN $18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at
                 THEN NULL
               ELSE provider_capacity_policies.weekly_full_until
             END,
             pace_status = CASE
               WHEN $18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at
                 THEN 'within-pace'
               ELSE provider_capacity_policies.pace_status
             END,
             active_pace_decision = CASE
               WHEN $18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at
                 THEN NULL
               ELSE provider_capacity_policies.active_pace_decision
             END,
             pace_decision_actor = CASE
               WHEN $18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at
                 THEN NULL
               ELSE provider_capacity_policies.pace_decision_actor
             END,
             pace_decision_reason = CASE
               WHEN $18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at
                 THEN NULL
               ELSE provider_capacity_policies.pace_decision_reason
             END,
             pace_decided_at = CASE
               WHEN $18 AND EXCLUDED.week_started_at > provider_capacity_policies.week_started_at
                 THEN NULL
               ELSE provider_capacity_policies.pace_decided_at
             END,
             pace_buffer_percent = EXCLUDED.pace_buffer_percent,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [
            provider,
            billingChoice,
            quotaSource,
            fiveHourLimit,
            fiveHourUsed,
            fiveHourStart,
            fiveHourReset,
            weeklyLimit,
            weeklyUsed,
            weekStart,
            weekReset,
            paceBufferPercent,
            now,
            hasExplicitFiveHourUsed,
            hasExplicitWeeklyUsed,
            hasExplicitFiveHourStart,
            hasExplicitFiveHourReset,
            hasExplicitWeekStart,
            hasExplicitWeekReset,
            input.reliableLocalUsage ?? null,
          ],
        );
        const running = await runningStepsCountFor(client, provider);
        return toSummary(result.rows[0], now, running);
      });
    },

    async recordQuotaReading(input: RecordQuotaReadingInput): Promise<ProviderCapacitySummary | null> {
      const provider = normalizeProviderName(input.provider);
      const fiveHourResetAt = parseTimestamp(input.fiveHourResetAt, 'fiveHourResetAt');
      const weeklyResetAt = parseTimestamp(input.weeklyResetAt, 'weeklyResetAt');
      const recordedAt = parseTimestamp(input.recordedAt, 'recordedAt', new Date());
      if (recordedAt.getTime() > Date.now() + 5000) throw new ProviderCapacityInputError('Quota receipt cannot be observed in the future');

      return withTransaction(pool, async (client) => {
        const existing = await client.query<PolicyRow>(
          'SELECT * FROM provider_capacity_policies WHERE provider = $1 FOR UPDATE',
          [provider],
        );
        if (existing.rows.length === 0) return null;
        const row = existing.rows[0];
        if (fiveHourResetAt <= recordedAt || weeklyResetAt <= recordedAt) throw new ProviderCapacityInputError('Quota receipt reset must be later than its observation');
        // Late/replayed snapshots cannot regress counters or renew the last authoritative reading.
        if (row.last_reading_at && row.last_reading_at >= recordedAt) {
          return toSummary(row, new Date(Math.max(+recordedAt, +row.last_reading_at)), await runningStepsCountFor(client, provider));
        }

        // A newer receipt may still be delayed relative to a local completion. It
        // cannot reliably separate that usage from its own snapshot; defer until a
        // fresh observation instead of erasing usage or summing it twice.
        const laterLocalUsage = await client.query(
          `SELECT 1 FROM provider_capacity_steps WHERE assigned_provider=$1
           AND lifecycle_status='completed' AND actual_tokens > 0 AND completed_at > $2 LIMIT 1`,
          [provider, recordedAt],
        );
        if (laterLocalUsage.rows.length) {
          return toSummary(row, new Date(Math.max(+recordedAt, +row.updated_at)), await runningStepsCountFor(client, provider));
        }

        const fiveHourLimit = input.fiveHourLimitTokens !== undefined
          ? validateNonNegativeTokens(input.fiveHourLimitTokens, 'fiveHourLimitTokens')
          : Number(row.five_hour_limit_tokens);
        const weeklyLimit = input.weeklyLimitTokens !== undefined
          ? validateNonNegativeTokens(input.weeklyLimitTokens, 'weeklyLimitTokens')
          : Number(row.weekly_limit_tokens);

        let fiveHourUsed: number;
        if (input.fiveHourUsedTokens !== undefined) {
          fiveHourUsed = validateNonNegativeTokens(input.fiveHourUsedTokens, 'fiveHourUsedTokens');
        } else if (input.fiveHourRemainingTokens !== undefined) {
          const remaining = validateNonNegativeTokens(input.fiveHourRemainingTokens, 'fiveHourRemainingTokens');
          fiveHourUsed = Math.max(0, fiveHourLimit - remaining);
        } else {
          throw new ProviderCapacityInputError('fiveHourUsedTokens or fiveHourRemainingTokens is required');
        }

        let weeklyUsed: number;
        if (input.weeklyUsedTokens !== undefined) {
          weeklyUsed = validateNonNegativeTokens(input.weeklyUsedTokens, 'weeklyUsedTokens');
        } else if (input.weeklyRemainingTokens !== undefined) {
          const remaining = validateNonNegativeTokens(input.weeklyRemainingTokens, 'weeklyRemainingTokens');
          weeklyUsed = Math.max(0, weeklyLimit - remaining);
        } else {
          throw new ProviderCapacityInputError('weeklyUsedTokens or weeklyRemainingTokens is required');
        }

        const fiveHourStart = new Date(fiveHourResetAt.getTime() - FIVE_HOUR_WINDOW_MS);
        const weekStart = new Date(weeklyResetAt.getTime() - WEEK_WINDOW_MS);
        const startedNewWeek = weekStart.getTime() > row.week_started_at.getTime();

        const updated = await client.query<PolicyRow>(
          `UPDATE provider_capacity_policies
           SET quota_source = 'provider-reading',
               five_hour_limit_tokens = $2,
               five_hour_used_tokens = $3,
               five_hour_window_started_at = $4,
               five_hour_reset_at = $5,
               five_hour_full_until = CASE
                 WHEN five_hour_full_until IS NOT NULL AND five_hour_full_until <= $9 THEN NULL
                 ELSE five_hour_full_until
               END,
               weekly_limit_tokens = $6,
               weekly_used_tokens = $7,
               week_started_at = $8,
               weekly_reset_at = $10,
               weekly_full_until = CASE
                 WHEN weekly_full_until IS NOT NULL AND weekly_full_until <= $9 THEN NULL
                 ELSE weekly_full_until
               END,
               pace_status = CASE WHEN $11 THEN 'within-pace' ELSE pace_status END,
               active_pace_decision = CASE WHEN $11 THEN NULL ELSE active_pace_decision END,
               pace_decision_actor = CASE WHEN $11 THEN NULL ELSE pace_decision_actor END,
               pace_decision_reason = CASE WHEN $11 THEN NULL ELSE pace_decision_reason END,
               pace_decided_at = CASE WHEN $11 THEN NULL ELSE pace_decided_at END,
               last_reading_at = $9,
               updated_at = $9
           WHERE provider = $1
           RETURNING *`,
          [
            provider,
            fiveHourLimit,
            fiveHourUsed,
            fiveHourStart,
            fiveHourResetAt,
            weeklyLimit,
            weeklyUsed,
            weekStart,
            recordedAt,
            weeklyResetAt,
            startedNewWeek,
          ],
        );
        const running = await runningStepsCountFor(client, provider);
        return toSummary(updated.rows[0], recordedAt, running);
      });
    },

    async recordLimitError(input: RecordLimitErrorInput): Promise<{
      provider: ProviderCapacitySummary;
      notification: ProviderCapacityNotificationRecord;
    } | null> {
      const provider = normalizeProviderName(input.provider);
      const scope = input.scope ?? 'five-hour';
      if (scope !== 'five-hour' && scope !== 'weekly') {
        throw new ProviderCapacityInputError('scope must be five-hour or weekly');
      }
      const resetAt = parseTimestamp(input.resetAt, 'resetAt');
      const now = parseTimestamp(input.now, 'now', new Date());
      if (resetAt.getTime() <= now.getTime()) {
        throw new ProviderCapacityInputError('resetAt must be in the future relative to now');
      }
      const spentTokens = input.spentTokens !== undefined
        ? validateNonNegativeTokens(input.spentTokens, 'spentTokens')
        : 0;
      if (spentTokens > 0 && !input.stepCheckId) {
        throw new ProviderCapacityInputError('spentTokens requires stepCheckId');
      }

      return withTransaction(pool, async (client) => {
        const existing = await client.query<PolicyRow>(
          'SELECT * FROM provider_capacity_policies WHERE provider = $1 FOR UPDATE',
          [provider],
        );
        if (existing.rows.length === 0) return null;
        const row = await rollOverExpiredWeeklyWindow(client, await rollOverExpiredFiveHourWindow(client,existing.rows[0],now), now);
        const effectiveReset=authoritativeLimitReset(row.quota_source,scope==='weekly'?row.weekly_reset_at:row.five_hour_reset_at,scope==='weekly'?row.weekly_full_until:row.five_hour_full_until,resetAt,now);

        const updated = await client.query<PolicyRow>(
          scope === 'five-hour'
            ? `UPDATE provider_capacity_policies
               SET five_hour_full_until = GREATEST(five_hour_full_until, $2),
                   five_hour_reset_at = $4,
                   updated_at = $3
               WHERE provider = $1
               RETURNING *`
            : `UPDATE provider_capacity_policies
               SET weekly_full_until = GREATEST(weekly_full_until, $2),
                   weekly_reset_at = $4,
                   updated_at = $3
               WHERE provider = $1
               RETURNING *`,
          [provider, resetAt, now, effectiveReset],
        );

        let latestPolicy = updated.rows[0];
        if (input.stepCheckId) {
          const blockedStepRes = await client.query<StepRow>(
            `UPDATE provider_capacity_steps
             SET lifecycle_status = 'blocked',
                 actual_tokens = CASE WHEN $3 > 0 THEN $3 ELSE actual_tokens END
             WHERE step_check_id = $1
               AND assigned_provider = $2
               AND lifecycle_status = 'running'
             RETURNING *`,
            [input.stepCheckId, provider, spentTokens],
          );
          if (blockedStepRes.rows.length > 0 && spentTokens > 0) {
            const blockedStep = blockedStepRes.rows[0];
            const coveredByQuotaReading =
              row.last_reading_at !== null && row.last_reading_at.getTime() >= now.getTime();
            const addToFiveHour = !coveredByQuotaReading
              && blockedStep.started_at.getTime() >= row.five_hour_window_started_at.getTime()
              && now.getTime() < row.five_hour_reset_at.getTime()
              ? spentTokens
              : 0;
            const addToWeekly = !coveredByQuotaReading
              && blockedStep.started_at.getTime() >= row.week_started_at.getTime()
              && now.getTime() < row.weekly_reset_at.getTime()
              ? spentTokens
              : 0;
            if (addToFiveHour > 0 || addToWeekly > 0) {
              const usageUpdated = await client.query<PolicyRow>(
                `UPDATE provider_capacity_policies
                 SET five_hour_used_tokens = five_hour_used_tokens + $2,
                     weekly_used_tokens = weekly_used_tokens + $3,
                     updated_at = $4
                 WHERE provider = $1
                 RETURNING *`,
                [provider, addToFiveHour, addToWeekly, now],
              );
              latestPolicy = usageUpdated.rows[0];
            }
          }
        }

        const notification = await insertNotification(client, {
          provider,
          eventType: 'provider-limit-error',
          billingChoice: row.billing_choice,
          reason: input.reason?.trim() || `Provider ${provider} reported a ${scope} limit error; marked full until reset.`,
          resetAt,
          details: { scope },
          createdAt: now,
        });

        const running = await runningStepsCountFor(client, provider);
        return {
          provider: toSummary(latestPolicy, now, running),
          notification,
        };
      });
    },

    async checkStepCapacity(input: CheckStepCapacityInput, native?: { callId: string; adapter: string; accountId?: string; accountAlias?: string; connectionRevision?: string; validationId?: string; estimatedAdditionalCostMicros?: number }): Promise<CheckStepCapacityResult> {
      const primaryProvider = normalizeProviderName(input.provider);
      const estimatedTokens = validateNonNegativeTokens(input.estimatedTokens, 'estimatedTokens');
      const priority = validateWorkPriority(input.priority);
      const now = parseTimestamp(input.now, 'now', new Date());
      const candidates = input.fallbackCandidates ?? [];

      const providerNames = Array.from(
        new Set([
          primaryProvider,
          ...candidates.map((candidate) => normalizeProviderName(candidate.provider)),
        ]),
      ).sort();

      return withTransaction(pool, async (client) => {
        // 1. Pre-step double check: budget reservation MUST be approved for this exact Task/Run/step and unused
        const budgetCheck = await client.query<{
          status: string;
          jira_key: string;
          run: number;
          step_number: number;
        }>(
          'SELECT status, jira_key, run, step_number FROM step_budget_reservations WHERE reservation_id = $1 FOR UPDATE',
          [input.budgetReservationId],
        );
        if (budgetCheck.rows.length === 0 || budgetCheck.rows[0].status !== 'reserved') {
          return {
            status: 'budget-not-approved',
            reason: 'Step budget reservation must be approved (status=reserved) before checking provider capacity.',
          };
        }
        const reservation = budgetCheck.rows[0];
        if (
          reservation.jira_key !== input.jiraKey
          || Number(reservation.run) !== input.run
          || Number(reservation.step_number) !== input.stepNumber
        ) {
          return {
            status: 'budget-not-approved',
            reason: 'Step budget reservation does not match the requested Task, Run, and step.',
          };
        }
        const existingStepForReservation = await client.query<{ step_check_id: string }>(
          `SELECT step_check_id
           FROM provider_capacity_steps
           WHERE budget_reservation_id = $1
             AND lifecycle_status IN ('running', 'completed')
             AND ($2::uuid IS NULL OR native_call_id IS NULL OR native_call_id = $2)
           LIMIT 1`,
          [input.budgetReservationId, native?.callId ?? null],
        );
        if (existingStepForReservation.rows.length > 0) {
          return {
            status: 'budget-not-approved',
            reason: 'Step budget reservation has already been used for a capacity-approved step.',
          };
        }

        // 2. Lock all involved provider policies in sorted order to avoid deadlocks
        const policyResult = await client.query<PolicyRow>(
          'SELECT * FROM provider_capacity_policies WHERE provider = ANY($1::text[]) ORDER BY provider ASC FOR UPDATE',
          [providerNames],
        );
        const policies = new Map<string, PolicyRow>();
        for (const rawRow of policyResult.rows) {
          const rolledFiveHour = await rollOverExpiredFiveHourWindow(client, rawRow, now);
          const rolled = await rollOverExpiredWeeklyWindow(client, rolledFiveHour, now);
          policies.set(rolled.provider, rolled);
        }

        let primaryRow = policies.get(primaryProvider);
        if (!primaryRow) {
          throw new ProviderCapacityInputError(`Provider capacity policy not configured for ${primaryProvider}`);
        }

        const requestedBillingChoice = input.billingChoice
          ? validateCapacityBillingChoice(input.billingChoice)
          : primaryRow.billing_choice;

        if (requestedBillingChoice !== primaryRow.billing_choice) return { status: 'wait', reason: 'billing-choice-mismatch' };
        const blockNative = async (reason: string): Promise<CheckStepCapacityResult> => {
          if (native) await client.query(
            `INSERT INTO provider_capacity_steps (step_check_id, budget_reservation_id, jira_key, run, step_number,
               requested_provider, assigned_provider, assigned_model, billing_choice, priority, estimated_tokens,
               decision_status, lifecycle_status, started_at, native_call_id, estimated_additional_cost_micros, hold_reason,native_account_id)
             VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,'wait','blocked',$11,$12,$13,$14,$15)`,
            [`pcap-step-${randomUUID()}`,input.budgetReservationId,input.jiraKey,input.run,input.stepNumber,primaryProvider,input.model??null,
             requestedBillingChoice,priority,estimatedTokens,now,native.callId,native.estimatedAdditionalCostMicros??null,reason,native.accountId??null]);
          return {status:'wait',reason};
        };
        if (native) {
          // Recheck the original worker account binding in the same capacity transaction,
          // rather than allowing a concurrent reconnect/consent to authorize old credentials.
          if (!native.accountId || !native.accountAlias || !native.connectionRevision || !native.validationId) return blockNative('account-binding-required');
          const account = await client.query(
            `SELECT 1 FROM subscription_accounts a
             JOIN subscription_account_validations v ON v.account_id=a.account_id AND v.validation_id=a.validation_id AND v.status='available'
             WHERE a.account_id=$1 AND a.account_alias=$2 AND a.provider=$3 AND a.connection_revision=$4 AND a.validation_id=$5
               AND a.connection_state='available' AND a.validation_status='available' AND a.billing->>'choice'=$6 AND subscription_project_authorized(a.account_id,split_part($7,'-',1))`,
            [native.accountId,native.accountAlias,native.adapter,native.connectionRevision,native.validationId,requestedBillingChoice,input.jiraKey],
          );
          if (!account.rows.length) return blockNative('account-or-billing-changed');
        }
        let consentId: string | null = null;
        if (requestedBillingChoice === 'paid-api') {
          if (!native?.accountAlias || !input.model || !native.estimatedAdditionalCostMicros) return blockNative('task-paid-consent-required');
          // Serialize consent grants and consumption without granting the worker mutation rights to consent.
          await client.query("SELECT pg_advisory_xact_lock(hashtext('task-paid-consent'), hashtext($1))", [`${input.jiraKey}/${input.run}`]);
          const consent = await client.query<{consent_id: string; approved_additional_cost_micros: string}>(
            `SELECT c.consent_id, c.approved_additional_cost_micros FROM task_paid_api_consents c
             JOIN subscription_accounts a ON a.account_id = c.account_id AND a.connection_revision = c.connection_revision AND a.validation_id = c.validation_id
             WHERE c.jira_key = $1 AND c.run = $2 AND c.adapter = $3 AND c.model = $4 AND a.account_alias = $5
             AND a.account_id = $6 AND a.provider = c.adapter AND a.billing->>'choice' = 'paid-api' AND a.billing->'paidApiOptIn' = 'true'::jsonb
             AND a.connection_state = 'available' AND a.validation_status = 'available'
             AND c.connection_revision=$7 AND c.validation_id=$8`,
            [input.jiraKey, input.run, native.adapter, input.model, native.accountAlias, native.accountId??null,native.connectionRevision,native.validationId]);
          if (consent.rows.length !== 1) return blockNative('task-paid-consent-required');
          consentId = consent.rows[0].consent_id;
          // Known completed paid costs replace their estimate; unknown, failed or in-flight
          // calls retain the conservative approved estimate, including ambiguous process exits.
          const spent = await client.query<{committed: string}>(
            `SELECT COALESCE(sum(CASE WHEN c.finished_at IS NOT NULL AND c.cost_source IN ('actual-tokens','provider-cost') THEN c.cost_micros
                  ELSE s.estimated_additional_cost_micros END), 0)::text AS committed
             FROM provider_capacity_steps s LEFT JOIN model_call_costs c ON c.call_id = s.native_call_id
             WHERE s.paid_consent_id = $1 AND s.lifecycle_status IN ('running','completed')`, [consentId]);
          if (BigInt(spent.rows[0]?.committed ?? '0') + BigInt(native.estimatedAdditionalCostMicros) > BigInt(consent.rows[0].approved_additional_cost_micros)) {
            return blockNative('task-paid-consent-ceiling');
          }
        }

        const runningReserved = await runningReservedTokensFor(client, policies);

        const evaluation = evaluateProviderCapacity({
          policy: toPolicyWithReserved(primaryRow, runningReserved.get(primaryProvider)),
          estimatedTokens,
          priority,
          now,
        });

        const notifications: ProviderCapacityNotificationRecord[] = [];
        const stepCheckId = `pcap-step-${randomUUID()}`;

        const recordStep = async (params: {
          assignedProvider: string;
          assignedModel: string | null;
          billingChoice: CapacityBillingChoice;
          decisionStatus: string;
          lifecycleStatus: 'running' | 'blocked';
        }) => {
          await client.query(
            `INSERT INTO provider_capacity_steps (
               step_check_id, budget_reservation_id, jira_key, run, step_number,
               requested_provider, assigned_provider, assigned_model, billing_choice,
               priority, estimated_tokens, decision_status, lifecycle_status, started_at, native_call_id, paid_consent_id, estimated_additional_cost_micros, hold_reason, retry_after, native_account_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,$20)`,
            [
              stepCheckId,
              input.budgetReservationId,
              input.jiraKey,
              input.run,
              input.stepNumber,
              primaryProvider,
              params.assignedProvider,
              params.assignedModel,
              params.billingChoice,
              priority,
              estimatedTokens,
              params.decisionStatus,
              params.lifecycleStatus,
              now,
              native?.callId ?? null,
              consentId,
              native?.estimatedAdditionalCostMicros ?? null,
              params.lifecycleStatus === 'blocked' ? evaluation.reason ?? null : null,
              params.lifecycleStatus === 'blocked' ? evaluation.resetAt ?? null : null,
              native?.accountId ?? null,
            ],
          );
        };

        // 3. Handle limit-blocked or move-to-fallback
        if (evaluation.status === 'limit-blocked' || evaluation.status === 'fallback-required') {
          if (evaluation.status === 'limit-blocked') {
            const eventType: NotificationEventType =
              evaluation.reason === 'provider-limit-error'
                ? 'provider-limit-error'
                : evaluation.reason === 'interactive-reserve-reached'
                  ? 'interactive-reserve-reached'
                  : evaluation.reason === 'quota-reading-unavailable'
                    ? 'quota-reading-unavailable' : 'five-hour-window-full';
            notifications.push(
              await insertNotification(client, {
                provider: primaryProvider,
                eventType,
                billingChoice: requestedBillingChoice,
                reason: `Provider ${primaryProvider} reached limit (${evaluation.reason}).`,
                resetAt: evaluation.resetAt ?? null,
                details: {
                  jiraKey: input.jiraKey,
                  run: input.run,
                  stepNumber: input.stepNumber,
                  estimatedTokens,
                  interactiveReserveTokens: evaluation.interactiveReserveTokens,
                  agentWeeklyLimitTokens: evaluation.agentWeeklyLimitTokens,
                },
                createdAt: now,
              }),
            );
          }

          const policy = await resolveRunPolicy(client, { jiraKey: input.jiraKey, run: input.run }, {
            confidential: input.confidential,
            permittedProviders: input.permittedProviders,
          });
          const selection = selectPermittedFallback({
            primaryProvider,
            requestedBillingChoice,
            candidates,
            permittedProviders: policy.missing ? undefined : policy.permittedProviders,
            confidential: policy.confidential,
            role: input.role,
            implementerProvider: input.implementerProvider,
            isCandidateAvailable: (candidate) => {
              const candidatePolicyRow = policies.get(normalizeProviderName(candidate.provider));
              if (!candidatePolicyRow) return false;
              if (candidatePolicyRow.billing_choice !== requestedBillingChoice) return false;
              const candidateEval = evaluateProviderCapacity({
                policy: toPolicyWithReserved(candidatePolicyRow, runningReserved.get(candidatePolicyRow.provider)),
                estimatedTokens,
                priority,
                now,
              });
              return candidateEval.status === 'allowed';
            },
          });

          if (selection.selected) {
            await recordStep({
              assignedProvider: selection.selected.provider,
              assignedModel: selection.selected.model,
              billingChoice: selection.selected.billingChoice,
              decisionStatus: 'fallback',
              lifecycleStatus: 'running',
            });
            notifications.push(
              await insertNotification(client, {
                provider: primaryProvider,
                eventType: 'fallback-selected',
                billingChoice: selection.selected.billingChoice,
                reason: `Switched step from ${primaryProvider} to permitted fallback ${selection.selected.provider} (${selection.selected.model}) while keeping ${selection.selected.billingChoice} billing intact.`,
                resetAt: evaluation.resetAt ?? null,
                fallbackProvider: selection.selected.provider,
                details: {
                  fallbackModel: selection.selected.model,
                  rejectedFallbacks: selection.rejected,
                },
                createdAt: now,
              }),
            );
            const fallbackRow = policies.get(selection.selected.provider)!;
            const running = await runningStepsCountFor(client, fallbackRow.provider);
            return {
              status: 'fallback',
              reason: evaluation.reason,
              stepCheckId,
              assignedProvider: selection.selected.provider,
              assignedModel: selection.selected.model,
              billingChoice: selection.selected.billingChoice,
              quotaSource: fallbackRow.quota_source,
              retryAfter: null,
              notifications,
              rejectedFallbacks: selection.rejected,
              provider: toSummary(fallbackRow, now, running),
            };
          }

          await recordStep({
            assignedProvider: primaryProvider,
            assignedModel: input.model ?? null,
            billingChoice: requestedBillingChoice,
            decisionStatus: 'wait',
            lifecycleStatus: 'blocked',
          });
          notifications.push(
            await insertNotification(client, {
              provider: primaryProvider,
              eventType: 'waiting-for-reset',
              billingChoice: requestedBillingChoice,
              reason: evaluation.reason === 'quota-reading-unavailable'
                ? 'No reliable quota reading or permitted available fallback; waiting for verified reading.'
                : `No permitted fallback with intact ${requestedBillingChoice} billing is available; waiting until reset.`,
              resetAt: evaluation.resetAt ?? null,
              details: { rejectedFallbacks: selection.rejected },
              createdAt: now,
            }),
          );
          const running = await runningStepsCountFor(client, primaryProvider);
          return {
            status: 'wait',
            reason: evaluation.reason,
            stepCheckId,
            assignedProvider: primaryProvider,
            assignedModel: input.model ?? null,
            billingChoice: requestedBillingChoice,
            quotaSource: primaryRow.quota_source,
            retryAfter: evaluation.resetAt?.toISOString() ?? null,
            notifications,
            rejectedFallbacks: selection.rejected,
            provider: toSummary(primaryRow, now, running),
          };
        }

        // 4. Handle weekly pace exceeded / awaiting operator decision
        if (evaluation.status === 'paused-for-pace-decision') {
          const transition = await persistWeeklyPaceHold(client,primaryRow,evaluation,estimatedTokens,now);
          if (transition) {
            primaryRow=transition.row;
            notifications.push(transition.notification);
          }
          await recordStep({
            assignedProvider: primaryProvider,
            assignedModel: input.model ?? null,
            billingChoice: requestedBillingChoice,
            decisionStatus: 'paused-for-pace-decision',
            lifecycleStatus: 'blocked',
          });
          const running = await runningStepsCountFor(client, primaryProvider);
          return {
            status: 'paused-for-pace-decision',
            reason: evaluation.reason,
            stepCheckId,
            assignedProvider: primaryProvider,
            assignedModel: input.model ?? null,
            billingChoice: requestedBillingChoice,
            quotaSource: primaryRow.quota_source,
            retryAfter: evaluation.resetAt?.toISOString() ?? null,
            notifications,
            availableDecisions: weeklyPaceDecisions,
            provider: toSummary(primaryRow, now, running),
          };
        }

        // 5. Handle postpone-low-priority and stop-all-new-work
        if (
          evaluation.status === 'postponed-low-priority'
          || evaluation.status === 'stopped-by-pace-decision'
        ) {
          await recordStep({
            assignedProvider: primaryProvider,
            assignedModel: input.model ?? null,
            billingChoice: requestedBillingChoice,
            decisionStatus: evaluation.status,
            lifecycleStatus: 'blocked',
          });
          const running = await runningStepsCountFor(client, primaryProvider);
          return {
            status: evaluation.status,
            reason: evaluation.reason,
            stepCheckId,
            assignedProvider: primaryProvider,
            assignedModel: input.model ?? null,
            billingChoice: requestedBillingChoice,
            quotaSource: primaryRow.quota_source,
            retryAfter: evaluation.resetAt?.toISOString() ?? null,
            notifications,
            provider: toSummary(primaryRow, now, running),
          };
        }

        // 6. Allowed on primary provider
        await recordStep({
          assignedProvider: primaryProvider,
          assignedModel: input.model ?? null,
          billingChoice: requestedBillingChoice,
          decisionStatus: 'allowed',
          lifecycleStatus: 'running',
        });
        const running = await runningStepsCountFor(client, primaryProvider);
        return {
          status: 'allowed',
          stepCheckId,
          assignedProvider: primaryProvider,
          assignedModel: input.model ?? null,
          billingChoice: requestedBillingChoice,
          quotaSource: primaryRow.quota_source,
          retryAfter: null,
          notifications,
          provider: toSummary(primaryRow, now, running),
        };
      });
    },

    async completeStepUsage(input: CompleteStepUsageInput): Promise<CompleteStepUsageResult | null> {
      const actualTokens = validateNonNegativeTokens(input.actualTokens, 'actualTokens');
      const now = parseTimestamp(input.now, 'now', new Date());

      return withTransaction(pool, async (client) => {
        const stepRes = await client.query<StepRow>(
          'SELECT * FROM provider_capacity_steps WHERE step_check_id = $1 FOR UPDATE',
          [input.stepCheckId],
        );
        if (stepRes.rows.length === 0) return null;
        const step = stepRes.rows[0];

        const policyRes = await client.query<PolicyRow>(
          'SELECT * FROM provider_capacity_policies WHERE provider = $1 FOR UPDATE',
          [step.assigned_provider],
        );
        const rawPolicy = policyRes.rows[0];
        const rolledFiveHourPolicy = await rollOverExpiredFiveHourWindow(client, rawPolicy, now);
        const policy = await rollOverExpiredWeeklyWindow(client, rolledFiveHourPolicy, now);

        if (step.lifecycle_status === 'completed') {
          const running = await runningStepsCountFor(client, step.assigned_provider);
          return {
            status: 'duplicate',
            duplicate: true,
            step: toStepRecord(step),
            provider: toSummary(policy, now, running),
          };
        }

        if (step.lifecycle_status !== 'running') {
          throw new ProviderCapacityInputError('Only running capacity steps can be completed');
        }

        const completedStepRes = await client.query<StepRow>(
          `UPDATE provider_capacity_steps
           SET actual_tokens = $2,
               lifecycle_status = 'completed',
               completed_at = $3
           WHERE step_check_id = $1
           RETURNING *`,
          [input.stepCheckId, actualTokens, now],
        );

        const readingSupersedesStep = policy.quota_source === 'provider-reading'
          && policy.last_reading_at !== null
          && policy.last_reading_at.getTime() >= now.getTime();

        const addToFiveHour = !readingSupersedesStep
          && (step.native_call_id || step.started_at.getTime() >= policy.five_hour_window_started_at.getTime())
          && now.getTime() < policy.five_hour_reset_at.getTime()
          ? actualTokens
          : 0;
        const addToWeekly = !readingSupersedesStep
          && (step.native_call_id || step.started_at.getTime() >= policy.week_started_at.getTime())
          && now.getTime() < policy.weekly_reset_at.getTime()
          ? actualTokens
          : 0;

        const updatedPolicyRes = await client.query<PolicyRow>(
          `UPDATE provider_capacity_policies
           SET five_hour_used_tokens = five_hour_used_tokens + $2,
               weekly_used_tokens = weekly_used_tokens + $3,
               updated_at = $4
           WHERE provider = $1
           RETURNING *`,
          [step.assigned_provider, addToFiveHour, addToWeekly, now],
        );

        const running = await runningStepsCountFor(client, step.assigned_provider);
        return {
          status: 'completed',
          duplicate: false,
          step: toStepRecord(completedStepRes.rows[0]),
          provider: toSummary(updatedPolicyRes.rows[0], now, running),
        };
      });
    },

    async recordPaceDecision(input: RecordPaceDecisionInput): Promise<{
      provider: ProviderCapacitySummary;
      notification: ProviderCapacityNotificationRecord;
    } | null> {
      const provider = normalizeProviderName(input.provider);
      const decision = validateWeeklyPaceDecision(input.decision);
      const actor = input.actor.trim();
      if (!actor) throw new ProviderCapacityInputError('actor is required');
      const now = parseTimestamp(input.now, 'now', new Date());

      return withTransaction(pool, async (client) => {
        const existing = await client.query<PolicyRow>(
          'SELECT * FROM provider_capacity_policies WHERE provider = $1 FOR UPDATE',
          [provider],
        );
        if (existing.rows.length === 0) return null;
        await rollOverExpiredWeeklyWindow(client, existing.rows[0], now);

        const updated = await client.query<PolicyRow>(
          `UPDATE provider_capacity_policies
           SET pace_status = 'decided',
               active_pace_decision = $2,
               pace_decision_actor = $3,
               pace_decision_reason = $4,
               pace_decided_at = $5,
               updated_at = $5
           WHERE provider = $1
           RETURNING *`,
          [provider, decision, actor, input.reason?.trim() || null, now],
        );

        const notification = await insertNotification(client, {
          provider,
          eventType: 'pace-decision-recorded',
          billingChoice: updated.rows[0].billing_choice,
          reason: `Operator ${actor} selected weekly pace decision: ${decision}.`,
          resetAt: updated.rows[0].weekly_reset_at,
          details: { decision, actor, reason: input.reason?.trim() || null },
          createdAt: now,
        });

        const running = await runningStepsCountFor(client, provider);
        return {
          provider: toSummary(updated.rows[0], now, running),
          notification,
        };
      });
    },

    async resetWeeklyPace(input: ResetWeeklyPaceInput): Promise<ResetWeeklyPaceResult | null> {
      const provider = normalizeProviderName(input.provider);
      const nextWeekStart = parseTimestamp(input.nextWeekStartedAt, 'nextWeekStartedAt');
      const nextWeekReset = parseTimestamp(
        input.nextWeeklyResetAt,
        'nextWeeklyResetAt',
        new Date(nextWeekStart.getTime() + WEEK_WINDOW_MS),
      );
      if (nextWeekReset.getTime() <= nextWeekStart.getTime()) {
        throw new ProviderCapacityInputError('nextWeeklyResetAt must be after nextWeekStartedAt');
      }
      const now = parseTimestamp(input.now, 'now', nextWeekStart);
      const trigger = input.trigger?.trim() || 'scheduled-pace-reset';
      const actor = input.actor?.trim() || 'temporal-schedule';

      return withTransaction(pool, async (client) => {
        const policyRes = await client.query<PolicyRow>(
          'SELECT * FROM provider_capacity_policies WHERE provider = $1 FOR UPDATE',
          [provider],
        );
        if (policyRes.rows.length === 0) return null;
        const policy = policyRes.rows[0];

        // Idempotent check for (provider, nextWeekStart)
        const existingReset = await client.query<PaceResetRow>(
          `SELECT * FROM provider_pace_resets
           WHERE provider = $1 AND next_week_started_at = $2`,
          [provider, nextWeekStart],
        );
        if (existingReset.rows.length > 0) {
          const running = await runningStepsCountFor(client, provider);
          return {
            duplicate: true,
            reset: toPaceResetRecord(existingReset.rows[0]),
            provider: toSummary(policy, now, running),
          };
        }

        if (nextWeekStart.getTime() <= policy.week_started_at.getTime()) {
          throw new ProviderCapacityInputError(
            `nextWeekStartedAt (${nextWeekStart.toISOString()}) must advance past current weekStartedAt (${policy.week_started_at.toISOString()})`,
          );
        }

        const preservedRunningSteps = await runningStepsCountFor(client, provider);
        const resetId = `pcap-reset-${randomUUID()}`;

        const resetRow = await client.query<PaceResetRow>(
          `INSERT INTO provider_pace_resets (
             reset_id, provider, closed_week_started_at, next_week_started_at, next_weekly_reset_at,
             closed_weekly_used_tokens, cleared_pace_decision, preserved_running_steps,
             trigger, actor, reset_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            resetId,
            provider,
            policy.week_started_at,
            nextWeekStart,
            nextWeekReset,
            Number(policy.weekly_used_tokens),
            policy.active_pace_decision,
            preservedRunningSteps,
            trigger,
            actor,
            now,
          ],
        );

        const updatedPolicy = await client.query<PolicyRow>(
          `UPDATE provider_capacity_policies
           SET weekly_used_tokens = 0,
               week_started_at = $2,
               weekly_reset_at = $3,
               weekly_full_until = NULL,
               pace_status = 'within-pace',
               active_pace_decision = NULL,
               pace_decision_actor = NULL,
               pace_decision_reason = NULL,
               pace_decided_at = NULL,
               updated_at = $4
           WHERE provider = $1
           RETURNING *`,
          [provider, nextWeekStart, nextWeekReset, now],
        );

        await insertNotification(client, {
          provider,
          eventType: 'pace-reset',
          billingChoice: policy.billing_choice,
          reason: `Scheduled weekly pace reset applied for ${provider}; weekly usage and pace decisions cleared.`,
          resetAt: nextWeekReset,
          details: {
            resetId,
            closedWeeklyUsedTokens: Number(policy.weekly_used_tokens),
            clearedPaceDecision: policy.active_pace_decision,
            preservedRunningSteps,
            trigger,
          },
          createdAt: now,
        });

        return {
          duplicate: false,
          reset: toPaceResetRecord(resetRow.rows[0]),
          provider: toSummary(updatedPolicy.rows[0], now, preservedRunningSteps),
        };
      });
    },

    async readOverview(provider?: string, nowInput?: string): Promise<ProviderCapacityOverview> {
      const normalized = provider ? normalizeProviderName(provider) : null;
      const now = parseTimestamp(nowInput, 'now', new Date());

      const policyRows = normalized
        ? await pool.query<PolicyRow>('SELECT * FROM provider_capacity_policies WHERE provider = $1 ORDER BY provider ASC', [normalized])
        : await pool.query<PolicyRow>('SELECT * FROM provider_capacity_policies ORDER BY provider ASC');

      const runningCounts = await pool.query<{ assigned_provider: string; count: string }>(
        `SELECT assigned_provider, count(*)::text AS count
         FROM provider_capacity_steps
         WHERE lifecycle_status = 'running'
         GROUP BY assigned_provider`,
      );
      const runningMap = new Map(runningCounts.rows.map((r) => [r.assigned_provider, Number(r.count)]));

      const notifRows = normalized
        ? await pool.query<NotificationRow>(
          'SELECT * FROM provider_capacity_notifications WHERE provider = $1 ORDER BY created_at DESC LIMIT 100',
          [normalized],
        )
        : await pool.query<NotificationRow>(
          'SELECT * FROM provider_capacity_notifications ORDER BY created_at DESC LIMIT 100',
        );

      const resetRows = normalized
        ? await pool.query<PaceResetRow>(
          'SELECT * FROM provider_pace_resets WHERE provider = $1 ORDER BY reset_at DESC LIMIT 50',
          [normalized],
        )
        : await pool.query<PaceResetRow>(
          'SELECT * FROM provider_pace_resets ORDER BY reset_at DESC LIMIT 50',
        );

      return {
        providers: policyRows.rows.map((row) => toSummary(row, now, runningMap.get(row.provider) ?? 0)),
        notifications: notifRows.rows.map(toNotificationRecord),
        paceResets: resetRows.rows.map(toPaceResetRecord),
      };
    },
  };
}
