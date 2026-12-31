import { readingFreshness } from './provider-capacity-runtime.js';
import type { Pool } from 'pg';
import {
  BUDGETS_STALE_THRESHOLD_MS,
  formatUsdFromMicros,
  type DashboardBlockedReservation,
  type DashboardBlockedReservationReason,
  type DashboardBudgetAccount,
  type DashboardBudgetPendingDecision,
  type DashboardBudgetsQuotas,
  type DashboardCapacityNotification,
  type DashboardProviderQuota,
} from './dashboard-budgets-contract';
import {
  agentWeeklyLimitTokens,
  allowedPaceTokens,
  elapsedWeekShare,
  interactiveReserveTokens,
  type CapacityBillingChoice,
  type CapacitySource,
  type PaceStatus,
  type WeeklyPaceDecision,
} from './provider-capacity';

interface BudgetAccountRow {
  account_id: string;
  scope: 'global' | 'project' | 'task';
  parent_account_id: string | null;
  initial_ceiling_micros: string | number;
  ceiling_micros: string | number;
  buffer_percent: number;
  current_period: string;
  reserved_micros: string | number;
  spent_micros: string | number;
  subscription_spent_micros: string | number;
  api_spent_micros: string | number;
}

interface DailySpendRow {
  project_key: string;
  billing_mode: 'subscription' | 'api';
  total_micros: string | number;
}

interface BudgetEventRow {
  event_id: string | number;
  account_id: string | null;
  jira_key: string | null;
  run: number | null;
  step_number: number | null;
  event_type: string;
  amount_micros: string | number | null;
  detail: Record<string, unknown> | null;
  occurred_at: Date | string;
}

interface ProviderPolicyRow {
  provider: string;
  billing_choice: CapacityBillingChoice;
  quota_source: CapacitySource;
  five_hour_limit_tokens: string | number;
  five_hour_used_tokens: string | number;
  five_hour_window_started_at: Date | string;
  five_hour_reset_at: Date | string;
  five_hour_full_until: Date | string | null;
  weekly_limit_tokens: string | number;
  weekly_used_tokens: string | number;
  week_started_at: Date | string;
  weekly_reset_at: Date | string;
  weekly_full_until: Date | string | null;
  pace_buffer_percent: number;
  pace_status: PaceStatus;
  active_pace_decision: WeeklyPaceDecision | null;
  pace_decision_actor: string | null;
  pace_decision_reason: string | null;
  pace_decided_at: Date | string | null;
  last_reading_at: Date | string | null;
  reliable_local_usage?: boolean;
}

interface ProviderStepRow {
  step_check_id: string;
  jira_key: string;
  run: number;
  step_number: number;
  requested_provider: string;
  assigned_provider: string;
  billing_choice: CapacityBillingChoice;
  estimated_tokens: string | number;
  hold_reason?: string | null;
  estimated_additional_cost_micros?: string | number | null;
  decision_status: string;
  lifecycle_status: 'running' | 'blocked' | 'completed';
  started_at: Date | string;
}

interface ProviderNotificationRow {
  notification_id: string;
  provider: string;
  event_type: string;
  billing_choice: CapacityBillingChoice;
  reason: string;
  reset_at: Date | string | null;
  fallback_provider: string | null;
  created_at: Date | string;
}

