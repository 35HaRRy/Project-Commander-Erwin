import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  CircleDollarSign,
  Clock,
  Eye,
  Gauge,
  LayoutGrid,
  Layers,
  ListChecks,
  Menu,
  Moon,
  Palette,
  RefreshCw,
  RotateCcw,
  Sun,
  X,
} from 'lucide-react';
import type { PreviewState, ProjectFilter } from '../types/budgets';
import {
  PALETTE_OPTIONS,
  type ActiveSection,
  type PaletteId,
  type ThemeMode,
} from '../types/ui';
import { SNAPSHOT_META } from '../data/budgetsData';

interface WorkspaceShellProps {
  activeSection: ActiveSection;
  onSelectSection: (section: ActiveSection) => void;
  projectFilter: ProjectFilter;
  onProjectFilterChange: (next: ProjectFilter) => void;
  previewState: PreviewState;
  onPreviewStateChange: (next: PreviewState) => void;
  onResetPrototype: () => void;
  hasCustomState: boolean;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  palette: PaletteId;
  onPaletteChange: (palette: PaletteId) => void;
  onRefresh: () => void;
  counts: {
    approvals: number;
    timedWaits: number;
    decisions: number;
    attentionAccounts: number;
    paceDecided: boolean;
  };
  children: React.ReactNode;
}

const SECTION_META: Array<{
  id: ActiveSection;
  label: string;
  shortLabel: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  {
    id: 'overview',
    label: 'Overview',
    shortLabel: 'Overview',
    description: 'Compact summary and next actions',
    icon: LayoutGrid,
  },
  {
    id: 'quotas',
    label: 'Quotas & Pace',
    shortLabel: 'Quotas',
    description: 'Measured vs. Estimated provider windows',
    icon: Gauge,
  },
  {
    id: 'decisions',
    label: 'Decisions',
    shortLabel: 'Decisions',
    description: 'Pending gates and weekly pace policy',
    icon: ListChecks,
  },
  {
    id: 'waits',
    label: 'Blocked Waits',
    shortLabel: 'Waits',
    description: 'Reservation inspector and auto-waits',
    icon: Clock,
  },
  {
    id: 'budgets',
    label: 'Budgets',
    shortLabel: 'Budgets',
    description: 'Global, project, and task balances',
    icon: Layers,
  },
];

const PROJECT_OPTIONS: Array<{ value: ProjectFilter; label: string }> = [
  { value: 'ALL', label: 'All' },
  { value: 'ALPHA', label: 'ALPHA' },
  { value: 'BETA', label: 'BETA' },
];

const PREVIEW_OPTIONS: Array<{ id: PreviewState; label: string }> = [
  { id: 'populated', label: 'Populated' },
  { id: 'loading', label: 'Loading' },
  { id: 'empty', label: 'Empty' },
  { id: 'error', label: 'Error' },
  { id: 'stale', label: 'Stale snapshot' },
];

