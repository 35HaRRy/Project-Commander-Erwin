import { fixtureNow } from './dashboard-ui-contract';
import {
  weeklyPaceDecisions,
  type CapacityBillingChoice,
  type CapacitySource,
  type PaceStatus,
  type WeeklyPaceDecision,
} from './provider-capacity';

export const BUDGETS_STALE_THRESHOLD_MS = 5 * 60 * 1000;

export type DashboardWaitKind = 'timed-wait' | 'human-approval';

export type DashboardBlockedReservationReason =
  | 'task-approval-required'
  | 'parent-ceiling-blocked'
  | 'step-ceiling-blocked'
  | 'buffer-blocked'
  | 'five-hour-window-full'
  | 'provider-limit-error'
  | 'quota-reading-unavailable'
  | 'task-paid-consent-required'
  | 'task-paid-consent-ceiling'
  | 'interactive-reserve-reached'
  | 'weekly-pace-exceeded'
  | 'postponed-low-priority'
  | 'stopped-by-pace-decision';

export interface DashboardSpendSummary {
  dailySpendMicros: number;
  dailySubscriptionMicros: number;
  dailyApiMicros: number;
  monthlySpendMicros: number;
  monthlySubscriptionMicros: number;
  monthlyApiMicros: number;
  activeReservedMicros: number;
  remainingProjectMicros: number | null;
  remainingGlobalMicros: number | null;
  newTasksAllowed: boolean;
}

export interface DashboardBudgetAccount {
  accountId: string;
  scope: 'global' | 'project' | 'task';
  parentAccountId: string | null;
  projectKey: string | null;
  jiraKey: string | null;
  currentPeriod: string;
  initialCeilingMicros: number;
  ceilingMicros: number;
  bufferPercent: number;
  bufferReserveMicros: number;
  newWorkLimitMicros: number;
  spentMicros: number;
  reservedMicros: number;
  committedMicros: number;
  remainingMicros: number;
  subscriptionSpentMicros: number;
  apiSpentMicros: number;
  warning: boolean;
  bufferReached: boolean;
  exhausted: boolean;
  newTasksAllowed: boolean;
}

export interface DashboardProviderQuota {
  provider: string;
  billingChoice: CapacityBillingChoice;
  quotaSource: CapacitySource;
  lastReadingAt: string | null;
  readingState?: 'current' | 'refresh-required' | 'estimate-warning' | 'unavailable';
  fiveHourLimitTokens: number;
  fiveHourUsedTokens: number;
  remainingFiveHourTokens: number;
  fiveHourResetAt: string;
  fiveHourFullUntil: string | null;
  weeklyLimitTokens: number;
  weeklyUsedTokens: number;
  interactiveReserveTokens: number;
  agentWeeklyLimitTokens: number;
  remainingAgentWeeklyTokens: number;
  allowedPaceTokens: number;
  elapsedWeekShare: number;
  paceBufferPercent: number;
  paceStatus: PaceStatus;
  activePaceDecision: WeeklyPaceDecision | null;
  paceDecisionActor: string | null;
  paceDecisionReason: string | null;
  paceDecidedAt: string | null;
  weekStartedAt: string;
  weeklyResetAt: string;
  weeklyFullUntil: string | null;
  runningStepsCount: number;
  projectStepCount: number;
  waitKind: 'none' | DashboardWaitKind;
  nextResetAt: string | null;
}

export interface DashboardBlockedReservation {
  id: string;
  source: 'budget' | 'provider-capacity';
  waitKind: DashboardWaitKind;
  jiraKey: string;
  run: number;
  projectKey: string;
  stepNumber: number | null;
  step: string | null;
  accountId: string | null;
  provider: string | null;
  billingMode: string | null;
  reasonCode: DashboardBlockedReservationReason;
  summary: string;
  requestedMicros: number | null;
  requiredIncreaseMicros: number | null;
  committedMicros: number | null;
  ceilingMicros: number | null;
  estimatedTokens: number | null;
  retryAfter: string | null;
  occurredAt: string;
  taskHref: string;
  pendingDecisionHref: string | null;
  pendingDecisionLabel: string | null;
}

