import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type {
  CanonicalTaskStatus,
  HealthPreviewState,
  HealthTaskPreview,
  ProjectFilter,
} from './types/health';
import type {
  AttentionSubTab,
  HealthViewId,
  ProjectsSubTab,
  RunsSortKey,
  RunsSubTab,
} from './types/healthWorkspace';
import type { PaletteId, ThemeMode } from './types/theme';
import {
  DELIVERY_RUNS,
  HEALTH_SNAPSHOT_META,
  PROJECTS,
  STALLED_WORKFLOWS,
  WAITING_DECISIONS,
} from './data/healthData';
import {
  buildTaskPreviewFromDecision,
  buildTaskPreviewFromDelivery,
  buildTaskPreviewFromStall,
  computeHealthMetrics,
  filterByProject,
} from './utils/healthLogic';
import {
  computeAttentionSummary,
  normalizePreferences,
} from './utils/healthWorkspaceLogic';
import { OutcomeNotice } from './components/OutcomeNotice';
import { StateView } from './components/StateView';
import { PulseShell } from './components/pulse/PulseShell';
import { PulseSummaryView } from './components/pulse/PulseSummaryView';
import { PulseAttentionView } from './components/pulse/PulseAttentionView';
import { PulseProjectsView } from './components/pulse/PulseProjectsView';
import { PulseRunsView } from './components/pulse/PulseRunsView';
import { PulseTaskDrawer } from './components/pulse/PulseTaskDrawer';

const PREFS_STORAGE_KEY = 'pc-erwin-health-prefs-v1';

function readInitialPrefs(): { themeMode: ThemeMode; palette: PaletteId } {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { themeMode: 'dark', palette: 'ocean' };
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return { themeMode: 'dark', palette: 'ocean' };
  }
}

