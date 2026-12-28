import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Bot,
  ClipboardList,
  FolderKanban,
  GitBranch,
  LayoutDashboard,
  Menu,
  Moon,
  RefreshCw,
  RotateCcw,
  Sun,
  X,
} from 'lucide-react';
import type { HealthPreviewState, ProjectFilter } from '../../types/health';
import type { HealthViewId } from '../../types/healthWorkspace';
import { PALETTE_OPTIONS, type PaletteId, type ThemeMode } from '../../types/theme';
import { HEALTH_SNAPSHOT_META } from '../../data/healthData';

interface PulseShellProps {
  children: React.ReactNode;
  activeView: HealthViewId;
  onViewChange: (view: HealthViewId) => void;
  attentionCount: number;
  overdueCount: number;
  projectsCount: number;
  runsCount: number;
  projectFilter: ProjectFilter;
  onProjectFilterChange: (next: ProjectFilter) => void;
  previewState: HealthPreviewState;
  onPreviewStateChange: (next: HealthPreviewState) => void;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  palette: PaletteId;
  onPaletteChange: (palette: PaletteId) => void;
  onRefresh: () => void;
  onReset: () => void;
  hasCustomState: boolean;
  onWorkspaceNavClick: (label: string) => void;
}

const WORKSPACE_LINKS = [
  { id: 'human-queue', label: 'Human queue', icon: ClipboardList, active: false },
  { id: 'project-health', label: 'Project health', icon: Activity, active: true },
  { id: 'agents-subscriptions', label: 'Agents & Subscriptions', icon: Bot, active: false },
] as const;

const PROJECT_OPTIONS: Array<{ id: ProjectFilter; label: string; shortLabel: string }> = [
  { id: 'ALL', label: 'All projects', shortLabel: 'All' },
  { id: 'ALPHA', label: 'ALPHA', shortLabel: 'ALPHA' },
  { id: 'BETA', label: 'BETA', shortLabel: 'BETA' },
];

const PREVIEW_OPTIONS: Array<{ id: HealthPreviewState; label: string }> = [
  { id: 'populated', label: 'Populated' },
  { id: 'loading', label: 'Loading' },
  { id: 'empty', label: 'Empty' },
  { id: 'error', label: 'Error' },
  { id: 'stale', label: 'Stale snapshot' },
];

const VIEW_LABELS: Record<HealthViewId, string> = {
  summary: 'Summary',
  attention: 'Attention',
  projects: 'Projects',
  runs: 'Runs',
};

