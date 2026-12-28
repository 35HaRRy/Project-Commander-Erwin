import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type {
  PreviewState,
  ProjectFilter,
  RoutingPreviewModalTarget,
  RunReport,
} from './types/reports';
import type {
  InspectorSubTab,
  PaletteId,
  RunsSubTab,
  ScorecardSubTab,
  StudioView,
  ThemeMode,
} from './types/theme';
import {
  MODEL_USAGE_BY_FILTER,
  REPORTS_SNAPSHOT_META,
  ROLE_USAGE_BY_FILTER,
  ROUTING_PROPOSAL_2026_11,
  SCORECARD_ROWS_2026_11,
  SUMMARY_BY_FILTER,
} from './data/reportsData';
import {
  filterRunsByProject,
  formatUsd,
  getRoutingSettingsRoute,
  resolveCrossProjectTrace,
} from './utils/reportsLogic';
import { OutcomeNotice } from './components/OutcomeNotice';
import { StateView } from './components/StateView';
import {
  RoutingPreviewModal,
  RunTaskDetailModal,
} from './components/reports/ReportsModals';
import { StudioShell } from './components/studio/StudioShell';
import { OverviewView } from './components/studio/OverviewView';
import { RunsView } from './components/studio/RunsView';
import { ScorecardView } from './components/studio/ScorecardView';
import { ProposalView } from './components/studio/ProposalView';
import { RunEvidenceDrawer } from './components/studio/RunEvidenceDrawer';