export interface DashboardBudgetPendingDecision {
  id: string;
  kind: 'budget-approval' | 'pace-decision' | 'task-gate';
  title: string;
  projectKey: string | null;
  jiraKey: string | null;
  run: number | null;
  provider: string | null;
  reason: string;
  requestedAt: string;
  waitingMs: number;
  href: string;
  actionLabel: string;
}

export interface DashboardCapacityNotification {
  notificationId: string;
  provider: string;
  eventType: string;
  billingChoice: CapacityBillingChoice;
  reason: string;
  resetAt: string | null;
  fallbackProvider: string | null;
  createdAt: string;
}

export interface DashboardBudgetsQuotas {
  generatedAt: string;
  staleThresholdMs: number;
  periodMonth: string;
  dayUtc: string;
  selectedProject: string | null;
  projects: string[];
  spendSummary: DashboardSpendSummary;
  budgetAccounts: DashboardBudgetAccount[];
  providerQuotas: DashboardProviderQuota[];
  blockedReservations: DashboardBlockedReservation[];
  pendingDecisions: DashboardBudgetPendingDecision[];
  recentNotifications: DashboardCapacityNotification[];
}

export const PACE_DECISION_OPTIONS: readonly {
  value: WeeklyPaceDecision;
  label: string;
  description: string;
}[] = [
  {
    value: 'move-to-fallback',
    label: 'Move to fallback',
    description: 'Route new steps to the first permitted fallback provider while preserving billing choice.',
  },
  {
    value: 'postpone-low-priority',
    label: 'Postpone low priority',
    description: 'Defer low-priority work until weekly reset while normal, high, and critical steps continue.',
  },
  {
    value: 'continue-past-pace',
    label: 'Continue past pace',
    description: 'Allow new work past the weekly pace line while still protecting the 5-hour window and 20% interactive reserve.',
  },
  {
    value: 'stop-all-new-work',
    label: 'Stop all new work',
    description: 'Pause all new step starts on this provider until the next weekly reset. Running steps finish cleanly.',
  },
];