export function App() {
  const initialPrefs = useMemo(() => readInitialPrefs(), []);
  const [themeMode, setThemeMode] = useState<ThemeMode>(initialPrefs.themeMode);
  const [palette, setPalette] = useState<PaletteId>(initialPrefs.palette);

  const [activeView, setActiveView] = useState<HealthViewId>('summary');
  const [attentionSubTab, setAttentionSubTab] = useState<AttentionSubTab>('all');
  const [projectsSubTab, setProjectsSubTab] = useState<ProjectsSubTab>('cards');
  const [runsSubTab, setRunsSubTab] = useState<RunsSubTab>('all');
  const [runsStatusFilter, setRunsStatusFilter] = useState<CanonicalTaskStatus | 'ALL'>('ALL');
  const [runsSearchQuery, setRunsSearchQuery] = useState('');
  const [runsSortKey, setRunsSortKey] = useState<RunsSortKey>('updated');

  const [previewState, setPreviewState] = useState<HealthPreviewState>('populated');
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>('ALL');
  const [activeTask, setActiveTask] = useState<HealthTaskPreview | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [navNotice, setNavNotice] = useState<string | null>(null);

  // Sync dual-theme & accent palette onto <html> and localStorage
  useEffect(() => {
    const root = document.documentElement;
    if (themeMode === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    root.setAttribute('data-palette', palette);
    try {
      window.localStorage.setItem(
        PREFS_STORAGE_KEY,
        JSON.stringify({ themeMode, palette })
      );
    } catch {
      // Ignore storage write errors in restricted contexts
    }
  }, [themeMode, palette]);

  const metrics = useMemo(() => computeHealthMetrics(projectFilter), [projectFilter]);
  const decisions = useMemo(
    () => filterByProject(WAITING_DECISIONS, projectFilter),
    [projectFilter]
  );
  const stalls = useMemo(
    () => filterByProject(STALLED_WORKFLOWS, projectFilter),
    [projectFilter]
  );
  const runs = useMemo(
    () => filterByProject(DELIVERY_RUNS, projectFilter),
    [projectFilter]
  );
  const attentionSummary = useMemo(
    () => computeAttentionSummary(decisions, stalls),
    [decisions, stalls]
  );

  const handleRefresh = useCallback(() => {
    setPreviewState('populated');
    setRefreshNotice(`Snapshot updated ${HEALTH_SNAPSHOT_META.fixedClock}`);
    setNavNotice(null);
  }, []);

  const handleReset = useCallback(() => {
    setPreviewState('populated');
    setProjectFilter('ALL');
    setActiveView('summary');
    setAttentionSubTab('all');
    setProjectsSubTab('cards');
    setRunsSubTab('all');
    setRunsStatusFilter('ALL');
    setRunsSearchQuery('');
    setRunsSortKey('updated');
    setActiveTask(null);
    setRefreshNotice(null);
    setNavNotice(null);
  }, []);

  const hasCustomState =
    previewState !== 'populated' ||
    projectFilter !== 'ALL' ||
    refreshNotice !== null ||
    navNotice !== null ||
    runsStatusFilter !== 'ALL' ||
    runsSearchQuery !== '';

  const isDataVisible = previewState === 'populated' || previewState === 'stale';

  const handleJumpToAttention = useCallback((subTab: AttentionSubTab) => {
    setAttentionSubTab(subTab);
    setActiveView('attention');
  }, []);

  const handleJumpToRunsByStatus = useCallback((status: CanonicalTaskStatus | 'ALL') => {
    setRunsSubTab('all');
    setRunsStatusFilter(status);
    setRunsSearchQuery('');
    setActiveView('runs');
  }, []);

  return (
    <PulseShell
      activeView={activeView}
      onViewChange={setActiveView}
      attentionCount={attentionSummary.total}
      overdueCount={attentionSummary.overdueCount}
      projectsCount={PROJECTS.length}
      runsCount={runs.length}
      projectFilter={projectFilter}
      onProjectFilterChange={(next) => {
        setProjectFilter(next);
        setRefreshNotice(null);
      }}
      previewState={previewState}
      onPreviewStateChange={(next) => {
        setPreviewState(next);
        if (next === 'stale') setRefreshNotice(null);
        setNavNotice(null);
      }}
      themeMode={themeMode}
      onThemeModeChange={setThemeMode}
      palette={palette}
      onPaletteChange={setPalette}
      onRefresh={handleRefresh}
      onReset={handleReset}
      hasCustomState={hasCustomState}
      onWorkspaceNavClick={(label) =>
        setNavNotice(
          `${label} is outside this single-screen prototype. Use Project health views to inspect waiting decisions, stalled workflows, projects, and delivery runs.`
        )
      }
    >
      <div className="space-y-5">
        {/* Navigation Scope Notice */}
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
                className="rounded-[var(--radius-sm)] border border-[var(--accent-line)] bg-[var(--panel)] p-1 text-[var(--accent-text)] hover:opacity-80"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            }
          />
        ) : null}

        {/* Refresh Confirmation Notice */}
        {refreshNotice && previewState === 'populated' ? (
          <OutcomeNotice
            tone="success"
            title={refreshNotice}
            body="Project health metrics, waiting decisions, stalled Runs, and delivery outcomes are up to date."
            action={
              <button
                type="button"
                onClick={() => setRefreshNotice(null)}
                aria-label="Dismiss refresh notice"
                className="rounded-[var(--radius-sm)] border border-[var(--success-line)] bg-[var(--panel)] p-1 text-[var(--success-text)] hover:opacity-80"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            }
          />
        ) : null}

        {/* Stale Snapshot Banner (exact required copy) */}
        {previewState === 'stale' ? (
          <OutcomeNotice
            tone="warning"
            title="Project health snapshot may be stale"
            body={`This overview is older than the freshness threshold. Refresh to fetch current Task counts, waiting decisions and stalled Runs. Last snapshot: ${HEALTH_SNAPSHOT_META.staleSnapshotTimestamp}.`}
            action={
              <button
                type="button"
                onClick={handleRefresh}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--warning-line)] bg-[var(--panel)] px-3 py-1.5 text-[12px] font-semibold text-[var(--warning-text)] transition hover:opacity-90 whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Refresh</span>
              </button>
            }
          />
        ) : null}

        {/* Dedicated State Views */}
        {previewState === 'loading' ? (
          <StateView
            variant="loading"
            title="Loading project health"
            body="Waiting for Fastify project health, waiting decisions, stalled Runs and delivery outcomes."
          />
        ) : previewState === 'empty' ? (
          <StateView
            variant="empty"
            title="No project activity yet"
            body="No Tasks, waiting decisions, stalled Runs or delivery outcomes match the selected project."
            action={
              projectFilter !== 'ALL' ? (
                <button
                  type="button"
                  onClick={() => setProjectFilter('ALL')}
                  className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90"
                >
                  Show all projects
                </button>
              ) : undefined
            }
          />
        ) : previewState === 'error' ? (
          <StateView
            variant="error"
            title="Project health unavailable"
            body="The Fastify API could not be reached for project health data. Retry after the local stack is healthy."
            onRetry={handleRefresh}
            retryLabel="Retry"
          />
        ) : null}

        {/* Progressive-Disclosure Single Focused View */}
        {isDataVisible ? (
          <>
            {activeView === 'summary' ? (
              <PulseSummaryView
                metrics={metrics}
                projectFilter={projectFilter}
                onJumpToAttention={handleJumpToAttention}
                onJumpToProjects={() => setActiveView('projects')}
                onJumpToRunsByStatus={handleJumpToRunsByStatus}
              />
            ) : null}

            {activeView === 'attention' ? (
              <PulseAttentionView
                decisions={decisions}
                stalls={stalls}
                subTab={attentionSubTab}
                onSubTabChange={setAttentionSubTab}
                onOpenDecision={(d) => setActiveTask(buildTaskPreviewFromDecision(d))}
                onOpenStall={(s) => setActiveTask(buildTaskPreviewFromStall(s))}
              />
            ) : null}

            {activeView === 'projects' ? (
              <PulseProjectsView
                projects={PROJECTS}
                projectFilter={projectFilter}
                subTab={projectsSubTab}
                onSubTabChange={setProjectsSubTab}
                onSelectProject={(next) => {
                  setProjectFilter(next);
                  setRefreshNotice(null);
                }}
              />
            ) : null}

            {activeView === 'runs' ? (
              <PulseRunsView
                runs={runs}
                subTab={runsSubTab}
                onSubTabChange={setRunsSubTab}
                statusFilter={runsStatusFilter}
                onStatusFilterChange={setRunsStatusFilter}
                searchQuery={runsSearchQuery}
                onSearchQueryChange={setRunsSearchQuery}
                sortKey={runsSortKey}
                onSortKeyChange={setRunsSortKey}
                onOpenDeliveryTask={(r) => setActiveTask(buildTaskPreviewFromDelivery(r))}
              />
            ) : null}
          </>
        ) : null}
      </div>

      {/* Tabbed Task Detail Preview Drawer */}
      <PulseTaskDrawer task={activeTask} onClose={() => setActiveTask(null)} />
    </PulseShell>
  );
}

export default App;
