import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  CLAUDE_PACE_OPTIONS,
  PROVIDER_QUOTAS,
  SNAPSHOT_META,
  TASK_PREVIEWS,
} from './data/budgetsData';
import type {
  PaceDecisionRecord,
  PaceOptionId,
  PreviewState,
  ProjectFilter,
  TaskPreviewTarget,
} from './types/budgets';
import {
  PALETTE_OPTIONS,
  type ActiveSection,
  type BudgetsSubTab,
  type DecisionsSubTab,
  type PaletteId,
  type QuotasSubTab,
  type ThemeMode,
  type WaitsSubTab,
} from './types/ui';
import {
  filterBlockedReservations,
  filterBudgetAccounts,
  filterPendingDecisions,
  getSpendSummaryForFilter,
  resolveSelectedReservationId,
  validatePaceDecision,
} from './utils/budgetsLogic';
import { WorkspaceShell } from './components/WorkspaceShell';
import { OutcomeNotice } from './components/OutcomeNotice';
import { StateView } from './components/StateView';
import { TaskPreviewDrawer } from './components/TaskPreviewDrawer';
import { OverviewView } from './components/views/OverviewView';
import { QuotasView } from './components/views/QuotasView';
import { DecisionsView } from './components/views/DecisionsView';
import { WaitsView } from './components/views/WaitsView';
import { BudgetsView } from './components/views/BudgetsView';

const THEME_STORAGE_KEY = 'pc-erwin-theme-mode';
const PALETTE_STORAGE_KEY = 'pc-erwin-palette';

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'dark';
}

function readInitialPalette(): PaletteId {
  if (typeof window === 'undefined') return 'cobalt';
  const stored = window.localStorage.getItem(PALETTE_STORAGE_KEY);
  return PALETTE_OPTIONS.some((p) => p.id === stored)
    ? (stored as PaletteId)
    : 'cobalt';
}

