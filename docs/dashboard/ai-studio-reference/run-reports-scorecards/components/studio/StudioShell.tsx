import { useEffect, useState } from 'react';
import {
  Activity,
  Award,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleDollarSign,
  ClipboardList,
  GitPullRequest,
  LayoutDashboard,
  ListChecks,
  Menu,
  Moon,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react';
import type { PreviewState, ProjectFilter } from '../../types/reports';
import type { PaletteId, StudioView, ThemeMode } from '../../types/theme';
import { REPORTS_SNAPSHOT_META } from '../../data/reportsData';
import { AppearanceMenu } from './AppearanceMenu';

interface StudioShellProps {
  children: React.ReactNode;
  activeView: StudioView;
  onViewChange: (view: StudioView) => void;
  projectFilter: ProjectFilter;
  onProjectFilterChange: (next: ProjectFilter) => void;
  scorecardMonth: string;
  onScorecardMonthChange: (next: string) => void;
  previewState: PreviewState;
  onPreviewStateChange: (next: PreviewState) => void;
  theme: ThemeMode;
  onThemeChange: (next: ThemeMode) => void;
  palette: PaletteId;
  onPaletteChange: (next: PaletteId) => void;
  onRefresh: () => void;
  onResetAll: () => void;
  hasCustomState: boolean;
  onOtherNavClick: (label: string) => void;
  headerMetaLabel: string;
}

const VIEW_ITEMS: Array<{
  id: StudioView;
  label: string;
  mobileLabel: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'overview', label: 'Overview', mobileLabel: 'Overview', hint: 'Summary & highlights', icon: LayoutDashboard },
  { id: 'runs', label: 'Runs & Usage', mobileLabel: 'Runs', hint: 'Runs, roles, models', icon: ListChecks },
  { id: 'scorecard', label: 'Role Scorecard', mobileLabel: 'Scorecard', hint: '2026-11 matrix', icon: Award },
  { id: 'proposal', label: 'Routing Change', mobileLabel: 'Proposal', hint: 'PR #204 pending', icon: GitPullRequest },
];

const OTHER_SCREENS = [
  { id: 'human-queue', label: 'Human queue', icon: ClipboardList },
  { id: 'project-health', label: 'Project health', icon: Activity },
  { id: 'budgets-quotas', label: 'Budgets & Quotas', icon: CircleDollarSign },
  { id: 'agents-subscriptions', label: 'Agents & Subscriptions', icon: Bot },
];

const PROJECT_FILTERS: Array<{ id: ProjectFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'ALPHA', label: 'ALPHA' },
  { id: 'BETA', label: 'BETA' },
];