function readInitialTheme(): ThemeMode {
  try {
    return localStorage.getItem('pc-erwin-theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function readInitialPalette(): PaletteId {
  try {
    const val = localStorage.getItem('pc-erwin-palette');
    if (val === 'ocean' || val === 'emerald' || val === 'indigo' || val === 'amber') {
      return val;
    }
    return 'ocean';
  } catch {
    return 'ocean';
  }
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [palette, setPalette] = useState<PaletteId>(readInitialPalette);

  const [activeView, setActiveView] = useState<StudioView>('overview');
  const [runsSubTab, setRunsSubTab] = useState<RunsSubTab>('list');
  const [scorecardSubTab, setScorecardSubTab] = useState<ScorecardSubTab>('matrix');
  const [inspectorSubTab, setInspectorSubTab] = useState<InspectorSubTab>('summary');

  const [previewState, setPreviewState] = useState<PreviewState>('populated');
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>('ALL');
  const [scorecardMonth, setScorecardMonth] = useState<string>(
    REPORTS_SNAPSHOT_META.scorecardMonth
  );

  // Slide-over drawer only opens on user click so canvas stays calm & uncluttered
  const [drawerRunKey, setDrawerRunKey] = useState<string | null>(null);
  const [traceNotice, setTraceNotice] = useState<string | null>(null);
  const [navNotice, setNavNotice] = useState<string | null>(null);
  const [taskModalRun, setTaskModalRun] = useState<RunReport | null>(null);
  const [routingModal, setRoutingModal] = useState<RoutingPreviewModalTarget | null>(null);

  // Sync theme & palette to <html> and persist in localStorage
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem('pc-erwin-theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-palette', palette);
    try {
      localStorage.setItem('pc-erwin-palette', palette);
    } catch {
      // ignore storage errors
    }
  }, [palette]);

  const visibleRuns = useMemo(
    () => filterRunsByProject(projectFilter),
    [projectFilter]
  );

  const drawerRun = useMemo(
    () =>
      drawerRunKey
        ? visibleRuns.find((r) => r.runKey === drawerRunKey) ?? null
        : null,
    [visibleRuns, drawerRunKey]
  );

  const summary = SUMMARY_BY_FILTER[projectFilter];
  const roleUsage = ROLE_USAGE_BY_FILTER[projectFilter];
  const modelUsage = MODEL_USAGE_BY_FILTER[projectFilter];

  const handleProjectFilterChange = useCallback((nextFilter: ProjectFilter) => {
    setProjectFilter(nextFilter);
    setTraceNotice(null);
    setDrawerRunKey((current) => {
      if (!current) return null;
      const nextRuns = filterRunsByProject(nextFilter);
      return nextRuns.some((r) => r.runKey === current) ? current : null;
    });
  }, []);

  const handleInspectRun = useCallback((runKey: string) => {
    setDrawerRunKey(runKey);
    setInspectorSubTab('summary');
    setTraceNotice(null);
  }, []);

  const handleTraceRun = useCallback(
    (runKey: string) => {
      const result = resolveCrossProjectTrace(projectFilter, runKey);
      setProjectFilter(result.nextFilter);
      setDrawerRunKey(result.nextRunKey);
      setInspectorSubTab('summary');
      if (result.didResetFilter) {
        setTraceNotice(
          `Project filter reset from ${projectFilter} to All to inspect ${result.nextRunKey}.`
        );
      } else {
        setTraceNotice(null);
      }
    },
    [projectFilter]
  );

  const handleNavigateView = useCallback((view: StudioView, compareTab?: boolean) => {
    setActiveView(view);
    if (view === 'scorecard' && compareTab) {
      setScorecardSubTab('compare');
    }
    setNavNotice(null);
  }, []);

  const handleRefresh = useCallback(() => {
    setPreviewState('populated');
    setTraceNotice(null);
    setNavNotice(null);
  }, []);

  const handleResetAll = useCallback(() => {
    setPreviewState('populated');
    setProjectFilter('ALL');
    setScorecardMonth(REPORTS_SNAPSHOT_META.scorecardMonth);
    setDrawerRunKey(null);
    setTraceNotice(null);
    setNavNotice(null);
    setActiveView('overview');
    setRunsSubTab('list');
    setScorecardSubTab('matrix');
    setInspectorSubTab('summary');
    setTaskModalRun(null);
    setRoutingModal(null);
  }, []);

  const handleOpenProposalPr = useCallback(() => {
    setRoutingModal({
      kind: 'pr',
      title: ROUTING_PROPOSAL_2026_11.prTitle,
      routeOrUrl: ROUTING_PROPOSAL_2026_11.prUrl,
      externalUrl: ROUTING_PROPOSAL_2026_11.prUrl,
      projectFilter,
    });
  }, [projectFilter]);

  const handleOpenRoutingSettings = useCallback(() => {
    const route = getRoutingSettingsRoute(projectFilter);
    setRoutingModal({
      kind: 'settings',
      title: 'Agents & Subscriptions — Routing settings',
      routeOrUrl: route,
      projectFilter,
    });
  }, [projectFilter]);

  const hasCustomState =
    previewState !== 'populated' ||
    projectFilter !== 'ALL' ||
    traceNotice !== null ||
    navNotice !== null;

  const isDataVisible = previewState === 'populated' || previewState === 'stale';
  const headerMetaLabel = `${summary.runsCount} runs · ${formatUsd(summary.totalCost)}`;

  return (
    <StudioShell
      activeView={activeView}
      onViewChange={(v) => {
        setActiveView(v);
        setNavNotice(null);
      }}
      projectFilter={projectFilter}
      onProjectFilterChange={handleProjectFilterChange}
      scorecardMonth={scorecardMonth}
      onScorecardMonthChange={setScorecardMonth}
      previewState={previewState}
      onPreviewStateChange={(next) => {
        setPreviewState(next);
        setNavNotice(null);
      }}
      theme={theme}
      onThemeChange={setTheme}
      palette={palette}
      onPaletteChange={setPalette}
      onRefresh={handleRefresh}
      onResetAll={handleResetAll}
      hasCustomState={hasCustomState}
      headerMetaLabel={headerMetaLabel}
      onOtherNavClick={(label) =>
        setNavNotice(
          `${label} is outside this focused prototype. Use the Reports & Scorecards sections to inspect Run reports, role scorecards, and PR #204.`
        )
      }
    >
      <div className="space-y-5">
        {/* Notices */}
        {navNotice ? (
          <OutcomeNotice
            tone="accent"
            title="Prototype scope"
            body={navNotice}
            action={
              <button
                type="button"
                onClick={() => setNavNotice(null)}
                aria-label="Dismiss notice"
                className="rounded-[var(--radius-sm)] border border-[var(--accent-line)] p-1 text-[var(--accent-text)] hover:opacity-80"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            }
          />
        ) : null}

        {previewState === 'stale' ? (
          <OutcomeNotice
            tone="warning"
            title="Run reports snapshot may be stale"
            body={`The latest reporting snapshot is older than the freshness threshold. Refresh to load current Run statistics and role scorecards. Snapshot timestamp: ${REPORTS_SNAPSHOT_META.staleSnapshotTimestamp}.`}
            action={
              <button
                type="button"
                onClick={handleRefresh}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--warning-line)] bg-[var(--panel)] px-3 py-1.5 text-[12px] font-medium text-[var(--warning-text)] transition hover:opacity-90 whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Refresh
              </button>
            }
          />
        ) : null}

        {traceNotice ? (
          <OutcomeNotice
            tone="accent"
            title="Project filter updated"
            body={traceNotice}
            action={
              <button
                type="button"
                onClick={() => setTraceNotice(null)}
                aria-label="Dismiss trace notice"
                className="rounded-[var(--radius-sm)] border border-[var(--accent-line)] p-1 text-[var(--accent-text)] hover:opacity-80"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            }
          />
        ) : null}

        {/* State Views */}
        {previewState === 'loading' ? (
          <StateView
            variant="loading"
            title="Loading run reports and role scorecards"
            body="Waiting for Fastify Task statistics, PR evidence, usage, and monthly role scorecards."
          />
        ) : previewState === 'empty' ? (
          <StateView
            variant="empty"
            title="No run reports or role scorecards yet"
            body="Completed Runs and generated monthly role scorecards will appear here for the selected project."
            action={
              projectFilter !== 'ALL' ? (
                <button
                  type="button"
                  onClick={() => handleProjectFilterChange('ALL')}
                  className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-[var(--accent-contrast)] transition hover:bg-[var(--accent-fill-hover)]"
                >
                  Show all projects
                </button>
              ) : undefined
            }
          />
        ) : previewState === 'error' ? (
          <StateView
            variant="error"
            title="Run reports unavailable"
            body="The Fastify reporting API could not be reached. Retry after the local stack is healthy."
            onRetry={handleRefresh}
            retryLabel="Retry"
          />
        ) : null}

        {/* Active Focused View (Progressive Disclosure — one clean view at a time) */}
        {isDataVisible ? (
          <>
            {activeView === 'overview' ? (
              <OverviewView
                summary={summary}
                runs={visibleRuns}
                proposal={ROUTING_PROPOSAL_2026_11}
                onInspectRun={handleInspectRun}
                onNavigateView={handleNavigateView}
              />
            ) : null}

            {activeView === 'runs' ? (
              <RunsView
                subTab={runsSubTab}
                onSubTabChange={setRunsSubTab}
                runs={visibleRuns}
                roleUsage={roleUsage}
                modelUsage={modelUsage}
                totalCost={summary.totalCost}
                selectedRunKey={drawerRunKey}
                onInspectRun={handleInspectRun}
              />
            ) : null}

            {activeView === 'scorecard' ? (
              <ScorecardView
                subTab={scorecardSubTab}
                onSubTabChange={setScorecardSubTab}
                rows={SCORECARD_ROWS_2026_11}
                selectedRunKey={drawerRunKey}
                onTraceRun={handleTraceRun}
                onOpenProposal={() => handleNavigateView('proposal')}
              />
            ) : null}

            {activeView === 'proposal' ? (
              <ProposalView
                proposal={ROUTING_PROPOSAL_2026_11}
                projectFilter={projectFilter}
                onOpenProposalPr={handleOpenProposalPr}
                onOpenRoutingSettings={handleOpenRoutingSettings}
              />
            ) : null}
          </>
        ) : null}
      </div>

      {/* Slide-Over Run & PR Evidence Drawer */}
      <RunEvidenceDrawer
        run={drawerRun}
        subTab={inspectorSubTab}
        onSubTabChange={setInspectorSubTab}
        onClose={() => setDrawerRunKey(null)}
        onOpenTaskDetail={setTaskModalRun}
      />

      {/* Local Route Preview Modals */}
      <RunTaskDetailModal
        run={taskModalRun}
        onClose={() => setTaskModalRun(null)}
      />
      <RoutingPreviewModal
        target={routingModal}
        proposal={ROUTING_PROPOSAL_2026_11}
        onClose={() => setRoutingModal(null)}
      />
    </StudioShell>
  );
}

export default App;
