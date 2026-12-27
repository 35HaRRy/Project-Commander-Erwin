import type {
  BlockedReservation,
  BudgetAccount,
  PaceDecisionRecord,
  PendingDecision,
  ProjectFilter,
  SpendSummary,
} from '../types/budgets';
import {
  BLOCKED_RESERVATIONS,
  BUDGET_ACCOUNTS,
  PENDING_DECISIONS,
  SPEND_SUMMARY_BY_FILTER,
} from '../data/budgetsData';

export function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export function getSpendSummaryForFilter(
  filter: ProjectFilter,
  paceDecision: PaceDecisionRecord | null
): SpendSummary {
  const base = SPEND_SUMMARY_BY_FILTER[filter];
  if (!paceDecision) {
    return base;
  }

  // Once the provider-wide claude-code pace decision is recorded, drop it from active approvals count
  const reducedApprovals = Math.max(0, base.approvalsCount - 1);
  return {
    ...base,
    approvalsCount: reducedApprovals,
  };
}

export function filterBlockedReservations(filter: ProjectFilter): BlockedReservation[] {
  if (filter === 'ALL') {
    return BLOCKED_RESERVATIONS;
  }
  return BLOCKED_RESERVATIONS.filter((item) => item.projectKey === filter);
}

export function filterPendingDecisions(filter: ProjectFilter): PendingDecision[] {
  if (filter === 'ALL') {
    return PENDING_DECISIONS;
  }
  return PENDING_DECISIONS.filter(
    (item) => item.projectMatch === 'PROVIDER_WIDE' || item.projectMatch === filter
  );
}

export function filterBudgetAccounts(filter: ProjectFilter): BudgetAccount[] {
  if (filter === 'ALL') {
    return BUDGET_ACCOUNTS;
  }
  return BUDGET_ACCOUNTS.filter(
    (acct) => acct.scope === 'global' || acct.projectKey === filter
  );
}

export function resolveSelectedReservationId(
  visibleReservations: BlockedReservation[],
  currentSelectedId: string | null
): string | null {
  if (visibleReservations.length === 0) {
    return null;
  }
  const stillVisible = visibleReservations.some((item) => item.id === currentSelectedId);
  return stillVisible ? currentSelectedId : visibleReservations[0].id;
}

export interface QuotaBarPercentages {
  usedPct: number;
  pacePct: number;
  agentCapPct: number;
  reservePct: number;
  isPastPace: boolean;
}

export function computeWeeklyBarGeometry(params: {
  usedTokens: number;
  paceAllowanceTokens: number;
  agentCapTokens: number;
  totalLimitTokens: number;
  interactiveReserveTokens: number;
}): QuotaBarPercentages {
  const total = Math.max(1, params.totalLimitTokens);
  const clamp = (value: number) => Math.max(0, Math.min(100, value));
  return {
    usedPct: clamp((params.usedTokens / total) * 100),
    pacePct: clamp((params.paceAllowanceTokens / total) * 100),
    agentCapPct: clamp((params.agentCapTokens / total) * 100),
    reservePct: clamp((params.interactiveReserveTokens / total) * 100),
    isPastPace: params.usedTokens > params.paceAllowanceTokens,
  };
}

export interface PaceValidationResult {
  valid: boolean;
  errorTitle?: string;
  errorMessage?: string;
}

export function validatePaceDecision(actor: string): PaceValidationResult {
  if (!actor.trim()) {
    return {
      valid: false,
      errorTitle: 'Decision incomplete',
      errorMessage: 'Supervisor actor is required.',
    };
  }
  return { valid: true };
}

export function filterReservationsByClass(
  reservations: BlockedReservation[],
  waitClass: 'all' | 'approval-required' | 'timed-wait'
): BlockedReservation[] {
  if (waitClass === 'all') {
    return reservations;
  }
  return reservations.filter((item) => item.classification === waitClass);
}

export function filterAccountsByScope(
  accounts: BudgetAccount[],
  scopeTab: 'all' | 'attention' | 'global' | 'project' | 'task'
): BudgetAccount[] {
  switch (scopeTab) {
    case 'attention':
      return accounts.filter(
        (acct) => acct.status === 'Exhausted' || acct.status === 'Buffer reached'
      );
    case 'global':
    case 'project':
    case 'task':
      return accounts.filter((acct) => acct.scope === scopeTab);
    case 'all':
    default:
      return accounts;
  }
}