export interface DashboardQueueSummaryItem {
  kind: 'plan' | 'pr' | 'budget';
  jiraKey: string;
  run: number;
  projectKey: string;
  title: string;
  reason: string;
  requestedAt: string;
  waitingMs: number;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function num(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function optionalNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractProjectKeyFromJira(jiraKey: string): string {
  return jiraKey.split('-', 1)[0];
}

function extractProjectKeyFromAccount(row: BudgetAccountRow): string | null {
  if (row.scope === 'project') {
    return row.account_id.startsWith('project:')
      ? row.account_id.slice('project:'.length)
      : row.account_id;
  }
  if (row.scope === 'task') {
    const stripped = row.account_id.startsWith('task:')
      ? row.account_id.slice('task:'.length)
      : row.account_id;
    return extractProjectKeyFromJira(stripped);
  }
  return null;
}

function extractJiraKeyFromAccount(row: BudgetAccountRow): string | null {
  if (row.scope !== 'task') return null;
  return row.account_id.startsWith('task:')
    ? row.account_id.slice('task:'.length)
    : row.account_id;
}

function projectBudgetAccount(row: BudgetAccountRow, approvedIncreaseMicros = 0): DashboardBudgetAccount {
  const baseCeilingMicros = num(row.ceiling_micros);
  const approvedIncrease = row.scope === 'task' ? approvedIncreaseMicros : 0;
  const ceilingMicros = baseCeilingMicros + approvedIncrease;
  const initialCeilingMicros = num(row.initial_ceiling_micros);
  const spentMicros = num(row.spent_micros);
  const reservedMicros = num(row.reserved_micros);
  const subscriptionSpentMicros = num(row.subscription_spent_micros);
  const apiSpentMicros = num(row.api_spent_micros);
  const bufferPercent = num(row.buffer_percent);
  const bufferReserveMicros = bufferPercent > 0
    ? Math.ceil((ceilingMicros * bufferPercent) / 100)
    : 0;
  const newWorkLimitMicros = Math.max(0, ceilingMicros - bufferReserveMicros);
  const committedMicros = spentMicros + reservedMicros;
  const remainingMicros = Math.max(0, ceilingMicros - committedMicros);
  const warning = ceilingMicros > 0 && committedMicros * 100 >= ceilingMicros * 80;
  const bufferReached = bufferPercent > 0 && committedMicros >= newWorkLimitMicros;
  const exhausted = ceilingMicros > 0 ? committedMicros >= ceilingMicros : false;

  return {
    accountId: row.account_id,
    scope: row.scope,
    parentAccountId: row.parent_account_id,
    projectKey: extractProjectKeyFromAccount(row),
    jiraKey: extractJiraKeyFromAccount(row),
    currentPeriod: row.current_period,
    initialCeilingMicros,
    ceilingMicros,
    bufferPercent,
    bufferReserveMicros,
    newWorkLimitMicros,
    spentMicros,
    reservedMicros,
    committedMicros,
    remainingMicros,
    subscriptionSpentMicros,
    apiSpentMicros,
    warning,
    bufferReached,
    exhausted,
    newTasksAllowed: !exhausted && !bufferReached,
  };
}

const blockedBudgetEventTypes = new Set<string>([
  'approval-required',
  'parent-ceiling-blocked',
  'step-ceiling-blocked',
  'buffer-blocked',
]);

function mapBudgetEventReason(eventType: string): DashboardBlockedReservationReason {
  switch (eventType) {
    case 'approval-required': return 'task-approval-required';
    case 'parent-ceiling-blocked': return 'parent-ceiling-blocked';
    case 'step-ceiling-blocked': return 'step-ceiling-blocked';
    case 'buffer-blocked': return 'buffer-blocked';
    default: return 'task-approval-required';
  }
}

function summarizeBudgetBlock(row: BudgetEventRow, reasonCode: DashboardBlockedReservationReason): string {
  const detail = row.detail ?? {};
  const required = optionalNum(detail.requiredIncreaseMicros);
  const ceiling = optionalNum(detail.ceilingMicros);
  if (reasonCode === 'task-approval-required') {
    const ceilingText = ceiling !== null ? ` (${formatUsdFromMicros(ceiling)})` : '';
    const increaseText = required !== null ? ` Requires +${formatUsdFromMicros(required)} human budget approval.` : ' Requires human budget approval.';
    return `Task ceiling reached${ceilingText}.${increaseText}`;
  }
  if (reasonCode === 'buffer-blocked') {
    return 'Project or global reserve buffer reached. New work pauses until a human adjusts the ceiling or the monthly period resets.';
  }
  if (reasonCode === 'step-ceiling-blocked') {
    return 'Step reservation exceeds the configured per-step ceiling and requires human review.';
  }
  return 'Parent project or global budget ceiling reached. New step reservations require human budget action.';
}

export async function readDashboardBudgets(options: {
  pool: Pool;
  now: Date;
  project?: string;
  queueItems: readonly DashboardQueueSummaryItem[];
  allowedProjects?: 'all' | Set<string>;
}): Promise<DashboardBudgetsQuotas> {
  const dayStart = new Date(Date.UTC(
    options.now.getUTCFullYear(),
    options.now.getUTCMonth(),
    options.now.getUTCDate(),
    0, 0, 0, 0,
  ));
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const periodMonth = `${dayStart.getUTCFullYear()}-${String(dayStart.getUTCMonth() + 1).padStart(2, '0')}`;
  const dayUtc = dayStart.toISOString().slice(0, 10);
  const monthStart = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth(), 1));
  const nextMonthStart = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth() + 1, 1));

  const [
    projectRows,
    accountRows,
    approvedIncreaseRows,
    dailySpendRows,
    monthlySpendRows,
    budgetEventRows,
    openBudgetRequestRows,
    providerPolicyRows,
    providerStepRows,
    notificationRows,
  ] = await Promise.all([
    options.pool.query<{ project_key: string }>('SELECT project_key FROM project_lifecycle'),
    options.pool.query<BudgetAccountRow>(
      `SELECT account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros,
              buffer_percent, current_period, reserved_micros, spent_micros,
              subscription_spent_micros, api_spent_micros
         FROM budget_accounts
        ORDER BY CASE scope WHEN 'global' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, account_id ASC`,
    ),
    options.pool.query<{ task_account_id: string; approved_increase_micros: string | number }>(
      `SELECT task_account_id, COALESCE(SUM(increase_micros), 0)::bigint AS approved_increase_micros
         FROM task_budget_decisions
        WHERE action = 'approve-increase'
        GROUP BY task_account_id`,
    ),
    options.pool.query<DailySpendRow>(
      `SELECT split_part(jira_key, '-', 1) AS project_key,
              spend.billing_mode,
              COALESCE(SUM(spend.amount), 0) AS total_micros
         FROM step_budget_reservations
         CROSS JOIN LATERAL (VALUES
           ('api', COALESCE(additional_paid_micros, CASE WHEN billing_mode = 'api' THEN actual_cost_micros ELSE 0 END)),
           ('subscription', actual_cost_micros - COALESCE(additional_paid_micros, CASE WHEN billing_mode = 'api' THEN actual_cost_micros ELSE 0 END))
         ) AS spend(billing_mode, amount)
        WHERE status = 'settled'
          AND settled_at >= $1
          AND settled_at < $2
        GROUP BY split_part(jira_key, '-', 1), spend.billing_mode`,
      [dayStart.toISOString(), dayEnd.toISOString()],
    ),
    options.pool.query<DailySpendRow>(
      `SELECT split_part(jira_key, '-', 1) AS project_key,
              spend.billing_mode,
              COALESCE(SUM(spend.amount), 0) AS monthly_micros
         FROM step_budget_reservations
         CROSS JOIN LATERAL (VALUES
           ('api', COALESCE(additional_paid_micros, CASE WHEN billing_mode = 'api' THEN actual_cost_micros ELSE 0 END)),
           ('subscription', actual_cost_micros - COALESCE(additional_paid_micros, CASE WHEN billing_mode = 'api' THEN actual_cost_micros ELSE 0 END))
         ) AS spend(billing_mode, amount)
        WHERE status = 'settled'
          AND settled_at >= $1
          AND settled_at < $2
        GROUP BY split_part(jira_key, '-', 1), spend.billing_mode`,
      [monthStart.toISOString(), nextMonthStart.toISOString()],
    ),
    options.pool.query<BudgetEventRow>(
      `SELECT DISTINCT ON (jira_key, run, step_number)
              event_id, account_id, jira_key, run, step_number, event_type, amount_micros, detail, occurred_at
         FROM budget_events
        WHERE jira_key IS NOT NULL
          AND run IS NOT NULL
          AND event_type IN (
            'approval-required', 'parent-ceiling-blocked', 'step-ceiling-blocked', 'buffer-blocked',
            'increase-approved', 'increase-refused', 'reservation', 'settlement'
          )
        ORDER BY jira_key, run, step_number, occurred_at DESC, event_id DESC`,
    ),
    options.pool.query<{ jira_key: string; run: number; requested_at: Date | string }>(
      `SELECT hdr.jira_key, hdr.run, hdr.requested_at
         FROM human_decision_requests hdr
        WHERE hdr.gate = 'task-budget'
          AND NOT EXISTS (
            SELECT 1
              FROM human_decisions hd
             WHERE hd.execution_id = hdr.execution_id
               AND hd.gate = hdr.gate
               AND hd.revision = hdr.revision
               AND hd.decision_round = hdr.decision_round
          )
          AND NOT EXISTS (
            SELECT 1
              FROM lead_events_with_archive terminal
             WHERE terminal.jira_key = hdr.jira_key
               AND terminal.run = hdr.run
               AND terminal.execution_id = hdr.execution_id
               AND terminal.outcome IN ('failed', 'rejected', 'cancelled', 'succeeded')
               AND terminal.occurred_at >= hdr.requested_at
          )
        ORDER BY hdr.requested_at ASC`,
    ),
    options.pool.query<ProviderPolicyRow>(
      `SELECT provider, billing_choice, quota_source,
              five_hour_limit_tokens, five_hour_used_tokens,
              five_hour_window_started_at, five_hour_reset_at, five_hour_full_until,
              weekly_limit_tokens, weekly_used_tokens,
              week_started_at, weekly_reset_at, weekly_full_until,
              pace_buffer_percent, pace_status, active_pace_decision,
              pace_decision_actor, pace_decision_reason, pace_decided_at, last_reading_at, reliable_local_usage
         FROM provider_capacity_policies
        ORDER BY provider ASC`,
    ),
    options.pool.query<ProviderStepRow>(
      `SELECT s.step_check_id, s.jira_key, s.run, s.step_number, s.requested_provider, s.assigned_provider,
              s.billing_choice, s.estimated_tokens, s.decision_status, s.lifecycle_status, s.started_at, s.hold_reason, s.estimated_additional_cost_micros
         FROM provider_capacity_steps s
        WHERE s.lifecycle_status = 'running'
           OR (
             s.lifecycle_status = 'blocked'
             AND NOT EXISTS (
               SELECT 1
                 FROM provider_capacity_steps s2
                WHERE s2.jira_key = s.jira_key
                  AND s2.run = s.run
                  AND s2.step_number = s.step_number
                  AND s2.lifecycle_status IN ('running', 'completed')
                  AND s2.started_at >= s.started_at
             )
           )
        ORDER BY s.started_at DESC
        LIMIT 100`,
    ),
    options.pool.query<ProviderNotificationRow>(
      `SELECT notification_id, provider, event_type, billing_choice, reason, reset_at, fallback_provider, created_at
         FROM provider_capacity_notifications
        ORDER BY created_at DESC
        LIMIT 12`,
    ),
  ]);

  const approvedIncreaseByTaskAccount = new Map<string, number>();
  for (const row of approvedIncreaseRows.rows) {
    approvedIncreaseByTaskAccount.set(row.task_account_id, num(row.approved_increase_micros));
  }
  const allowed = options.allowedProjects ?? 'all';
  const isAllowed = (projectKey: string | null): boolean => projectKey === null || allowed === 'all' || allowed.has(projectKey);

  const allAccounts = accountRows.rows
    .map((row) => projectBudgetAccount(
      row,
      approvedIncreaseByTaskAccount.get(row.account_id) ?? 0,
    ))
    .filter((account) => account.scope === 'global' || isAllowed(account.projectKey));
  const selectedProject = options.project ?? null;

  const runningByProvider = new Map<string, number>();
  const projectStepsByProvider = new Map<string, number>();
  for (const step of providerStepRows.rows) {
    if (step.lifecycle_status === 'running') {
      runningByProvider.set(step.assigned_provider, (runningByProvider.get(step.assigned_provider) ?? 0) + 1);
    }
    const stepProject = extractProjectKeyFromJira(step.jira_key);
    if (!selectedProject || stepProject === selectedProject) {
      projectStepsByProvider.set(step.assigned_provider, (projectStepsByProvider.get(step.assigned_provider) ?? 0) + 1);
    }
  }

  const providerMap = new Map<string, DashboardProviderQuota>();
  const providerQuotas: DashboardProviderQuota[] = providerPolicyRows.rows.map((row) => {
    const fiveHourLimit = num(row.five_hour_limit_tokens);
    const fiveHourResetDate = new Date(row.five_hour_reset_at);
    const fiveHourUsed = options.now >= fiveHourResetDate ? 0 : num(row.five_hour_used_tokens);
    const fiveHourFullUntil = row.five_hour_full_until ? iso(row.five_hour_full_until) : null;
    const activeFiveHourFull = fiveHourFullUntil !== null && Date.parse(fiveHourFullUntil) > options.now.getTime();
    const remainingFiveHour = activeFiveHourFull ? 0 : Math.max(0, fiveHourLimit - fiveHourUsed);

    const weeklyLimit = num(row.weekly_limit_tokens);
    const weekStartedDate = new Date(row.week_started_at);
    const weeklyResetDate = new Date(row.weekly_reset_at);
    const weeklyResetElapsed = options.now.getTime() >= weeklyResetDate.getTime();
    const weeklyUsed = weeklyResetElapsed ? 0 : num(row.weekly_used_tokens);
    const effectivePaceStatus = weeklyResetElapsed ? 'within-pace' : row.pace_status;
    const effectiveActivePaceDecision = weeklyResetElapsed ? null : row.active_pace_decision;
    const effectivePaceDecisionActor = weeklyResetElapsed ? null : row.pace_decision_actor;
    const effectivePaceDecisionReason = weeklyResetElapsed ? null : row.pace_decision_reason;
    const effectivePaceDecidedAt = weeklyResetElapsed ? null : (row.pace_decided_at ? iso(row.pace_decided_at) : null);
    const reserveTokens = interactiveReserveTokens(weeklyLimit);
    const agentWeeklyLimit = agentWeeklyLimitTokens(weeklyLimit);
    const weeklyFullUntil = row.weekly_full_until ? iso(row.weekly_full_until) : null;
    const activeWeeklyFull = weeklyFullUntil !== null && Date.parse(weeklyFullUntil) > options.now.getTime();
    const remainingAgentWeekly = activeWeeklyFull ? 0 : Math.max(0, agentWeeklyLimit - weeklyUsed);
    const elapsed = elapsedWeekShare(weekStartedDate, options.now, weeklyResetDate);
    const allowedPace = allowedPaceTokens(
      weeklyLimit,
      weekStartedDate,
      options.now,
      num(row.pace_buffer_percent),
      weeklyResetDate,
    );

    const reading = readingFreshness(row.last_reading_at ? new Date(row.last_reading_at) : null, options.now, row.reliable_local_usage ?? row.quota_source === 'token-estimate');
    const fiveHourBlocked = activeFiveHourFull || (fiveHourLimit > 0 && remainingFiveHour === 0);
    const weeklyBlocked = activeWeeklyFull || (agentWeeklyLimit > 0 && remainingAgentWeekly === 0);

    let waitKind: 'none' | 'timed-wait' | 'human-approval' = 'none';
    let nextResetAt: string | null = null;
    if (effectivePaceStatus === 'awaiting-decision') {
      waitKind = 'human-approval';
    } else if (fiveHourBlocked || weeklyBlocked) {
      waitKind = 'timed-wait';
      const candidates = [
        fiveHourBlocked ? (fiveHourFullUntil ?? iso(fiveHourResetDate)) : null,
        weeklyBlocked ? (weeklyFullUntil ?? iso(weeklyResetDate)) : null,
      ].filter((value): value is string => value !== null);
      candidates.sort();
      nextResetAt = candidates[0] ?? null;
    } else if (reading.state === 'unavailable') { waitKind = 'timed-wait'; }

    const projected: DashboardProviderQuota = {
      provider: row.provider,
      billingChoice: row.billing_choice,
      quotaSource: row.quota_source,
      lastReadingAt: row.last_reading_at ? iso(row.last_reading_at) : null,
      readingState: reading.state,
      fiveHourLimitTokens: fiveHourLimit,
      fiveHourUsedTokens: fiveHourUsed,
      remainingFiveHourTokens: remainingFiveHour,
      fiveHourResetAt: iso(fiveHourResetDate),
      fiveHourFullUntil,
      weeklyLimitTokens: weeklyLimit,
      weeklyUsedTokens: weeklyUsed,
      interactiveReserveTokens: reserveTokens,
      agentWeeklyLimitTokens: agentWeeklyLimit,
      remainingAgentWeeklyTokens: remainingAgentWeekly,
      allowedPaceTokens: allowedPace,
      elapsedWeekShare: elapsed,
      paceBufferPercent: num(row.pace_buffer_percent),
      paceStatus: effectivePaceStatus,
      activePaceDecision: effectiveActivePaceDecision,
      paceDecisionActor: effectivePaceDecisionActor,
      paceDecisionReason: effectivePaceDecisionReason,
      paceDecidedAt: effectivePaceDecidedAt,
      weekStartedAt: iso(weekStartedDate),
      weeklyResetAt: iso(weeklyResetDate),
      weeklyFullUntil,
      runningStepsCount: runningByProvider.get(row.provider) ?? 0,
      projectStepCount: projectStepsByProvider.get(row.provider) ?? 0,
      waitKind,
      nextResetAt,
    };
    providerMap.set(row.provider, projected);
    return projected;
  });

  const openBudgetRequestKeys = new Set(
    openBudgetRequestRows.rows.map((row) => `${row.jira_key}:${Number(row.run)}`),
  );

  const allBlockedReservations: DashboardBlockedReservation[] = [];

  for (const row of budgetEventRows.rows) {
    if (!blockedBudgetEventTypes.has(row.event_type) || !row.jira_key || !row.run) continue;
    const reasonCode = mapBudgetEventReason(row.event_type);
    const detail = row.detail ?? {};
    const taskHref = `/dashboard/tasks/${encodeURIComponent(row.jira_key)}/${row.run}`;
    const hasOpenApproval = row.event_type === 'approval-required'
      && openBudgetRequestKeys.has(`${row.jira_key}:${row.run}`);
    allBlockedReservations.push({
      id: `budget-event-${row.event_id}`,
      source: 'budget',
      waitKind: 'human-approval',
      jiraKey: row.jira_key,
      run: row.run,
      projectKey: extractProjectKeyFromJira(row.jira_key),
      stepNumber: row.step_number,
      step: typeof detail.step === 'string' ? detail.step : null,
      accountId: row.account_id,
      provider: typeof detail.provider === 'string' ? detail.provider : null,
      billingMode: typeof detail.billingMode === 'string' ? detail.billingMode : null,
      reasonCode,
      summary: summarizeBudgetBlock(row, reasonCode),
      requestedMicros: optionalNum(row.amount_micros),
      requiredIncreaseMicros: optionalNum(detail.requiredIncreaseMicros),
      committedMicros: optionalNum(detail.committedMicros),
      ceilingMicros: optionalNum(detail.ceilingMicros),
      estimatedTokens: null,
      retryAfter: null,
      occurredAt: iso(row.occurred_at),
      taskHref,
      pendingDecisionHref: hasOpenApproval ? taskHref : null,
      pendingDecisionLabel: hasOpenApproval ? 'Open pending decision' : null,
    });
  }

  const latestResolvedAttemptByStep = new Map<string, number>();
  for (const step of providerStepRows.rows) {
    if (step.lifecycle_status === 'running' || step.lifecycle_status === 'completed') {
      const key = `${step.jira_key}:${step.run}:${step.step_number}`;
      const ts = new Date(step.started_at).getTime();
      const prev = latestResolvedAttemptByStep.get(key) ?? -Infinity;
      if (ts > prev) latestResolvedAttemptByStep.set(key, ts);
    }
  }

  const seenBlockedSteps = new Set<string>();
  const blockedStepsNewestFirst = [...providerStepRows.rows]
    .filter((step) => step.lifecycle_status === 'blocked')
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());

  for (const step of blockedStepsNewestFirst) {
    const stepKey = `${step.jira_key}:${step.run}:${step.step_number}`;
    if (seenBlockedSteps.has(stepKey)) continue;
    const resolvedTs = latestResolvedAttemptByStep.get(stepKey);
    if (resolvedTs !== undefined && resolvedTs >= new Date(step.started_at).getTime()) continue;
    const provider = providerMap.get(step.assigned_provider) ?? providerMap.get(step.requested_provider) ?? null;
    const taskHref = `/dashboard/tasks/${encodeURIComponent(step.jira_key)}/${step.run}`;
    const isStoppedByPace = step.decision_status === 'stopped-by-pace-decision'
      || (step.decision_status === 'paused-for-pace-decision'
        && provider !== null
        && provider.paceStatus === 'decided'
        && provider.activePaceDecision === 'stop-all-new-work');
    const isPaceApproval = step.decision_status === 'paused-for-pace-decision'
      && (!provider || provider.paceStatus === 'awaiting-decision');
    if (step.decision_status === 'paused-for-pace-decision' && !isPaceApproval && !isStoppedByPace) continue;
    seenBlockedSteps.add(stepKey);
    const estimatedTokens = num(step.estimated_tokens);
    const activeFiveHourFull = provider !== null
      && provider.fiveHourFullUntil !== null
      && Date.parse(provider.fiveHourFullUntil) > options.now.getTime();
    const activeWeeklyFull = provider !== null
      && provider.weeklyFullUntil !== null
      && Date.parse(provider.weeklyFullUntil) > options.now.getTime();
    const exceedsFiveHourLimit = provider !== null
      && (
        activeFiveHourFull
        || (provider.fiveHourLimitTokens > 0 && (
          provider.remainingFiveHourTokens === 0
          || provider.fiveHourUsedTokens + estimatedTokens > provider.fiveHourLimitTokens
        ))
      );
    const exceedsWeeklyReserve = provider !== null
      && provider.agentWeeklyLimitTokens > 0
      && (
        provider.remainingAgentWeeklyTokens === 0
        || provider.weeklyUsedTokens + estimatedTokens > provider.agentWeeklyLimitTokens
        || activeWeeklyFull
      );
    let reasonCode: DashboardBlockedReservationReason = 'five-hour-window-full';
    let summary = `${step.assigned_provider} window is full. Waiting automatically until reset — no human approval needed.`;
    let retryAfter: string | null = provider?.nextResetAt ?? provider?.fiveHourResetAt ?? null;

    if (isPaceApproval) {
      reasonCode = 'weekly-pace-exceeded';
      summary = `${step.assigned_provider} exceeded elapsed-week pace. Choose a weekly pace decision to resume or redirect new steps.`;
      retryAfter = null;
    } else if (step.decision_status === 'postponed-low-priority') {
      reasonCode = 'postponed-low-priority';
      summary = `Low-priority step deferred until ${step.assigned_provider} weekly reset per active pace decision.`;
      retryAfter = provider?.weeklyResetAt ?? null;
    } else if (isStoppedByPace) {
      reasonCode = 'stopped-by-pace-decision';
      summary = `New steps on ${step.assigned_provider} are paused until weekly reset per active pace decision.`;
      retryAfter = provider?.weeklyResetAt ?? null;
    } else if (step.hold_reason === 'task-paid-consent-required' || step.hold_reason === 'task-paid-consent-ceiling') {
      reasonCode = step.hold_reason;
      summary = 'Explicit Task-specific human consent for estimated additional paid API cost is required. Wait or approve the exact account/model; billing never changes automatically.';
      retryAfter = null;
    } else if (step.hold_reason === 'quota-reading-unavailable') {
      reasonCode = 'quota-reading-unavailable';
      summary = 'No reliable provider quota reading. New work is held until a verified reading or reliable local estimate is available.';
      retryAfter = null;
    } else if (exceedsFiveHourLimit && provider) {
      reasonCode = 'five-hour-window-full';
      summary = `${step.assigned_provider} five-hour window is full. Waiting automatically until reset — no human approval needed.`;
      retryAfter = activeFiveHourFull ? provider.fiveHourFullUntil : provider.fiveHourResetAt;
    } else if (exceedsWeeklyReserve && provider) {
      reasonCode = 'interactive-reserve-reached';
      summary = `${step.assigned_provider} reached the 20% interactive weekly reserve. Work waits automatically until weekly reset.`;
      retryAfter = activeWeeklyFull ? provider.weeklyFullUntil : provider.weeklyResetAt;
    }

    allBlockedReservations.push({
      id: `cap-step-${step.step_check_id}`,
      source: 'provider-capacity',
      waitKind: isPaceApproval || reasonCode === 'task-paid-consent-required' || reasonCode === 'task-paid-consent-ceiling' ? 'human-approval' : 'timed-wait',
      jiraKey: step.jira_key,
      run: step.run,
      projectKey: extractProjectKeyFromJira(step.jira_key),
      stepNumber: step.step_number,
      step: null,
      accountId: null,
      provider: step.assigned_provider,
      billingMode: step.billing_choice,
      reasonCode,
      summary,
      requestedMicros: step.estimated_additional_cost_micros == null ? null : num(step.estimated_additional_cost_micros),
      requiredIncreaseMicros: null,
      committedMicros: null,
      ceilingMicros: null,
      estimatedTokens: num(step.estimated_tokens),
      retryAfter,
      occurredAt: iso(step.started_at),
      taskHref,
      pendingDecisionHref: isPaceApproval ? `#pace-decision-${step.assigned_provider}` : null,
      pendingDecisionLabel: isPaceApproval ? 'Open pace decision' : null,
    });
  }

  allBlockedReservations.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));

  const allPendingDecisions: DashboardBudgetPendingDecision[] = [];
  for (const block of allBlockedReservations) {
    if (block.source !== 'budget' || !block.pendingDecisionHref) continue;
    allPendingDecisions.push({
      id: `budget-approval:${block.jiraKey}:${block.run}:${block.stepNumber ?? 0}`,
      kind: 'budget-approval',
      title: `Budget approval for ${block.jiraKey}`,
      projectKey: block.projectKey,
      jiraKey: block.jiraKey,
      run: block.run,
      provider: block.provider,
      reason: block.summary,
      requestedAt: block.occurredAt,
      waitingMs: Math.max(0, options.now.getTime() - Date.parse(block.occurredAt)),
      href: block.taskHref,
      actionLabel: 'Open pending decision',
    });
  }
  for (const provider of providerQuotas) {
    if (provider.paceStatus !== 'awaiting-decision') continue;
    const notif = notificationRows.rows.find(
      (item) => item.provider === provider.provider && item.event_type === 'weekly-pace-exceeded',
    );
    const requestedAt = notif ? iso(notif.created_at) : options.now.toISOString();
    allPendingDecisions.push({
      id: `pace-decision:${provider.provider}`,
      kind: 'pace-decision',
      title: `Weekly pace decision for ${provider.provider}`,
      projectKey: null,
      jiraKey: null,
      run: null,
      provider: provider.provider,
      reason: notif?.reason ?? `Weekly usage exceeded elapsed-week pace allowance on ${provider.provider}.`,
      requestedAt,
      waitingMs: Math.max(0, options.now.getTime() - Date.parse(requestedAt)),
      href: `#pace-decision-${provider.provider}`,
      actionLabel: 'Decide weekly pace',
    });
  }
  for (const item of options.queueItems) {
    allPendingDecisions.push({
      id: `task-gate:${item.jiraKey}:${item.run}:${item.kind}`,
      kind: 'task-gate',
      title: `${item.title} (${item.jiraKey})`,
      projectKey: item.projectKey,
      jiraKey: item.jiraKey,
      run: item.run,
      provider: null,
      reason: item.reason,
      requestedAt: item.requestedAt,
      waitingMs: item.waitingMs,
      href: `/dashboard/tasks/${encodeURIComponent(item.jiraKey)}/${item.run}`,
      actionLabel: 'Open pending decision',
    });
  }
  allPendingDecisions.sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));

  const projects = [...new Set([
    ...projectRows.rows.map((row) => row.project_key),
    ...allAccounts.map((account) => account.projectKey).filter((key): key is string => Boolean(key)),
    ...dailySpendRows.rows.map((row) => row.project_key).filter(Boolean),
    ...allBlockedReservations.map((item) => item.projectKey),
    ...options.queueItems.map((item) => item.projectKey),
  ])].filter((key) => isAllowed(key)).sort();

  const authorizedBlocked = allBlockedReservations.filter((item) => isAllowed(item.projectKey));
  const authorizedDecisions = allPendingDecisions.filter((item) => isAllowed(item.projectKey));
  const authorizedDaily = dailySpendRows.rows.filter((row) => isAllowed(row.project_key));

  const selectedTaskAccounts = selectedProject
    ? allAccounts.filter((item) => item.scope === 'task' && item.projectKey === selectedProject)
    : allAccounts.filter((item) => item.scope === 'task');
  const selectedProjectIds = new Set([
    ...allAccounts
      .filter((item) => item.scope === 'project' && (!selectedProject || item.projectKey === selectedProject))
      .map((item) => item.accountId),
    ...selectedTaskAccounts
      .map((item) => item.parentAccountId)
      .filter((id): id is string => Boolean(id)),
  ]);
  const projectAccounts = selectedProject
    ? allAccounts.filter((item) => item.scope === 'project' && selectedProjectIds.has(item.accountId))
    : allAccounts.filter((item) => item.scope === 'project');
  const parentGlobalIds = new Set([
    ...projectAccounts.map((item) => item.parentAccountId),
    ...selectedTaskAccounts.map((item) => item.parentAccountId),
  ].filter((id): id is string => Boolean(id)));
  const globalAccounts = selectedProject
    ? allAccounts.filter((item) => item.scope === 'global' && parentGlobalIds.has(item.accountId))
    : allAccounts.filter((item) => item.scope === 'global');
  const filteredAccounts = selectedProject
    ? [
      ...globalAccounts,
      ...projectAccounts,
      ...selectedTaskAccounts,
    ]
    : allAccounts;
  const filteredBlocked = selectedProject
    ? authorizedBlocked.filter((item) => item.projectKey === selectedProject)
    : authorizedBlocked;
  const filteredDecisions = selectedProject
    ? authorizedDecisions.filter((item) => item.projectKey === null || item.projectKey === selectedProject)
    : authorizedDecisions;

  const filteredDaily = selectedProject
    ? authorizedDaily.filter((row) => row.project_key === selectedProject)
    : authorizedDaily;
  let dailySubscriptionMicros = 0;
  let dailyApiMicros = 0;
  for (const row of filteredDaily) {
    if (row.billing_mode === 'api') dailyApiMicros += num(row.total_micros);
    else dailySubscriptionMicros += num(row.total_micros);
  }
  const dailySpendMicros = dailySubscriptionMicros + dailyApiMicros;

  const directProjectAccounts = selectedProject
    ? projectAccounts.filter((item) => item.projectKey === selectedProject)
    : projectAccounts;
  const directProjectIds = new Set(directProjectAccounts.map((item) => item.accountId));
  const sharedFundedTaskAccounts = selectedProject
    ? selectedTaskAccounts.filter((item) => !item.parentAccountId || !directProjectIds.has(item.parentAccountId))
    : [];
  const useSettledMonthlySpend = selectedProject !== null && sharedFundedTaskAccounts.length > 0;
  const reservationSources = selectedProject
    ? [...directProjectAccounts, ...sharedFundedTaskAccounts]
    : (globalAccounts.length > 0 ? globalAccounts : projectAccounts);

  let monthlySubscriptionMicros = 0;
  let monthlyApiMicros = 0;
  let monthlySpendMicros = 0;
  if (useSettledMonthlySpend) {
    const projectMonthlyRows = monthlySpendRows.rows.filter((row) => row.project_key === selectedProject);
    for (const row of projectMonthlyRows) {
      const amount = num((row as unknown as { monthly_micros?: string | number; total_micros?: string | number }).monthly_micros ?? row.total_micros ?? 0);
      if (row.billing_mode === 'api') monthlyApiMicros += amount;
      else monthlySubscriptionMicros += amount;
    }
    monthlySpendMicros = monthlySubscriptionMicros + monthlyApiMicros;
  } else {
    const monthlySpendSources = selectedProject
      ? directProjectAccounts
      : (globalAccounts.length > 0 ? globalAccounts : projectAccounts);
    monthlySpendMicros = monthlySpendSources.reduce((sum, item) => sum + item.spentMicros, 0);
    monthlySubscriptionMicros = monthlySpendSources.reduce((sum, item) => sum + item.subscriptionSpentMicros, 0);
    monthlyApiMicros = monthlySpendSources.reduce((sum, item) => sum + item.apiSpentMicros, 0);
  }
  const activeReservedMicros = reservationSources.reduce((sum, item) => sum + item.reservedMicros, 0);
  const remainingProjectMicros = projectAccounts.length > 0
    ? projectAccounts.reduce((sum, item) => sum + item.remainingMicros, 0)
    : null;
  const remainingGlobalMicros = globalAccounts.length > 0
    ? globalAccounts.reduce((sum, item) => sum + item.remainingMicros, 0)
    : null;
  const newTasksAllowed = globalAccounts.every((item) => item.newTasksAllowed)
    && projectAccounts.every((item) => item.newTasksAllowed);

  const recentNotifications: DashboardCapacityNotification[] = notificationRows.rows.map((row) => ({
    notificationId: row.notification_id,
    provider: row.provider,
    eventType: row.event_type,
    billingChoice: row.billing_choice,
    reason: row.reason,
    resetAt: row.reset_at ? iso(row.reset_at) : null,
    fallbackProvider: row.fallback_provider,
    createdAt: iso(row.created_at),
  }));

  return {
    generatedAt: options.now.toISOString(),
    staleThresholdMs: BUDGETS_STALE_THRESHOLD_MS,
    periodMonth,
    dayUtc,
    selectedProject,
    projects,
    spendSummary: {
      dailySpendMicros,
      dailySubscriptionMicros,
      dailyApiMicros,
      monthlySpendMicros,
      monthlySubscriptionMicros,
      monthlyApiMicros,
      activeReservedMicros,
      remainingProjectMicros,
      remainingGlobalMicros,
      newTasksAllowed,
    },
    budgetAccounts: filteredAccounts,
    providerQuotas,
    blockedReservations: filteredBlocked,
    pendingDecisions: filteredDecisions,
    recentNotifications,
  };
}