export function formatUsdFromMicros(micros: number): string {
  if (!Number.isFinite(micros) || micros <= 0) return '$0.00';
  const dollars = micros / 1_000_000;
  if (micros < 10_000) {
    return `$${dollars.toFixed(4)}`;
  }
  return `$${dollars.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    const value = (tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
    return `${value}M`;
  }
  if (tokens >= 1_000) {
    const value = (tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1).replace(/\.0$/, '');
    return `${value}k`;
  }
  return String(Math.round(tokens));
}

export function formatPercent(numerator: number, denominator: number): string {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return '—';
  return `${Math.round((numerator / denominator) * 100)}%`;
}

export function quotaSourceLabel(source: CapacitySource): string {
  return source === 'provider-reading' ? 'Measured' : 'Estimated';
}

export function waitClassificationLabel(waitKind: DashboardWaitKind): string {
  return waitKind === 'timed-wait' ? 'Timed wait' : 'Approval required';
}

export function paceDecisionLabel(decision: WeeklyPaceDecision | null): string {
  if (!decision) return 'None';
  const option = PACE_DECISION_OPTIONS.find((item) => item.value === decision);
  return option ? option.label : decision;
}

export function budgetBlockReasonLabel(reason: DashboardBlockedReservationReason): string {
  switch (reason) {
    case 'task-approval-required': return 'Task budget ceiling';
    case 'parent-ceiling-blocked': return 'Parent ceiling reached';
    case 'step-ceiling-blocked': return 'Step ceiling exceeded';
    case 'buffer-blocked': return 'Reserve buffer reached';
    case 'five-hour-window-full': return '5-hour window full';
    case 'provider-limit-error': return 'Provider limit error';
    case 'quota-reading-unavailable': return 'Quota reading unavailable';
    case 'task-paid-consent-required': return 'Task paid API consent required';
    case 'task-paid-consent-ceiling': return 'Task paid API consent ceiling reached';
    case 'interactive-reserve-reached': return '20% interactive reserve';
    case 'weekly-pace-exceeded': return 'Weekly pace exceeded';
    case 'postponed-low-priority': return 'Postponed (low priority)';
    case 'stopped-by-pace-decision': return 'Stopped by pace decision';
  }
}

export interface WeeklyQuotaBarGeometry {
  usedPct: number;
  pacePct: number;
  agentCapPct: number;
  reservePct: number;
  isPastPace: boolean;
}

export type BudgetsWaitFilterTab = 'all' | 'human-approval' | 'timed-wait';
export type BudgetsScopeFilterTab = 'all' | 'attention' | 'global' | 'project' | 'task';
export type BudgetsDecisionFilterTab = 'all' | 'budget-approval' | 'pace-decision' | 'task-gate';

function clampPercentage(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return 0;
  return Math.max(0, Math.min(100, (numerator / denominator) * 100));
}

export function computeWeeklyQuotaBarGeometry(
  quota: Pick<
    DashboardProviderQuota,
    | 'weeklyLimitTokens'
    | 'weeklyUsedTokens'
    | 'allowedPaceTokens'
    | 'agentWeeklyLimitTokens'
    | 'interactiveReserveTokens'
  >,
): WeeklyQuotaBarGeometry {
  const total = quota.weeklyLimitTokens;
  if (!Number.isFinite(total) || total <= 0) {
    return { usedPct: 0, pacePct: 0, agentCapPct: 0, reservePct: 0, isPastPace: false };
  }
  return {
    usedPct: clampPercentage(quota.weeklyUsedTokens, total),
    pacePct: clampPercentage(quota.allowedPaceTokens, total),
    agentCapPct: clampPercentage(quota.agentWeeklyLimitTokens, total),
    reservePct: clampPercentage(quota.interactiveReserveTokens, total),
    isPastPace: quota.weeklyUsedTokens > quota.allowedPaceTokens,
  };
}

export function filterBlockedReservationsByWaitKind(
  rows: readonly DashboardBlockedReservation[],
  filter: BudgetsWaitFilterTab,
): DashboardBlockedReservation[] {
  if (filter === 'all') return [...rows];
  return rows.filter((row) => row.waitKind === filter);
}

export function filterBudgetAccountsByScopeTab(
  rows: readonly DashboardBudgetAccount[],
  tab: BudgetsScopeFilterTab,
): DashboardBudgetAccount[] {
  if (tab === 'all') return [...rows];
  if (tab === 'attention') return rows.filter((row) => row.exhausted || row.bufferReached);
  return rows.filter((row) => row.scope === tab);
}

export function filterPendingDecisionsByKind(
  rows: readonly DashboardBudgetPendingDecision[],
  kind: BudgetsDecisionFilterTab,
): DashboardBudgetPendingDecision[] {
  if (kind === 'all') return [...rows];
  return rows.filter((row) => row.kind === kind);
}

export function isBudgetsSnapshotStale(
  generatedAt: string,
  nowMs: number = Date.now(),
  thresholdMs: number = BUDGETS_STALE_THRESHOLD_MS,
): boolean {
  const parsed = Date.parse(generatedAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed >= thresholdMs;
}

export function validatePaceDecisionInput(input: {
  actor: string;
  decision: string;
}): string | null {
  if (!input.actor.trim()) return 'Supervisor actor is required.';
  if (!weeklyPaceDecisions.includes(input.decision as WeeklyPaceDecision)) {
    return 'Select one of the four weekly pace decisions.';
  }
  return null;
}

export const budgetsFixtureModeCopy = {
  loading: {
    title: 'Loading budgets and provider quotas',
    body: 'Fetching daily and monthly spend, remaining budgets, provider capacity, and weekly pace from Fastify.',
  },
  empty: {
    title: 'No budget or provider quota data yet',
    body: 'Configure a shared budget account or provider capacity policy to track spend and quota.',
  },
  error: {
    title: 'Budgets and quotas unavailable',
    body: 'The Fastify API could not load budget and provider quota data. Retry once the local stack is healthy.',
  },
  stale: {
    title: 'Budget and quota snapshot may be stale',
    body: 'Spend or provider quota readings may have changed since this snapshot was captured. Refresh to inspect the latest balances.',
  },
} as const;

const fixtureAccounts: readonly DashboardBudgetAccount[] = [
  {
    accountId: 'global:stage1',
    scope: 'global',
    parentAccountId: null,
    projectKey: null,
    jiraKey: null,
    currentPeriod: '2026-12',
    initialCeilingMicros: 250_000_000,
    ceilingMicros: 250_000_000,
    bufferPercent: 10,
    bufferReserveMicros: 25_000_000,
    newWorkLimitMicros: 225_000_000,
    spentMicros: 148_500_000,
    reservedMicros: 12_000_000,
    committedMicros: 160_500_000,
    remainingMicros: 89_500_000,
    subscriptionSpentMicros: 118_500_000,
    apiSpentMicros: 30_000_000,
    warning: false,
    bufferReached: false,
    exhausted: false,
    newTasksAllowed: true,
  },
  {
    accountId: 'project:ALPHA',
    scope: 'project',
    parentAccountId: 'global:stage1',
    projectKey: 'ALPHA',
    jiraKey: null,
    currentPeriod: '2026-12',
    initialCeilingMicros: 120_000_000,
    ceilingMicros: 120_000_000,
    bufferPercent: 10,
    bufferReserveMicros: 12_000_000,
    newWorkLimitMicros: 108_000_000,
    spentMicros: 108_500_000,
    reservedMicros: 6_000_000,
    committedMicros: 114_500_000,
    remainingMicros: 5_500_000,
    subscriptionSpentMicros: 84_500_000,
    apiSpentMicros: 24_000_000,
    warning: true,
    bufferReached: true,
    exhausted: false,
    newTasksAllowed: false,
  },
  {
    accountId: 'project:BETA',
    scope: 'project',
    parentAccountId: 'global:stage1',
    projectKey: 'BETA',
    jiraKey: null,
    currentPeriod: '2026-12',
    initialCeilingMicros: 100_000_000,
    ceilingMicros: 100_000_000,
    bufferPercent: 10,
    bufferReserveMicros: 10_000_000,
    newWorkLimitMicros: 90_000_000,
    spentMicros: 40_000_000,
    reservedMicros: 6_000_000,
    committedMicros: 46_000_000,
    remainingMicros: 54_000_000,
    subscriptionSpentMicros: 34_000_000,
    apiSpentMicros: 6_000_000,
    warning: false,
    bufferReached: false,
    exhausted: false,
    newTasksAllowed: true,
  },
  {
    accountId: 'task:ALPHA-108',
    scope: 'task',
    parentAccountId: 'project:ALPHA',
    projectKey: 'ALPHA',
    jiraKey: 'ALPHA-108',
    currentPeriod: '2026-12',
    initialCeilingMicros: 15_000_000,
    ceilingMicros: 15_000_000,
    bufferPercent: 0,
    bufferReserveMicros: 0,
    newWorkLimitMicros: 15_000_000,
    spentMicros: 13_500_000,
    reservedMicros: 1_500_000,
    committedMicros: 15_000_000,
    remainingMicros: 0,
    subscriptionSpentMicros: 11_000_000,
    apiSpentMicros: 2_500_000,
    warning: true,
    bufferReached: false,
    exhausted: true,
    newTasksAllowed: false,
  },
  {
    accountId: 'task:BETA-42',
    scope: 'task',
    parentAccountId: 'project:BETA',
    projectKey: 'BETA',
    jiraKey: 'BETA-42',
    currentPeriod: '2026-12',
    initialCeilingMicros: 12_000_000,
    ceilingMicros: 12_000_000,
    bufferPercent: 0,
    bufferReserveMicros: 0,
    newWorkLimitMicros: 12_000_000,
    spentMicros: 6_200_000,
    reservedMicros: 1_800_000,
    committedMicros: 8_000_000,
    remainingMicros: 4_000_000,
    subscriptionSpentMicros: 6_200_000,
    apiSpentMicros: 0,
    warning: false,
    bufferReached: false,
    exhausted: false,
    newTasksAllowed: true,
  },
];

const fixtureProviders: readonly DashboardProviderQuota[] = [
  {
    provider: 'claude-code',
    billingChoice: 'subscription',
    quotaSource: 'provider-reading',
    lastReadingAt: '2026-12-16T11:56:00.000Z',
    fiveHourLimitTokens: 500_000,
    fiveHourUsedTokens: 410_000,
    remainingFiveHourTokens: 90_000,
    fiveHourResetAt: '2026-12-16T14:00:00.000Z',
    fiveHourFullUntil: null,
    weeklyLimitTokens: 2_000_000,
    weeklyUsedTokens: 1_240_000,
    interactiveReserveTokens: 400_000,
    agentWeeklyLimitTokens: 1_600_000,
    remainingAgentWeeklyTokens: 360_000,
    allowedPaceTokens: 1_040_000,
    elapsedWeekShare: 0.6,
    paceBufferPercent: 5,
    paceStatus: 'awaiting-decision',
    activePaceDecision: null,
    paceDecisionActor: null,
    paceDecisionReason: null,
    paceDecidedAt: null,
    weekStartedAt: '2026-12-12T06:00:00.000Z',
    weeklyResetAt: '2026-12-19T06:00:00.000Z',
    weeklyFullUntil: null,
    runningStepsCount: 1,
    projectStepCount: 4,
    waitKind: 'human-approval',
    nextResetAt: null,
  },
  {
    provider: 'codex',
    billingChoice: 'subscription',
    quotaSource: 'token-estimate',
    lastReadingAt: null,
    fiveHourLimitTokens: 300_000,
    fiveHourUsedTokens: 300_000,
    remainingFiveHourTokens: 0,
    fiveHourResetAt: '2026-12-16T15:00:00.000Z',
    fiveHourFullUntil: '2026-12-16T15:00:00.000Z',
    weeklyLimitTokens: 1_500_000,
    weeklyUsedTokens: 640_000,
    interactiveReserveTokens: 300_000,
    agentWeeklyLimitTokens: 1_200_000,
    remainingAgentWeeklyTokens: 560_000,
    allowedPaceTokens: 780_000,
    elapsedWeekShare: 0.6,
    paceBufferPercent: 5,
    paceStatus: 'within-pace',
    activePaceDecision: null,
    paceDecisionActor: null,
    paceDecisionReason: null,
    paceDecidedAt: null,
    weekStartedAt: '2026-12-12T06:00:00.000Z',
    weeklyResetAt: '2026-12-19T06:00:00.000Z',
    weeklyFullUntil: null,
    runningStepsCount: 0,
    projectStepCount: 2,
    waitKind: 'timed-wait',
    nextResetAt: '2026-12-16T15:00:00.000Z',
  },
];

const fixtureBlockedReservations: readonly DashboardBlockedReservation[] = [
  {
    id: 'budget-event-108',
    source: 'budget',
    waitKind: 'human-approval',
    jiraKey: 'ALPHA-108',
    run: 1,
    projectKey: 'ALPHA',
    stepNumber: 5,
    step: 'implement',
    accountId: 'task:ALPHA-108',
    provider: 'claude-code',
    billingMode: 'subscription',
    reasonCode: 'task-approval-required',
    summary: 'Task ceiling reached ($15.00). Step reservation requires +$2.00 human budget approval.',
    requestedMicros: 3_500_000,
    requiredIncreaseMicros: 2_000_000,
    committedMicros: 15_000_000,
    ceilingMicros: 15_000_000,
    estimatedTokens: null,
    retryAfter: null,
    occurredAt: '2026-12-16T11:20:00.000Z',
    taskHref: '/dashboard/tasks/ALPHA-108/1',
    pendingDecisionHref: '/dashboard/tasks/ALPHA-108/1',
    pendingDecisionLabel: 'Open pending decision',
  },
  {
    id: 'cap-step-beta-42',
    source: 'provider-capacity',
    waitKind: 'timed-wait',
    jiraKey: 'BETA-42',
    run: 2,
    projectKey: 'BETA',
    stepNumber: 7,
    step: 'independent-review',
    accountId: null,
    provider: 'codex',
    billingMode: 'subscription',
    reasonCode: 'five-hour-window-full',
    summary: 'Codex 5-hour estimated token window is full. Work waits automatically until reset — no human approval needed.',
    requestedMicros: null,
    requiredIncreaseMicros: null,
    committedMicros: null,
    ceilingMicros: null,
    estimatedTokens: 65_000,
    retryAfter: '2026-12-16T15:00:00.000Z',
    occurredAt: '2026-12-16T11:35:00.000Z',
    taskHref: '/dashboard/tasks/BETA-42/2',
    pendingDecisionHref: null,
    pendingDecisionLabel: null,
  },
  {
    id: 'cap-step-alpha-101',
    source: 'provider-capacity',
    waitKind: 'human-approval',
    jiraKey: 'ALPHA-101',
    run: 1,
    projectKey: 'ALPHA',
    stepNumber: 4,
    step: 'plan',
    accountId: null,
    provider: 'claude-code',
    billingMode: 'subscription',
    reasonCode: 'weekly-pace-exceeded',
    summary: 'Claude Code weekly spend exceeded elapsed-week pace (1.24M / 1.04M allowed). Choose one of four pace actions.',
    requestedMicros: null,
    requiredIncreaseMicros: null,
    committedMicros: null,
    ceilingMicros: null,
    estimatedTokens: 90_000,
    retryAfter: null,
    occurredAt: '2026-12-16T11:42:00.000Z',
    taskHref: '/dashboard/tasks/ALPHA-101/1',
    pendingDecisionHref: '#pace-decision-claude-code',
    pendingDecisionLabel: 'Open pace decision',
  },
];

const fixturePendingDecisions: readonly DashboardBudgetPendingDecision[] = [
  {
    id: 'budget-approval:ALPHA-108:1',
    kind: 'budget-approval',
    title: 'Task budget increase for ALPHA-108',
    projectKey: 'ALPHA',
    jiraKey: 'ALPHA-108',
    run: 1,
    provider: 'claude-code',
    reason: 'Step 5 (implement) requires +$2.00 above the $15.00 Task ceiling.',
    requestedAt: '2026-12-16T11:20:00.000Z',
    waitingMs: 40 * 60 * 1000,
    href: '/dashboard/tasks/ALPHA-108/1',
    actionLabel: 'Open pending decision',
  },
  {
    id: 'pace-decision:claude-code',
    kind: 'pace-decision',
    title: 'Weekly pace decision for claude-code',
    projectKey: null,
    jiraKey: null,
    run: null,
    provider: 'claude-code',
    reason: 'Weekly usage (1.24M tokens) is ahead of elapsed-week pace allowance (1.04M tokens).',
    requestedAt: '2026-12-16T11:42:00.000Z',
    waitingMs: 18 * 60 * 1000,
    href: '#pace-decision-claude-code',
    actionLabel: 'Decide weekly pace',
  },
  {
    id: 'task-gate:BETA-42:2:pr-approval',
    kind: 'task-gate',
    title: 'Reviewed PR #73 for BETA-42',
    projectKey: 'BETA',
    jiraKey: 'BETA-42',
    run: 2,
    provider: null,
    reason: 'Reviewed PR #73 passed CI and independent review and awaits human approval.',
    requestedAt: '2026-12-16T09:00:00.000Z',
    waitingMs: 3 * 60 * 60 * 1000,
    href: '/dashboard/tasks/BETA-42/2',
    actionLabel: 'Open pending decision',
  },
];

const fixtureNotifications: readonly DashboardCapacityNotification[] = [
  {
    notificationId: 'notif-pace-1',
    provider: 'claude-code',
    eventType: 'weekly-pace-exceeded',
    billingChoice: 'subscription',
    reason: 'Weekly usage exceeded allowed pace; new starts paused pending operator decision.',
    resetAt: '2026-12-19T06:00:00.000Z',
    fallbackProvider: null,
    createdAt: '2026-12-16T11:42:00.000Z',
  },
  {
    notificationId: 'notif-wait-2',
    provider: 'codex',
    eventType: 'waiting-for-reset',
    billingChoice: 'subscription',
    reason: 'Five-hour estimated token window reached; waiting automatically until window reset.',
    resetAt: '2026-12-16T15:00:00.000Z',
    fallbackProvider: null,
    createdAt: '2026-12-16T11:35:00.000Z',
  },
];

const fixtureDailyByProject: Record<string, { total: number; sub: number; api: number }> = {
  ALPHA: { total: 24_800_000, sub: 19_200_000, api: 5_600_000 },
  BETA: { total: 11_400_000, sub: 11_400_000, api: 0 },
};

export function fixtureBudgetsQuotas(
  mode: 'budgets' | 'empty' | 'stale' = 'budgets',
  project?: string,
): DashboardBudgetsQuotas {
  const generatedAt = mode === 'stale' ? '2026-12-16T11:40:00.000Z' : fixtureNow;
  if (mode === 'empty') {
    return {
      generatedAt,
      staleThresholdMs: BUDGETS_STALE_THRESHOLD_MS,
      periodMonth: '2026-12',
      dayUtc: '2026-12-16',
      selectedProject: project ?? null,
      projects: [],
      spendSummary: {
        dailySpendMicros: 0,
        dailySubscriptionMicros: 0,
        dailyApiMicros: 0,
        monthlySpendMicros: 0,
        monthlySubscriptionMicros: 0,
        monthlyApiMicros: 0,
        activeReservedMicros: 0,
        remainingProjectMicros: null,
        remainingGlobalMicros: null,
        newTasksAllowed: true,
      },
      budgetAccounts: [],
      providerQuotas: [],
      blockedReservations: [],
      pendingDecisions: [],
      recentNotifications: [],
    };
  }

  const selectedProject = project ?? null;
  const accounts = selectedProject
    ? fixtureAccounts.filter((item) => item.scope === 'global' || item.projectKey === selectedProject)
    : [...fixtureAccounts];
  const blocked = selectedProject
    ? fixtureBlockedReservations.filter((item) => item.projectKey === selectedProject)
    : [...fixtureBlockedReservations];
  const decisions = selectedProject
    ? fixturePendingDecisions.filter((item) => item.projectKey === null || item.projectKey === selectedProject)
    : [...fixturePendingDecisions];

  const globalAccount = accounts.find((item) => item.scope === 'global') ?? null;
  const projectAccounts = accounts.filter((item) => item.scope === 'project');
  const daily = selectedProject
    ? (fixtureDailyByProject[selectedProject] ?? { total: 0, sub: 0, api: 0 })
    : {
        total: fixtureDailyByProject.ALPHA.total + fixtureDailyByProject.BETA.total,
        sub: fixtureDailyByProject.ALPHA.sub + fixtureDailyByProject.BETA.sub,
        api: fixtureDailyByProject.ALPHA.api + fixtureDailyByProject.BETA.api,
      };
  const monthlySpendMicros = selectedProject
    ? projectAccounts.reduce((sum, item) => sum + item.spentMicros, 0)
    : (globalAccount?.spentMicros ?? projectAccounts.reduce((sum, item) => sum + item.spentMicros, 0));
  const monthlySubscriptionMicros = selectedProject
    ? projectAccounts.reduce((sum, item) => sum + item.subscriptionSpentMicros, 0)
    : (globalAccount?.subscriptionSpentMicros ?? projectAccounts.reduce((sum, item) => sum + item.subscriptionSpentMicros, 0));
  const monthlyApiMicros = selectedProject
    ? projectAccounts.reduce((sum, item) => sum + item.apiSpentMicros, 0)
    : (globalAccount?.apiSpentMicros ?? projectAccounts.reduce((sum, item) => sum + item.apiSpentMicros, 0));
  const activeReservedMicros = selectedProject
    ? projectAccounts.reduce((sum, item) => sum + item.reservedMicros, 0)
    : (globalAccount?.reservedMicros ?? projectAccounts.reduce((sum, item) => sum + item.reservedMicros, 0));
  const remainingProjectMicros = projectAccounts.length > 0
    ? projectAccounts.reduce((sum, item) => sum + item.remainingMicros, 0)
    : null;
  const remainingGlobalMicros = globalAccount ? globalAccount.remainingMicros : null;
  const newTasksAllowed = (globalAccount?.newTasksAllowed ?? true)
    && projectAccounts.every((item) => item.newTasksAllowed);

  const providers = fixtureProviders.map((provider) => ({
    ...provider,
    projectStepCount: selectedProject
      ? (selectedProject === 'ALPHA' ? (provider.provider === 'claude-code' ? 3 : 1) : (provider.provider === 'claude-code' ? 1 : 1))
      : provider.projectStepCount,
  }));

  return {
    generatedAt,
    staleThresholdMs: BUDGETS_STALE_THRESHOLD_MS,
    periodMonth: '2026-12',
    dayUtc: '2026-12-16',
    selectedProject,
    projects: ['ALPHA', 'BETA'],
    spendSummary: {
      dailySpendMicros: daily.total,
      dailySubscriptionMicros: daily.sub,
      dailyApiMicros: daily.api,
      monthlySpendMicros,
      monthlySubscriptionMicros,
      monthlyApiMicros,
      activeReservedMicros,
      remainingProjectMicros,
      remainingGlobalMicros,
      newTasksAllowed,
    },
    budgetAccounts: accounts,
    providerQuotas: providers,
    blockedReservations: blocked,
    pendingDecisions: decisions,
    recentNotifications: [...fixtureNotifications],
  };
}
