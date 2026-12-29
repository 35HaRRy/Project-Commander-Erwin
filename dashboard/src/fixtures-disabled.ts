import type { DashboardAgentsSettingsSnapshot } from '../../src/dashboard-agents-contract';
import type { DashboardBudgetsQuotas } from '../../src/dashboard-budgets-contract';
import type { DashboardProjectHealth } from '../../src/dashboard-health-contract';
import type {
  DashboardReportsFixtureMode,
  DashboardReportsPayload,
} from '../../src/dashboard-reports-contract';
import type { DashboardQueue, DashboardTaskDetail } from '../../src/dashboard-ui-contract';
import type { DecisionOutcome } from './api';
import type { NavItem } from './components';

export const FIXTURES_ENABLED = false;
export const FIXTURE_PREVIEW_ACTOR = '';
export const FIXTURE_PACE_PREVIEW_TITLE = '';
export const fixtureNow = '';

export const readFixtureSelector: (query: URLSearchParams) => string | null = () => null;

export function withFixtureQuery(query: URLSearchParams, path: string): string {
  const next = new URLSearchParams(query);
  next.delete('fixture');
  const suffix = next.toString() ? `?${next.toString()}` : '';
  return `${path}${suffix}`;
}

export const fixtureStaleDecisionOutcome: () => DecisionOutcome | null = () => null;

export function baselineNavItems(): readonly NavItem[] {
  return [];
}

export function BaselineShowcasePage(): null {
  return null;
}

function disabled(): never {
  throw new Error('Dashboard fixtures are disabled in production builds.');
}

export const fixtureQueue: (mode: 'queue' | 'empty', projectKey?: string) => DashboardQueue = () => disabled();

export const fixtureTaskDetail: (jiraKey?: string, run?: number) => DashboardTaskDetail = () => disabled();

export const fixtureAgentsSettings: (
  mode: 'settings' | 'empty' | 'stale',
) => DashboardAgentsSettingsSnapshot = () => disabled();

export const fixtureProjectHealth: (
  mode: 'health' | 'empty' | 'stale',
  projectKey?: string,
) => DashboardProjectHealth = () => disabled();

export const fixtureBudgetsQuotas: (
  mode: 'budgets' | 'empty' | 'stale',
  projectKey?: string,
) => DashboardBudgetsQuotas = () => disabled();

export const fixtureRunReportsScorecards: (
  mode: DashboardReportsFixtureMode,
  projectKey?: string,
  month?: string,
) => DashboardReportsPayload = () => disabled();
