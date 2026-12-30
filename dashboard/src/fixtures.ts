import {
  fixtureAgentsSettings,
} from '../../src/dashboard-agents-contract';
import {
  fixtureBudgetsQuotas,
} from '../../src/dashboard-budgets-contract';
import {
  fixtureProjectHealth,
} from '../../src/dashboard-health-contract';
import {
  fixtureRunReportsScorecards,
} from '../../src/dashboard-reports-contract';
import {
  fixtureNow,
  fixtureQueue,
  fixtureQueueItems,
  fixtureTaskDetail,
} from '../../src/dashboard-ui-contract';
import type { DecisionOutcome } from './api';
import { BaselineShowcasePage } from './BaselineShowcasePage';
import type { NavItem } from './components';

export const FIXTURES_ENABLED = true;
export const FIXTURE_PREVIEW_ACTOR = 'supervisor@example.test';
export const FIXTURE_PACE_PREVIEW_TITLE = 'Weekly pace decision recorded (fixture preview)';

export function readFixtureSelector(query: URLSearchParams): string | null {
  return query.get('fixture');
}

export function withFixtureQuery(query: URLSearchParams, path: string): string {
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return `${path}${suffix}`;
}

export function fixtureStaleDecisionOutcome(): DecisionOutcome | null {
  return {
    status: 'stale',
    current: {
      actor: 'U123456',
      action: 'reject',
      reason: 'Already rejected in Slack',
      decidedAt: '2026-12-16T11:00:00.000Z',
    },
  };
}

export function baselineNavItems(): readonly NavItem[] {
  return [
    { id: 'queue', label: 'Human queue', href: '/dashboard/?fixture=queue', badge: fixtureQueueItems.length },
    { id: 'health', label: 'Project health', href: '/dashboard/health?fixture=health' },
    { id: 'budgets', label: 'Budgets & Quotas', href: '/dashboard/budgets?fixture=budgets' },
    { id: 'reports', label: 'Reports & Scorecards', href: '/dashboard/reports?fixture=reports' },
    { id: 'agents', label: 'Agents & Subscriptions', href: '/dashboard/settings/agents?fixture=settings' },
    { id: 'baseline', label: 'Design baseline', href: '/dashboard/baseline?fixture=baseline', active: true },
  ];
}

export {
  BaselineShowcasePage,
  fixtureAgentsSettings,
  fixtureBudgetsQuotas,
  fixtureNow,
  fixtureProjectHealth,
  fixtureQueue,
  fixtureRunReportsScorecards,
  fixtureTaskDetail,
};
