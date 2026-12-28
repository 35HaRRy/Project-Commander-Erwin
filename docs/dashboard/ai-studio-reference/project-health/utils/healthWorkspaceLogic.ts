import type {
  CanonicalTaskStatus,
  DeliveryRunRecord,
  HealthScopeMetrics,
  HealthTaskPreview,
  StalledWorkflow,
  WaitingDecision,
} from '../types/health';
import type {
  DrawerSubTab,
  RunsSortKey,
  RunsSubTab,
  WorkspacePreferences,
} from '../types/healthWorkspace';
import type { PaletteId, ThemeMode } from '../types/theme';
import { ACTIVE_WIP_STATUSES } from '../data/healthData';

const VALID_THEMES: ThemeMode[] = ['dark', 'light'];
const VALID_PALETTES: PaletteId[] = ['ocean', 'emerald', 'indigo', 'amber'];

export function normalizePreferences(
  raw: Partial<Record<'themeMode' | 'palette', unknown>> | null | undefined
): WorkspacePreferences {
  const themeMode: ThemeMode =
    raw && typeof raw.themeMode === 'string' && VALID_THEMES.includes(raw.themeMode as ThemeMode)
      ? (raw.themeMode as ThemeMode)
      : 'dark';
  const palette: PaletteId =
    raw && typeof raw.palette === 'string' && VALID_PALETTES.includes(raw.palette as PaletteId)
      ? (raw.palette as PaletteId)
      : 'ocean';
  return { themeMode, palette };
}

export function filterRunsBySubTab(
  runs: DeliveryRunRecord[],
  subTab: RunsSubTab
): DeliveryRunRecord[] {
  switch (subTab) {
    case 'wip':
      return runs.filter((r) => ACTIVE_WIP_STATUSES.includes(r.status));
    case 'attention':
      return runs.filter(
        (r) => r.status === 'Blocked' || r.status === 'Failed' || r.status === 'Awaiting Human'
      );
    case 'completed':
      return runs.filter((r) => r.outcome === 'Merged' || r.outcome === 'Failed');
    case 'all':
    default:
      return runs;
  }
}

export function filterRunsByStatus(
  runs: DeliveryRunRecord[],
  statusFilter: CanonicalTaskStatus | 'ALL'
): DeliveryRunRecord[] {
  if (statusFilter === 'ALL') return runs;
  return runs.filter((r) => r.status === statusFilter);
}

export function filterRunsByQuery(
  runs: DeliveryRunRecord[],
  query: string
): DeliveryRunRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return runs;
  return runs.filter((r) => {
    const hay = [
      r.jiraKey,
      `run ${r.run}`,
      r.projectKey,
      r.status,
      r.currentStep,
      r.outcome,
      r.prNumber ? `#${r.prNumber}` : '',
      r.prTitle ?? '',
      r.firstPassCiLabel,
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function sortDeliveryRuns(
  runs: DeliveryRunRecord[],
  sortKey: RunsSortKey
): DeliveryRunRecord[] {
  const copy = [...runs];
  switch (sortKey) {
    case 'jiraKey':
      return copy.sort((a, b) => a.jiraKey.localeCompare(b.jiraKey));
    case 'escalations':
      return copy.sort(
        (a, b) => b.escalations - a.escalations || b.updatedAt.localeCompare(a.updatedAt)
      );
    case 'status':
      return copy.sort(
        (a, b) => a.status.localeCompare(b.status) || a.jiraKey.localeCompare(b.jiraKey)
      );
    case 'updated':
    default:
      return copy.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

export function computeRunsSubTabCounts(runs: DeliveryRunRecord[]): Record<RunsSubTab, number> {
  return {
    all: runs.length,
    wip: filterRunsBySubTab(runs, 'wip').length,
    attention: filterRunsBySubTab(runs, 'attention').length,
    completed: filterRunsBySubTab(runs, 'completed').length,
  };
}

export function computeAttentionSummary(
  decisions: WaitingDecision[],
  stalls: StalledWorkflow[]
): { total: number; decisionsCount: number; overdueCount: number; stallsCount: number } {
  return {
    total: decisions.length + stalls.length,
    decisionsCount: decisions.length,
    overdueCount: decisions.filter((d) => d.isOverdue).length,
    stallsCount: stalls.length,
  };
}

export function computeHealthPulseVerdict(metrics: HealthScopeMetrics): {
  tone: 'danger' | 'warning' | 'success';
  headline: string;
  detail: string;
} {
  if (metrics.overdueDecisionsCount > 0 && metrics.stalledCount > 0) {
    return {
      tone: 'danger',
      headline: `${metrics.overdueDecisionsCount + metrics.stalledCount} urgent items need review`,
      detail: `${metrics.overdueDecisionsCount} overdue decision and ${metrics.stalledCount} stalled workflow are blocking smooth delivery.`,
    };
  }
  if (metrics.overdueDecisionsCount > 0) {
    return {
      tone: 'danger',
      headline: `${metrics.overdueDecisionsCount} overdue human decision`,
      detail: 'All active orchestration workflows are healthy, while one approval has passed the 24h threshold.',
    };
  }
  if (metrics.stalledCount > 0) {
    return {
      tone: 'warning',
      headline: `${metrics.stalledCount} stalled workflow detected`,
      detail: 'All pending decisions remain within SLA. Inspect the delayed heartbeat incident to unblock implementation.',
    };
  }
  return {
    tone: 'success',
    headline: 'Delivery flow is healthy',
    detail: 'No overdue decisions or stalled workflows are reported in the active project scope.',
  };
}

export function getAvailableDrawerTabs(task: HealthTaskPreview): DrawerSubTab[] {
  const tabs: DrawerSubTab[] = ['overview'];
  if (task.decision) tabs.push('decision');
  if (task.stall) tabs.push('incident');
  if (task.delivery) tabs.push('delivery');
  return tabs;
}

export function getDefaultDrawerTab(task: HealthTaskPreview): DrawerSubTab {
  if (task.source === 'decision' && task.decision) return 'decision';
  if (task.source === 'stall' && task.stall) return 'incident';
  if (task.source === 'delivery' && task.delivery) return 'delivery';
  return 'overview';
}