export function PulseShell({
  children,
  activeView,
  onViewChange,
  attentionCount,
  overdueCount,
  projectsCount,
  runsCount,
  projectFilter,
  onProjectFilterChange,
  previewState,
  onPreviewStateChange,
  themeMode,
  onThemeModeChange,
  palette,
  onPaletteChange,
  onRefresh,
  onReset,
  hasCustomState,
  onWorkspaceNavClick,
}: PulseShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileMenuOpen]);

  const healthTabs: Array<{
    id: HealthViewId;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    count?: number;
    urgent?: boolean;
  }> = [
    { id: 'summary', label: 'Summary', icon: LayoutDashboard },
    {
      id: 'attention',
      label: 'Attention',
      icon: AlertCircle,
      count: attentionCount,
      urgent: overdueCount > 0,
    },
    { id: 'projects', label: 'Projects', icon: FolderKanban, count: projectsCount },
    { id: 'runs', label: 'Runs', icon: GitBranch, count: runsCount },
  ];

  const renderRailContent = (onSelectClose?: () => void) => (
    <div className="flex h-full flex-col justify-between gap-6 p-4">
      <div className="space-y-6">
        {/* Brand lockup (single clean wordmark row) */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--accent-fill)] text-[11px] font-bold tracking-tight text-white"
              aria-hidden="true"
            >
              PE
            </span>
            <span className="text-[15px] font-bold tracking-tight text-[var(--text)] whitespace-nowrap">
              PC Erwin
            </span>
          </div>
          {onSelectClose ? (
            <button
              type="button"
              onClick={onSelectClose}
              aria-label="Close navigation menu"
              className="flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] text-[var(--muted)] hover:text-[var(--text)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {/* Project Health View Sub-Menu */}
        <nav aria-label="Project health views" className="space-y-1">
          <div className="px-2 pb-1 text-[11px] font-medium text-[var(--muted)]">
            Health views
          </div>
          {healthTabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeView === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  onViewChange(tab.id);
                  onSelectClose?.();
                }}
                className={`flex w-full items-center justify-between rounded-[var(--radius-md)] px-2.5 py-2 text-[13px] transition duration-150 ${
                  isActive
                    ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                    : 'font-medium text-[var(--text-soft)] hover:bg-[var(--panel-hover)] hover:text-[var(--text)]'
                }`}
              >
                <span className="flex items-center gap-2.5 whitespace-nowrap">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{tab.label}</span>
                </span>
                {typeof tab.count === 'number' ? (
                  <span
                    className={`font-mono-num text-[11.5px] ${
                      tab.urgent
                        ? 'font-semibold text-[var(--danger-text)]'
                        : isActive
                          ? 'text-[var(--accent-text)]'
                          : 'text-[var(--muted)]'
                    }`}
                  >
                    {tab.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Primary Workspace Links */}
        <nav aria-label="Primary navigation" className="space-y-1 border-t border-[var(--line)] pt-4">
          <div className="px-2 pb-1 text-[11px] font-medium text-[var(--muted)]">
            Supervision dashboard
          </div>
          {WORKSPACE_LINKS.map((item) => {
            const Icon = item.icon;
            if (item.active) {
              return (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  aria-current="page"
                  onClick={(e) => {
                    e.preventDefault();
                    onSelectClose?.();
                  }}
                  className="flex items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-1.5 text-[12.5px] font-semibold text-[var(--text)] transition"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
                  <span className="whitespace-nowrap">{item.label}</span>
                </a>
              );
            }
            return (
              <a
                key={item.id}
                href={`#${item.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  onWorkspaceNavClick(item.label);
                  onSelectClose?.();
                }}
                className="flex items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--muted)] transition hover:bg-[var(--panel-hover)] hover:text-[var(--text-soft)]"
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="whitespace-nowrap">{item.label}</span>
              </a>
            );
          })}
        </nav>
      </div>

      {/* Bottom Controls: Theme, Palette & Prototype Preview State */}
      <div className="space-y-4 border-t border-[var(--line)] pt-4">
        {/* Light / Dark Mode Switch */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--muted)]">
            <span>Appearance</span>
            <span className="capitalize text-[var(--text-soft)]">{themeMode}</span>
          </div>
          <div
            role="group"
            aria-label="Color mode"
            className="grid grid-cols-2 gap-1 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] p-1"
          >
            <button
              type="button"
              aria-pressed={themeMode === 'light'}
              onClick={() => onThemeModeChange('light')}
              className={`flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] py-1.5 text-[12px] font-medium transition duration-150 ${
                themeMode === 'light'
                  ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                  : 'text-[var(--muted)] hover:text-[var(--text-soft)]'
              }`}
            >
              <Sun className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Light</span>
            </button>
            <button
              type="button"
              aria-pressed={themeMode === 'dark'}
              onClick={() => onThemeModeChange('dark')}
              className={`flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] py-1.5 text-[12px] font-medium transition duration-150 ${
                themeMode === 'dark'
                  ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                  : 'text-[var(--muted)] hover:text-[var(--text-soft)]'
              }`}
            >
              <Moon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Dark</span>
            </button>
          </div>
        </div>

        {/* Color Palette Picker */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--muted)]">
            <span>Accent color</span>
            <span className="capitalize text-[var(--text-soft)]">{palette}</span>
          </div>
          <div
            role="group"
            aria-label="Accent color palette"
            className="flex items-center gap-2.5"
          >
            {PALETTE_OPTIONS.map((opt) => {
              const isSelected = palette === opt.id;
              const swatchColor = themeMode === 'dark' ? opt.swatchDark : opt.swatch;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-label={`${opt.label} color theme`}
                  aria-pressed={isSelected}
                  title={opt.label}
                  onClick={() => onPaletteChange(opt.id)}
                  className={`flex h-7 w-7 items-center justify-center rounded-full border transition duration-150 ${
                    isSelected
                      ? 'border-[var(--text)] scale-105'
                      : 'border-[var(--line-strong)] opacity-80 hover:opacity-100'
                  }`}
                >
                  <span
                    className="h-4.5 w-4.5 rounded-full"
                    style={{ backgroundColor: swatchColor }}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* Compact Preview State Selector */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label
              htmlFor={onSelectClose ? 'mobile-preview-state' : 'desktop-preview-state'}
              className="text-[11px] font-medium text-[var(--muted)]"
            >
              Preview state
            </label>
            {hasCustomState ? (
              <button
                type="button"
                onClick={() => {
                  onReset();
                  onSelectClose?.();
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                Reset
              </button>
            ) : null}
          </div>
          <select
            id={onSelectClose ? 'mobile-preview-state' : 'desktop-preview-state'}
            value={previewState}
            onChange={(e) => {
              onPreviewStateChange(e.target.value as HealthPreviewState);
              onSelectClose?.();
            }}
            className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text)] transition hover:border-[var(--line-strong)]"
          >
            {PREVIEW_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* Quiet snapshot clock note */}
        <div className="font-mono-num text-[10.5px] leading-relaxed text-[var(--muted)]">
          Clock {HEALTH_SNAPSHOT_META.fixedClock}
          <br />
          Overdue ≥{HEALTH_SNAPSHOT_META.overdueThreshold} · Stale &gt;{HEALTH_SNAPSHOT_META.staleThreshold}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen w-full overflow-x-hidden bg-[var(--bg)] text-[var(--text)]">
      {/* Desktop Left Focus Rail */}
      <aside className="hidden lg:flex lg:w-[236px] lg:shrink-0 lg:flex-col lg:border-r lg:border-[var(--line)] lg:bg-[var(--rail)] lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto">
        {renderRailContent()}
      </aside>

      {/* Mobile Slide-Over Menu Drawer */}
      {mobileMenuOpen ? (
        <div
          className="fixed inset-0 z-50 flex lg:hidden bg-black/55 backdrop-blur-[2px]"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Workspace menu"
            onClick={(e) => e.stopPropagation()}
            className="drawer-enter h-full w-[280px] max-w-[85vw] overflow-y-auto border-r border-[var(--line)] bg-[var(--rail)]"
          >
            {renderRailContent(() => setMobileMenuOpen(false))}
          </div>
        </div>
      ) : null}

      {/* Main Content Workspace */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Minimal Single-Row Header */}
        <header className="sticky top-0 z-30 border-b border-[var(--line)] bg-[var(--bg)]/90 backdrop-blur-md">
          <div className="mx-auto flex max-w-[1180px] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
            {/* Breadcrumb / Mobile menu trigger */}
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label="Open navigation menu"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] text-[var(--text-soft)] hover:text-[var(--text)] lg:hidden"
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
              <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
                <span className="hidden text-[var(--muted)] whitespace-nowrap sm:inline">
                  Project health
                </span>
                <span className="hidden text-[var(--line-strong)] sm:inline" aria-hidden="true">
                  /
                </span>
                <span className="font-semibold text-[var(--text)] whitespace-nowrap truncate">
                  {VIEW_LABELS[activeView]}
                </span>
              </div>
            </div>

            {/* Right Controls: Project Scope Segmented Switch + Refresh + Mobile Theme toggle */}
            <div className="flex items-center gap-2 shrink-0">
              <div
                role="group"
                aria-label="Project scope"
                className="inline-flex items-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] p-0.5"
              >
                {PROJECT_OPTIONS.map((opt) => {
                  const isActive = projectFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={isActive}
                      onClick={() => onProjectFilterChange(opt.id)}
                      className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px] font-medium transition duration-150 whitespace-nowrap shrink-0 ${
                        opt.id === 'ALL' ? '' : 'font-mono'
                      } ${
                        isActive
                          ? 'bg-[var(--accent-surface)] text-[var(--accent-text)] font-semibold'
                          : 'text-[var(--muted)] hover:text-[var(--text-soft)]'
                      }`}
                    >
                      <span className="sm:hidden">{opt.shortLabel}</span>
                      <span className="hidden sm:inline">{opt.label}</span>
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => onThemeModeChange(themeMode === 'dark' ? 'light' : 'dark')}
                aria-label={`Switch to ${themeMode === 'dark' ? 'light' : 'dark'} mode`}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] text-[var(--text-soft)] transition hover:text-[var(--text)] lg:hidden"
              >
                {themeMode === 'dark' ? (
                  <Sun className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Moon className="h-4 w-4" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={onRefresh}
                aria-label="Refresh project health snapshot"
                className="inline-flex h-9 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 text-[12px] font-medium text-[var(--text-soft)] transition duration-150 hover:border-[var(--line-strong)] hover:text-[var(--text)] whitespace-nowrap shrink-0"
              >
                <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            </div>
          </div>

          {/* Mobile View Switcher Strip (scroll-safe, compact single line) */}
          <nav
            aria-label="Mobile view tabs"
            className="flex items-center gap-1 overflow-x-auto border-t border-[var(--line)] px-4 py-1.5 lg:hidden"
          >
            {healthTabs.map((tab) => {
              const isActive = activeView === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onViewChange(tab.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[12px] whitespace-nowrap transition ${
                    isActive
                      ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                      : 'font-medium text-[var(--muted)] hover:text-[var(--text)]'
                  }`}
                >
                  <span>{tab.label}</span>
                  {typeof tab.count === 'number' ? (
                    <span
                      className={`font-mono-num text-[11px] ${
                        tab.urgent ? 'font-semibold text-[var(--danger-text)]' : 'opacity-80'
                      }`}
                    >
                      {tab.count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </header>

        {/* Focused Stage Viewport */}
        <main className="mx-auto w-full max-w-[1180px] flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>

        {/* Quiet Footer */}
        <footer className="border-t border-[var(--line)]">
          <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-2 px-4 py-3 text-[11.5px] text-[var(--muted)] sm:px-6 lg:px-8">
            <span>PC Erwin · Project Health &amp; WIP</span>
            <span className="font-mono-num">
              Snapshot {HEALTH_SNAPSHOT_META.fixedClock}
            </span>
          </div>
        </footer>
      </div>
    </div>
  );
}