export function StudioShell({
  children,
  activeView,
  onViewChange,
  projectFilter,
  onProjectFilterChange,
  scorecardMonth,
  onScorecardMonthChange,
  previewState,
  onPreviewStateChange,
  theme,
  onThemeChange,
  palette,
  onPaletteChange,
  onRefresh,
  onResetAll,
  hasCustomState,
  onOtherNavClick,
  headerMetaLabel,
}: StudioShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [otherScreensOpen, setOtherScreensOpen] = useState(false);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileMenuOpen]);

  const activeLabel = VIEW_ITEMS.find((v) => v.id === activeView)?.label ?? 'Overview';

  const handleSelectView = (view: StudioView) => {
    onViewChange(view);
    setMobileMenuOpen(false);
  };

  return (
    <div className="flex min-h-screen bg-[var(--bg)] text-[var(--text)] overflow-x-hidden">
      {/* Desktop Left Navigation Rail */}
      <aside
        aria-label="Workspace navigation"
        className="hidden lg:flex lg:w-[244px] lg:shrink-0 lg:flex-col lg:border-r lg:border-[var(--line)] lg:bg-[var(--panel)] lg:sticky lg:top-0 lg:h-screen"
      >
        {/* Brand */}
        <div className="flex h-14 items-center gap-2.5 border-b border-[var(--line)] px-5">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--accent-fill)] text-[11px] font-bold text-[var(--accent-contrast)]"
            aria-hidden="true"
          >
            PE
          </div>
          <span className="text-[14px] font-semibold tracking-tight text-[var(--text)] whitespace-nowrap">
            PC Erwin
          </span>
        </div>

        {/* Reports & Scorecards Submenu */}
        <div className="flex-1 overflow-y-auto px-3 py-4">
          <div className="px-2.5 pb-2 text-[11px] font-medium text-[var(--muted)]">
            Reports &amp; Scorecards
          </div>
          <nav aria-label="Reports sections" className="space-y-0.5">
            {VIEW_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => handleSelectView(item.id)}
                  className={`flex w-full items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-2 text-left transition ${
                    isActive
                      ? 'bg-[var(--accent-surface)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--text-soft)] hover:bg-[var(--panel-subtle)] hover:text-[var(--text)] font-medium'
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-[var(--accent-text)]' : 'text-[var(--muted)]'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] leading-tight">
                      {item.label}
                    </span>
                    <span
                      className={`block truncate text-[11px] font-normal leading-snug ${
                        isActive ? 'text-[var(--accent-text)]/80' : 'text-[var(--muted)]'
                      }`}
                    >
                      {item.hint}
                    </span>
                  </span>
                </button>
              );
            })}
          </nav>

          {/* Collapsible Other PC Erwin Modules */}
          <div className="mt-6 border-t border-[var(--line)] pt-4">
            <button
              type="button"
              onClick={() => setOtherScreensOpen((v) => !v)}
              aria-expanded={otherScreensOpen}
              className="flex w-full items-center justify-between rounded-[var(--radius-md)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--muted)] transition hover:bg-[var(--panel-subtle)] hover:text-[var(--text-soft)]"
            >
              <span>Other dashboard views</span>
              {otherScreensOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
            </button>
            {otherScreensOpen ? (
              <div className="mt-1 space-y-0.5 pl-1">
                {OTHER_SCREENS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onOtherNavClick(item.label)}
                      className="flex w-full items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-1.5 text-left text-[12.5px] font-medium text-[var(--muted)] transition hover:bg-[var(--panel-subtle)] hover:text-[var(--text)]"
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        {/* Quiet Bottom Meta */}
        <div className="border-t border-[var(--line)] px-4 py-3 text-[11px] text-[var(--muted)]">
          <div className="font-mono-num text-[10.5px] leading-snug text-[var(--text-soft)]">
            Clock {REPORTS_SNAPSHOT_META.fixedClock}
          </div>
          <div className="mt-0.5 text-[10.5px]">
            Stale after {REPORTS_SNAPSHOT_META.staleThreshold} · Local prototype
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Slim Top Bar (single row, <= 56px, respects 15% mobile sticky cap) */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--panel)]/95 px-4 backdrop-blur-sm sm:px-6 lg:px-8">
          {/* Left: Mobile Menu + Breadcrumb */}
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] text-[var(--text-soft)] transition hover:text-[var(--text)] lg:hidden"
            >
              <Menu className="h-4 w-4" aria-hidden="true" />
            </button>
            <div className="flex min-w-0 items-center gap-1.5 text-[13px] whitespace-nowrap">
              <span className="hidden text-[var(--muted)] sm:inline">Reports &amp; Scorecards</span>
              <span className="hidden text-[var(--muted)]/60 sm:inline" aria-hidden="true">/</span>
              <span className="truncate font-semibold text-[var(--text)]">{activeLabel}</span>
            </div>
            <span className="hidden font-mono-num text-[11.5px] text-[var(--muted)] md:inline whitespace-nowrap">
              · {headerMetaLabel}
            </span>
          </div>

          {/* Right: Quick Theme Toggle + Appearance/Preview Menu + Refresh */}
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => onThemeChange(theme === 'dark' ? 'light' : 'dark')}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] text-[var(--text-soft)] transition hover:border-[var(--line-strong)] hover:bg-[var(--panel-hover)] hover:text-[var(--text)]"
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Moon className="h-4 w-4" aria-hidden="true" />
              )}
            </button>

            <AppearanceMenu
              theme={theme}
              palette={palette}
              previewState={previewState}
              onThemeChange={onThemeChange}
              onPaletteChange={onPaletteChange}
              onPreviewStateChange={onPreviewStateChange}
              onResetAll={onResetAll}
              hasCustomState={hasCustomState}
              align="down"
            />

            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh report data"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 text-[12px] font-medium text-[var(--text-soft)] transition hover:border-[var(--line-strong)] hover:bg-[var(--panel-hover)] hover:text-[var(--text)] whitespace-nowrap"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </header>

        {/* Compact Workspace Controls Strip (Month + Project Filter + Mobile View Tabs) */}
        <div className="border-b border-[var(--line)] bg-[var(--bg)]">
          <div className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 sm:px-6 lg:px-8">
            {/* Project Filter Segmented Control */}
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Project filter"
                className="inline-flex items-center gap-0.5 rounded-[var(--radius-md)] bg-[var(--panel-subtle)] p-0.5"
              >
                {PROJECT_FILTERS.map((opt) => {
                  const active = projectFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onProjectFilterChange(opt.id)}
                      className={`rounded-[var(--radius-sm)] px-3 py-1 text-[12px] font-medium transition whitespace-nowrap ${
                        opt.id === 'ALL' ? '' : 'font-mono-num'
                      } ${
                        active
                          ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs border border-[var(--line)]'
                          : 'border border-transparent text-[var(--muted)] hover:text-[var(--text)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <span className="font-mono-num text-[11.5px] text-[var(--muted)] md:hidden whitespace-nowrap">
                {headerMetaLabel}
              </span>
            </div>

            {/* Right: Month Selector + Preview State Indicator (if not populated) */}
            <div className="flex items-center gap-2">
              {previewState !== 'populated' ? (
                <button
                  type="button"
                  onClick={() => onPreviewStateChange('populated')}
                  className="rounded-[var(--radius-sm)] border border-[var(--warning-line)] bg-[var(--warning-surface)] px-2 py-1 text-[11px] font-medium text-[var(--warning-text)] transition hover:opacity-90 whitespace-nowrap"
                >
                  Preview: {previewState} · Clear
                </button>
              ) : null}

              <label className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1 text-[12px] text-[var(--muted)]">
                <span className="sr-only">Scorecard month</span>
                <span className="hidden sm:inline">Month</span>
                <select
                  value={scorecardMonth}
                  onChange={(e) => onScorecardMonthChange(e.target.value)}
                  aria-label="Scorecard month"
                  className="bg-transparent font-mono-num text-[12px] font-medium text-[var(--text)] focus:outline-none"
                >
                  {REPORTS_SNAPSHOT_META.availableMonths.map((m) => (
                    <option key={m} value={m} className="bg-[var(--panel)] text-[var(--text)]">
                      {m}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {/* Mobile Horizontal View Switcher Tabs */}
          <nav
            aria-label="Mobile view tabs"
            className="grid grid-cols-4 gap-1 px-4 pb-2 lg:hidden"
          >
            {VIEW_ITEMS.map((item) => {
              const active = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => handleSelectView(item.id)}
                  className={`rounded-[var(--radius-md)] px-2 py-1.5 text-center text-[12px] font-medium transition whitespace-nowrap ${
                    active
                      ? 'bg-[var(--accent-surface)] text-[var(--accent-text)]'
                      : 'text-[var(--muted)] hover:bg-[var(--panel-subtle)] hover:text-[var(--text)]'
                  }`}
                >
                  {item.mobileLabel}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Focused Airy Workspace Content */}
        <main className="mx-auto w-full max-w-[1160px] flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
          {children}
        </main>
      </div>

      {/* Mobile Slide-Out Navigation Drawer */}
      {mobileMenuOpen ? (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          style={{ backgroundColor: 'var(--backdrop)' }}
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Navigation menu"
            onClick={(e) => e.stopPropagation()}
            className="flex h-full w-72 max-w-[85vw] flex-col border-r border-[var(--line-strong)] bg-[var(--panel)]"
          >
            <div className="flex h-14 items-center justify-between border-b border-[var(--line)] px-4">
              <div className="flex items-center gap-2">
                <div
                  className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--accent-fill)] text-[11px] font-bold text-[var(--accent-contrast)]"
                  aria-hidden="true"
                >
                  PE
                </div>
                <span className="text-[14px] font-semibold text-[var(--text)]">PC Erwin</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
                className="inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-md)] text-[var(--muted)] hover:bg-[var(--panel-subtle)] hover:text-[var(--text)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-3 py-4">
              <div className="px-2 pb-2 text-[11px] font-medium text-[var(--muted)]">
                Reports &amp; Scorecards
              </div>
              <div className="space-y-0.5">
                {VIEW_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active = activeView === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => handleSelectView(item.id)}
                      className={`flex w-full items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-2.5 text-left transition ${
                        active
                          ? 'bg-[var(--accent-surface)] text-[var(--accent-text)] font-semibold'
                          : 'text-[var(--text-soft)] hover:bg-[var(--panel-subtle)] font-medium'
                      }`}
                    >
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="text-[13px]">{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="mt-6 border-t border-[var(--line)] pt-4">
                <div className="px-2 pb-2 text-[11px] font-medium text-[var(--muted)]">
                  Other dashboard views
                </div>
                <div className="space-y-0.5">
                  {OTHER_SCREENS.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          onOtherNavClick(item.label);
                          setMobileMenuOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-2 text-left text-[13px] font-medium text-[var(--muted)] hover:bg-[var(--panel-subtle)] hover:text-[var(--text)]"
                      >
                        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="border-t border-[var(--line)] px-4 py-3 font-mono-num text-[10.5px] text-[var(--muted)]">
              Clock {REPORTS_SNAPSHOT_META.fixedClock}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