export default function App() {
  // Appearance preferences (persisted in localStorage)
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialTheme);
  const [palette, setPalette] = useState<PaletteId>(readInitialPalette);

  // Navigation & progressive-disclosure sub-tabs
  const [activeSection, setActiveSection] = useState<ActiveSection>('overview');
  const [quotasTab, setQuotasTab] = useState<QuotasSubTab>('both');
  const [decisionsTab, setDecisionsTab] = useState<DecisionsSubTab>('queue');
  const [waitsTab, setWaitsTab] = useState<WaitsSubTab>('all');
  const [budgetsTab, setBudgetsTab] = useState<BudgetsSubTab>('all');

  // Shared domain state
  const [previewState, setPreviewState] = useState<PreviewState>('populated');
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>('ALL');
  const [selectedReservationId, setSelectedReservationId] = useState<string | null>(
    'res-alpha-108'
  );

  // Weekly pace decision state for claude-code
  const [paceOption, setPaceOption] = useState<PaceOptionId>('move-to-fallback');
  const [paceActor, setPaceActor] = useState<string>('supervisor');
  const [paceReason, setPaceReason] = useState<string>('');
  const [paceError, setPaceError] = useState<{ title: string; message: string } | null>(
    null
  );
  const [paceDecision, setPaceDecision] = useState<PaceDecisionRecord | null>(null);

  // Task detail modal preview
  const [taskPreview, setTaskPreview] = useState<TaskPreviewTarget | null>(null);

  const actorInputRef = useRef<HTMLInputElement | null>(null);

  // Sync light/dark class and palette data-attribute onto <html>
  useEffect(() => {
    const root = document.documentElement;
    if (themeMode === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
  }, [themeMode]);

  useEffect(() => {
    document.documentElement.setAttribute('data-palette', palette);
    window.localStorage.setItem(PALETTE_STORAGE_KEY, palette);
  }, [palette]);

  const spendSummary = useMemo(
    () => getSpendSummaryForFilter(projectFilter, paceDecision),
    [projectFilter, paceDecision]
  );

  const visibleReservations = useMemo(
    () => filterBlockedReservations(projectFilter),
    [projectFilter]
  );

  const effectiveSelectedReservationId = useMemo(
    () => resolveSelectedReservationId(visibleReservations, selectedReservationId),
    [visibleReservations, selectedReservationId]
  );

  const visiblePendingDecisions = useMemo(
    () => filterPendingDecisions(projectFilter),
    [projectFilter]
  );

  const visibleBudgetAccounts = useMemo(
    () => filterBudgetAccounts(projectFilter),
    [projectFilter]
  );

  const attentionAccountsCount = useMemo(
    () =>
      visibleBudgetAccounts.filter(
        (a) => a.status === 'Exhausted' || a.status === 'Buffer reached'
      ).length,
    [visibleBudgetAccounts]
  );

  const handleFilterChange = (next: ProjectFilter) => {
    setProjectFilter(next);
    const nextReservations = filterBlockedReservations(next);
    setSelectedReservationId(
      resolveSelectedReservationId(nextReservations, selectedReservationId)
    );
  };

  const handleOpenPaceDecision = () => {
    setActiveSection('decisions');
    setDecisionsTab('pace');
    window.setTimeout(() => {
      actorInputRef.current?.focus();
    }, 120);
  };

  const handleNavigate = (
    section: ActiveSection,
    opts?: { quotasTab?: QuotasSubTab; openPace?: boolean; reservationId?: string }
  ) => {
    setActiveSection(section);
    if (opts?.quotasTab) {
      setQuotasTab(opts.quotasTab);
    }
    if (opts?.openPace) {
      setDecisionsTab('pace');
      window.setTimeout(() => {
        actorInputRef.current?.focus();
      }, 120);
    } else if (section === 'decisions') {
      setDecisionsTab('queue');
    }
    if (opts?.reservationId) {
      setSelectedReservationId(opts.reservationId);
    }
  };

  const handleSubmitPaceDecision = (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validatePaceDecision(paceActor);
    if (!validation.valid) {
      setPaceError({
        title: validation.errorTitle ?? 'Decision incomplete',
        message: validation.errorMessage ?? 'Supervisor actor is required.',
      });
      actorInputRef.current?.focus();
      return;
    }

    const chosen = CLAUDE_PACE_OPTIONS.find((opt) => opt.id === paceOption);
    if (!chosen) return;

    setPaceError(null);
    setPaceDecision({
      providerId: 'claude-code',
      optionId: chosen.id,
      optionLabel: chosen.label,
      actor: paceActor.trim(),
      reason: paceReason.trim(),
      decidedAt: SNAPSHOT_META.fixedClock,
    });
  };

  const handleResetPaceDecision = () => {
    setPaceDecision(null);
    setPaceError(null);
    setPaceActor('supervisor');
    setPaceReason('');
    setPaceOption('move-to-fallback');
  };

  const handleResetPrototype = () => {
    setPreviewState('populated');
    setProjectFilter('ALL');
    setSelectedReservationId('res-alpha-108');
    setActiveSection('overview');
    setQuotasTab('both');
    setDecisionsTab('queue');
    setWaitsTab('all');
    setBudgetsTab('all');
    setTaskPreview(null);
    handleResetPaceDecision();
  };

  const handleOpenTaskPreview = (route: string) => {
    const preview = TASK_PREVIEWS[route];
    if (preview) {
      setTaskPreview(preview);
    }
  };

  const handleRefresh = () => {
    setPreviewState('populated');
  };

  const hasCustomState =
    previewState !== 'populated' ||
    projectFilter !== 'ALL' ||
    paceDecision !== null;

  return (
    <WorkspaceShell
      activeSection={activeSection}
      onSelectSection={(section) => setActiveSection(section)}
      projectFilter={projectFilter}
      onProjectFilterChange={handleFilterChange}
      previewState={previewState}
      onPreviewStateChange={setPreviewState}
      onResetPrototype={handleResetPrototype}
      hasCustomState={hasCustomState}
      themeMode={themeMode}
      onThemeModeChange={setThemeMode}
      palette={palette}
      onPaletteChange={setPalette}
      onRefresh={handleRefresh}
      counts={{
        approvals: spendSummary.approvalsCount,
        timedWaits: spendSummary.timedWaitsCount,
        decisions: visiblePendingDecisions.length,
        attentionAccounts: attentionAccountsCount,
        paceDecided: paceDecision !== null,
      }}
    >
      <div className="space-y-5">
        {/* Stale Snapshot Banner (only visible when stale preview state is selected) */}
        {previewState === 'stale' ? (
          <OutcomeNotice
            tone="warning"
            title="Budget and quota snapshot may be stale"
            body={`Spend or provider quota readings may have changed since this snapshot was captured. Refresh to inspect the latest balances. Last snapshot: ${SNAPSHOT_META.staleSnapshotTimestamp}.`}
            action={
              <button
                type="button"
                onClick={handleRefresh}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--warning-line)] bg-[var(--panel)] px-3 py-1.5 text-[12px] font-semibold text-[var(--warning-text)] transition hover:opacity-90"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Refresh
              </button>
            }
          />
        ) : null}

        {/* Dedicated Loading / Empty / Error Views */}
        {previewState === 'loading' ? (
          <StateView
            variant="loading"
            title="Loading budgets and provider quotas"
            body="Fetching daily and monthly spend, remaining budgets, provider capacity, and weekly pace from Fastify."
          />
        ) : previewState === 'empty' ? (
          <StateView
            variant="empty"
            title="No budget or provider quota data yet"
            body="Configure a shared budget account or provider capacity policy to track spend and quota."
          />
        ) : previewState === 'error' ? (
          <StateView
            variant="error"
            title="Budgets and quotas unavailable"
            body="The Fastify API could not load budget and provider quota data. Retry once the local stack is healthy."
            onRetry={handleRefresh}
            retryLabel="Retry"
          />
        ) : activeSection === 'overview' ? (
          <OverviewView
            summary={spendSummary}
            projectFilter={projectFilter}
            providers={PROVIDER_QUOTAS}
            reservations={visibleReservations}
            decisions={visiblePendingDecisions}
            accounts={visibleBudgetAccounts}
            paceDecision={paceDecision}
            onNavigate={handleNavigate}
            onOpenTaskPreview={handleOpenTaskPreview}
          />
        ) : activeSection === 'quotas' ? (
          <QuotasView
            providers={PROVIDER_QUOTAS}
            projectFilter={projectFilter}
            activeTab={quotasTab}
            onTabChange={setQuotasTab}
            paceDecision={paceDecision}
            onOpenPaceDecision={handleOpenPaceDecision}
          />
        ) : activeSection === 'decisions' ? (
          <DecisionsView
            decisions={visiblePendingDecisions}
            activeTab={decisionsTab}
            onTabChange={setDecisionsTab}
            paceDecision={paceDecision}
            selectedOption={paceOption}
            actor={paceActor}
            reason={paceReason}
            errorNotice={paceError}
            actorInputRef={actorInputRef}
            onSelectOption={setPaceOption}
            onActorChange={(value) => {
              setPaceActor(value);
              if (paceError && value.trim()) {
                setPaceError(null);
              }
            }}
            onReasonChange={setPaceReason}
            onSubmitPaceDecision={handleSubmitPaceDecision}
            onOpenTaskPreview={handleOpenTaskPreview}
            onResetPaceDecision={handleResetPaceDecision}
          />
        ) : activeSection === 'waits' ? (
          <WaitsView
            reservations={visibleReservations}
            activeTab={waitsTab}
            onTabChange={setWaitsTab}
            selectedReservationId={effectiveSelectedReservationId}
            onSelectReservation={setSelectedReservationId}
            onOpenTaskPreview={handleOpenTaskPreview}
            onOpenPaceDecision={handleOpenPaceDecision}
            paceDecision={paceDecision}
          />
        ) : (
          <BudgetsView
            accounts={visibleBudgetAccounts}
            activeTab={budgetsTab}
            onTabChange={setBudgetsTab}
          />
        )}
      </div>

      {/* Accessible Task Decision Preview Drawer */}
      <TaskPreviewDrawer
        target={taskPreview}
        onClose={() => setTaskPreview(null)}
      />
    </WorkspaceShell>
  );
}
