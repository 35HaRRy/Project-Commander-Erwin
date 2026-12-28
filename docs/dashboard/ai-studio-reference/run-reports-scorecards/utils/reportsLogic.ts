import type {
  ProjectFilter,
  RunReport,
} from '../types/reports';
import { RUN_REPORTS } from '../data/reportsData';

export function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export function filterRunsByProject(filter: ProjectFilter): RunReport[] {
  const list =
    filter === 'ALL'
      ? RUN_REPORTS
      : RUN_REPORTS.filter((run) => run.projectKey === filter);
  return [...list].sort((a, b) => b.cost - a.cost);
}

export function resolveSelectedRunKey(
  visibleRuns: RunReport[],
  currentKey: string | null
): string | null {
  if (visibleRuns.length === 0) return null;
  const stillPresent = visibleRuns.some((run) => run.runKey === currentKey);
  return stillPresent ? currentKey : visibleRuns[0].runKey;
}

export function getRoutingSettingsRoute(projectFilter: ProjectFilter): string {
  if (projectFilter === 'ALL') {
    return '/dashboard/settings/agents';
  }
  return `/dashboard/settings/agents?project=${projectFilter}`;
}

export interface TimeSplitPercentages {
  agentPct: number;
  humanPct: number;
  otherPct: number;
  otherLabel: string;
}

export function computeTimeSplit(run: RunReport): TimeSplitPercentages {
  const total = Math.max(1, run.leadTimeMs);
  const agentPct = Math.max(0, Math.min(100, (run.agentWorkingTimeMs / total) * 100));
  const humanPct = Math.max(0, Math.min(100 - agentPct, (run.humanWaitingTimeMs / total) * 100));
  const otherMs = Math.max(0, run.leadTimeMs - run.agentWorkingTimeMs - run.humanWaitingTimeMs);
  const otherPct = Math.max(0, 100 - agentPct - humanPct);

  const totalMins = Math.round(otherMs / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  const otherLabel =
    hours > 0 ? (mins > 0 ? `${hours}h ${mins}m` : `${hours}h`) : `${mins}m`;

  return {
    agentPct: Math.round(agentPct * 10) / 10,
    humanPct: Math.round(humanPct * 10) / 10,
    otherPct: Math.round(otherPct * 10) / 10,
    otherLabel,
  };
}

export function resolveCrossProjectTrace(
  currentFilter: ProjectFilter,
  targetRunKey: string
): {
  nextFilter: ProjectFilter;
  nextRunKey: string;
  didResetFilter: boolean;
} {
  const target = RUN_REPORTS.find((r) => r.runKey === targetRunKey);
  if (!target) {
    return {
      nextFilter: currentFilter,
      nextRunKey: targetRunKey,
      didResetFilter: false,
    };
  }
  const outOfScope = currentFilter !== 'ALL' && target.projectKey !== currentFilter;
  return {
    nextFilter: outOfScope ? 'ALL' : currentFilter,
    nextRunKey: target.runKey,
    didResetFilter: outOfScope,
  };
}

export function formatStepTokens(tokensMeasured: boolean, tokensLabel: string): string {
  return tokensMeasured ? tokensLabel : '—';
}