export function WorkspaceShell({
  activeSection,
  onSelectSection,
  projectFilter,
  onProjectFilterChange,
  previewState,
  onPreviewStateChange,
  onResetPrototype,
  hasCustomState,
  themeMode,
  onThemeModeChange,
  palette,
  onPaletteChange,
  onRefresh,
  counts,
  children,
}: WorkspaceShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const appearanceRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (appearanceRef.current && !appearanceRef.current.contains(e.target as Node)) {
        setAppearanceOpen(false);
      }
      if (previewRef.current && !previewRef.current.contains(e.target as Node)) {
        setPreviewOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAppearanceOpen(false);
        setPreviewOpen(false);
        setMobileMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, []);

  const currentMeta =
    SECTION_META.find((s) => s.id === activeSection) ?? SECTION_META[0];

  const getCountLabel = (id: ActiveSection): string | null => {
    if (id === 'decisions') return String(counts.decisions);
    if (id === 'waits') return String(counts.approvals + counts.timedWaits);
    if (id === 'budgets' && counts.attentionAccounts > 0) {
      return `${counts.attentionAccounts}`;
    }
    if (id === 'quotas' && !counts.paceDecided) return '1';
    return null;
  };

  const isAttentionCount = (id: ActiveSection): boolean => {
    if (id === 'budgets') return counts.attentionAccounts > 0;
    if (id === 'quotas') return !counts.paceDecided;
    if (id === 'decisions') return !counts.paceDecided;
    return false;
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)] flex flex-col lg:flex-row">
      {/* Desktop Left Navigation Rail */}
      <aside className="hidden lg:flex lg:w-[232px] lg:shrink-0 lg:flex-col lg:justify-between border-r border-[var(--line)] bg-[var(--panel)] lg:sticky lg:top-0 lg:h-screen">
        <div className="flex flex-col p-4">
          {/* Brand */}
          <div className="flex items-center gap-2.5 px-2 pb-5 border-b border-[var(--line)]">
            <div
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--accent-fill)] text-[12px] font-bold tracking-tight text-[var(--accent-contrast)]"
              aria-hidden="true"
            >
              PE
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-bold leading-tight text-[var(--text)] whitespace-nowrap">
                PC Erwin
              </div>
              <div className="text-[11px] leading-tight text-[var(--muted)] whitespace-nowrap">
                Budgets &amp; Quotas
              </div>
            </div>
          </div>

          {/* Focused Views Nav */}
          <nav aria-label="Workspace sections" className="mt-4 flex flex-col gap-1">
            {SECTION_META.map((item) => {
              const Icon = item.icon;
              const isActive = activeSection === item.id;
              const count = getCountLabel(item.id);
              const needsAttention = isAttentionCount(item.id);

              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onSelectSection(item.id)}
                  className={`group flex w-full items-center justify-between gap-2 rounded-[var(--radius-md)] px-2.5 py-2 text-left text-[13px] transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                      : 'font-medium text-[var(--text-soft)] hover:bg-[var(--panel-muted)] hover:text-[var(--text)]'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        isActive
                          ? 'text-[var(--accent-text)]'
                          : 'text-[var(--muted)] group-hover:text-[var(--text-soft)]'
                      }`}
                    />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {count !== null ? (
                    <span
                      className={`font-mono-num text-[11px] font-medium ${
                        needsAttention
                          ? 'text-[var(--warning-text)]'
                          : 'text-[var(--muted)]'
                      }`}
                    >
                      {count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          {/* Compact Project Scope Hint */}
          <div className="mt-6 border-t border-[var(--line)] pt-4 px-2">
            <div className="text-[11px] font-medium text-[var(--muted)]">
              Snapshot window
            </div>
            <div className="mt-1 font-mono-num text-[11.5px] text-[var(--text-soft)]">
              {previewState === 'stale'
                ? SNAPSHOT_META.staleSnapshotTimestamp
                : SNAPSHOT_META.fixedClock}
            </div>
            <div className="mt-0.5 font-mono-num text-[11px] text-[var(--muted)]">
              Month {SNAPSHOT_META.periodMonth}
            </div>
          </div>
        </div>

        {/* Rail Footer: Theme Quick Toggle + Reset */}
        <div className="border-t border-[var(--line)] p-3 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-1 rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-1">
            <button
              type="button"
              onClick={() => onThemeModeChange('light')}
              aria-pressed={themeMode === 'light'}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] py-1.5 text-[11.5px] font-medium transition-colors ${
                themeMode === 'light'
                  ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              <Sun className="h-3.5 w-3.5" aria-hidden="true" />
              Light
            </button>
            <button
              type="button"
              onClick={() => onThemeModeChange('dark')}
              aria-pressed={themeMode === 'dark'}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] py-1.5 text-[11.5px] font-medium transition-colors ${
                themeMode === 'dark'
                  ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              <Moon className="h-3.5 w-3.5" aria-hidden="true" />
              Dark
            </button>
          </div>

          <div className="flex items-center justify-between px-1 pt-1">
            {PALETTE_OPTIONS.map((opt) => {
              const active = palette === opt.id;
              const swatch = themeMode === 'dark' ? opt.swatchDark : opt.swatchLight;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onPaletteChange(opt.id)}
                  title={`${opt.label} palette`}
                  aria-label={`Use ${opt.label} color palette`}
                  aria-pressed={active}
                  className={`flex h-6 w-6 items-center justify-center rounded-full border transition-transform ${
                    active
                      ? 'scale-110 border-[var(--text)]'
                      : 'border-transparent hover:scale-105'
                  }`}
                >
                  <span
                    className="h-4 w-4 rounded-full"
                    style={{ backgroundColor: swatch }}
                  />
                </button>
              );
            })}
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Compact Sticky Top Bar */}
        <header className="sticky top-0 z-30 border-b border-[var(--line)] bg-[var(--panel)]/92 backdrop-blur-md">
          <div className="mx-auto flex h-14 max-w-[1160px] items-center justify-between gap-3 px-4 sm:px-6">
            {/* Left: Mobile Menu Button + Clean Breadcrumb */}
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                aria-label="Open navigation menu"
                aria-expanded={mobileMenuOpen}
                onClick={() => setMobileMenuOpen((v) => !v)}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] text-[var(--text-soft)] hover:bg-[var(--panel-muted)] lg:hidden"
              >
                {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
              </button>

              <div className="flex min-w-0 items-center gap-2 text-[13px]">
                <span className="font-semibold text-[var(--muted)] whitespace-nowrap lg:hidden">
                  PC Erwin
                </span>
                <span className="hidden font-medium text-[var(--muted)] whitespace-nowrap sm:inline">
                  Budgets &amp; Quotas
                </span>
                <span className="text-[var(--muted)] hidden sm:inline" aria-hidden="true">
                  /
                </span>
                <span className="truncate font-semibold text-[var(--text)]">
                  {currentMeta.label}
                </span>
              </div>
            </div>

            {/* Right: Project Scope + Preview Menu + Appearance Menu (mobile) */}
            <div className="flex shrink-0 items-center gap-2">
              {/* Segmented Project Filter */}
              <div
                role="group"
                aria-label="Filter by project"
                className="hidden sm:flex items-center rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-0.5"
              >
                {PROJECT_OPTIONS.map((opt) => {
                  const active = projectFilter === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onProjectFilterChange(opt.value)}
                      className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px] font-medium whitespace-nowrap transition-colors ${
                        active
                          ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                          : 'text-[var(--muted)] hover:text-[var(--text)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {/* Preview State Popover Menu */}
              <div className="relative" ref={previewRef}>
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={previewOpen}
                  onClick={() => {
                    setPreviewOpen((v) => !v);
                    setAppearanceOpen(false);
                  }}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
                    previewState === 'stale'
                      ? 'border-[var(--warning-line)] bg-[var(--warning-surface)] text-[var(--warning-text)]'
                      : previewState === 'error'
                        ? 'border-[var(--danger-line)] bg-[var(--danger-surface)] text-[var(--danger-text)]'
                        : 'border-[var(--line)] bg-[var(--panel)] text-[var(--text-soft)] hover:bg-[var(--panel-muted)]'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="hidden md:inline">
                    {PREVIEW_OPTIONS.find((p) => p.id === previewState)?.label ?? 'Preview'}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                </button>

                {previewOpen ? (
                  <div
                    role="menu"
                    aria-label="Prototype preview state"
                    className="absolute right-0 mt-2 w-52 rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--panel)] p-1.5 shadow-lg z-50"
                  >
                    <div className="px-2.5 py-1.5 text-[11px] font-medium text-[var(--muted)]">
                      Preview state
                    </div>
                    {PREVIEW_OPTIONS.map((opt) => {
                      const active = previewState === opt.id;
                      return (
                        <button
                          key={opt.id}
                          role="menuitemradio"
                          aria-checked={active}
                          type="button"
                          onClick={() => {
                            onPreviewStateChange(opt.id);
                            setPreviewOpen(false);
                          }}
                          className={`flex w-full items-center justify-between rounded-[var(--radius-sm)] px-2.5 py-2 text-[12.5px] transition-colors ${
                            active
                              ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                              : 'text-[var(--text-soft)] hover:bg-[var(--panel-muted)]'
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                        </button>
                      );
                    })}
                    <div className="my-1 border-t border-[var(--line)]" />
                    <button
                      role="menuitem"
                      type="button"
                      onClick={() => {
                        onRefresh();
                        setPreviewOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 text-[12.5px] text-[var(--text-soft)] hover:bg-[var(--panel-muted)]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      Refresh snapshot
                    </button>
                    {hasCustomState ? (
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => {
                          onResetPrototype();
                          setPreviewOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 text-[12.5px] text-[var(--text-soft)] hover:bg-[var(--panel-muted)]"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        Reset prototype
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Appearance Popover (always accessible on mobile; also handy on desktop) */}
              <div className="relative lg:hidden" ref={appearanceRef}>
                <button
                  type="button"
                  aria-label="Theme and color palette"
                  aria-expanded={appearanceOpen}
                  onClick={() => {
                    setAppearanceOpen((v) => !v);
                    setPreviewOpen(false);
                  }}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] text-[var(--text-soft)] hover:bg-[var(--panel-muted)]"
                >
                  <Palette className="h-4 w-4" aria-hidden="true" />
                </button>

                {appearanceOpen ? (
                  <div className="absolute right-0 mt-2 w-56 rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--panel)] p-3 shadow-lg z-50 space-y-3">
                    <div>
                      <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">
                        Appearance
                      </div>
                      <div className="flex items-center gap-1 rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-1">
                        <button
                          type="button"
                          onClick={() => onThemeModeChange('light')}
                          aria-pressed={themeMode === 'light'}
                          className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] py-1.5 text-[12px] font-medium ${
                            themeMode === 'light'
                              ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                              : 'text-[var(--muted)]'
                          }`}
                        >
                          <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                          Light
                        </button>
                        <button
                          type="button"
                          onClick={() => onThemeModeChange('dark')}
                          aria-pressed={themeMode === 'dark'}
                          className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] py-1.5 text-[12px] font-medium ${
                            themeMode === 'dark'
                              ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                              : 'text-[var(--muted)]'
                          }`}
                        >
                          <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                          Dark
                        </button>
                      </div>
                    </div>

                    <div>
                      <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">
                        Accent color
                      </div>
                      <div className="flex items-center justify-between gap-1">
                        {PALETTE_OPTIONS.map((opt) => {
                          const active = palette === opt.id;
                          const swatch = themeMode === 'dark' ? opt.swatchDark : opt.swatchLight;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => onPaletteChange(opt.id)}
                              aria-label={`Use ${opt.label} color palette`}
                              aria-pressed={active}
                              className={`flex h-8 w-8 items-center justify-center rounded-full border ${
                                active ? 'border-[var(--text)]' : 'border-transparent'
                              }`}
                            >
                              <span
                                className="h-5 w-5 rounded-full"
                                style={{ backgroundColor: swatch }}
                              />
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {/* Mobile Drawer Navigation */}
          {mobileMenuOpen ? (
            <div className="border-t border-[var(--line)] bg-[var(--panel)] px-4 py-3 lg:hidden space-y-3">
              {/* Project filter inside mobile menu */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-[var(--muted)]">Project</span>
                <div
                  role="group"
                  aria-label="Filter by project"
                  className="flex items-center rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-0.5"
                >
                  {PROJECT_OPTIONS.map((opt) => {
                    const active = projectFilter === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => onProjectFilterChange(opt.value)}
                        className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap ${
                          active
                            ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                            : 'text-[var(--muted)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <nav aria-label="Mobile workspace sections" className="grid grid-cols-1 gap-1">
                {SECTION_META.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeSection === item.id;
                  const count = getCountLabel(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => {
                        onSelectSection(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-[var(--radius-md)] px-3 py-2.5 text-left text-[13.5px] ${
                        isActive
                          ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                          : 'font-medium text-[var(--text-soft)] hover:bg-[var(--panel-muted)]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon className="h-4 w-4 shrink-0" />
                        <span>{item.label}</span>
                      </span>
                      {count !== null ? (
                        <span className="font-mono-num text-[12px] text-[var(--muted)]">
                          {count}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </nav>
            </div>
          ) : null}
        </header>

        {/* Compact Mobile Sub-nav Strip (quick 1-tap switching between views) */}
        <div className="border-b border-[var(--line)] bg-[var(--bg)] lg:hidden">
          <div className="table-scroll flex items-center gap-1 px-4 py-2">
            {SECTION_META.map((item) => {
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onSelectSection(item.id)}
                  className={`shrink-0 rounded-[var(--radius-md)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
                    isActive
                      ? 'bg-[var(--accent-fill)] text-[var(--accent-contrast)]'
                      : 'text-[var(--muted)] hover:bg-[var(--panel-muted)] hover:text-[var(--text)]'
                  }`}
                >
                  {item.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        {/* Main Stage Content */}
        <main className="mx-auto w-full max-w-[1160px] flex-1 px-4 py-6 sm:px-6 lg:py-8">
          {children}
        </main>

        {/* Quiet minimal footer */}
        <footer className="border-t border-[var(--line)]">
          <div className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-2 px-4 py-3 text-[12px] text-[var(--muted)] sm:px-6">
            <span className="inline-flex items-center gap-1.5">
              <CircleDollarSign className="h-3.5 w-3.5" aria-hidden="true" />
              PC Erwin · Local synthetic sample data
            </span>
            <span className="font-mono-num">
              Day UTC {SNAPSHOT_META.dayUtc} · Month {SNAPSHOT_META.periodMonth}
            </span>
          </div>
        </footer>
      </div>
    </div>
  );
}
