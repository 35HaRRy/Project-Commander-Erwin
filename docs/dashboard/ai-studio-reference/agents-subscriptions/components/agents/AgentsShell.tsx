import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  ClipboardList,
  GitPullRequest,
  KeyRound,
  Menu,
  Moon,
  RefreshCw,
  RotateCcw,
  Sun,
  X,
} from 'lucide-react';
import type { AgentsPreviewState } from '../../types/agents';
import { INITIAL_FIXED_CLOCK } from '../../data/agentsData';

interface AgentsShellProps {
  children: React.ReactNode;
  activeTab: 'subscriptions' | 'roles' | 'history';
  onTabChange: (tab: 'subscriptions' | 'roles' | 'history') => void;
  accountsCount: number;
  availableCount: number;
  hasOverrides: boolean;
  routingPrsCount: number;
  previewState: AgentsPreviewState;
  onPreviewStateChange: (next: AgentsPreviewState) => void;
  operatorActor: string;
  onOperatorActorChange: (next: string) => void;
  projectKeyInput: string;
  onProjectKeyInputChange: (next: string) => void;
  onLoadProject: () => void;
  onRefresh: () => void;
  onReset: () => void;
  hasCustomState: boolean;
  onWorkspaceNavClick: (label: string) => void;
}

const PRIMARY_NAV = [
  { id: 'human-queue', label: 'Human queue', icon: ClipboardList, active: false },
  { id: 'project-health', label: 'Project health', icon: Activity, active: false },
  { id: 'agents-subscriptions', label: 'Agents & Subscriptions', icon: Bot, active: true },
] as const;

const PREVIEW_STATES: Array<{ id: AgentsPreviewState; label: string }> = [
  { id: 'populated', label: 'Populated' },
  { id: 'loading', label: 'Loading' },
  { id: 'empty', label: 'Empty / Setup required' },
  { id: 'error', label: 'Error' },
  { id: 'stale', label: 'Stale settings' },
];

export function AgentsShell({
  children,
  activeTab,
  onTabChange,
  accountsCount,
  availableCount,
  hasOverrides,
  routingPrsCount,
  previewState,
  onPreviewStateChange,
  operatorActor,
  onOperatorActorChange,
  projectKeyInput,
  onProjectKeyInputChange,
  onLoadProject,
  onRefresh,
  onReset,
  hasCustomState,
  onWorkspaceNavClick,
}: AgentsShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>('dark');

  useEffect(() => {
    const root = document.documentElement;
    if (themeMode === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [themeMode]);

  const tabs: Array<{ id: 'subscriptions' | 'roles' | 'history'; label: string; count?: number }> = [
    { id: 'subscriptions', label: 'Subscription accounts', count: availableCount },
    { id: 'roles', label: 'Role assignments', count: hasOverrides ? 1 : 0 },
    { id: 'history', label: 'Routing PR history', count: routingPrsCount },
  ];

  const renderSidebar = (onSelectClose?: () => void) => (
    <div className="flex h-full flex-col justify-between gap-6 p-4">
      <div className="space-y-6">
        {/* Brand */}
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
              aria-label="Close menu"
              className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] text-[var(--muted)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {/* View Tabs */}
        <nav aria-label="Settings views" className="space-y-1">
          <div className="px-2 pb-1 text-[11px] font-medium text-[var(--muted)]">
            Control plane
          </div>
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  onTabChange(tab.id);
                  onSelectClose?.();
                }}
                className={`flex w-full items-center justify-between rounded-[var(--radius-md)] px-2.5 py-2 text-[13px] transition duration-150 ${
                  isActive
                    ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                    : 'font-medium text-[var(--text-soft)] hover:bg-[var(--panel-hover)] hover:text-[var(--text)]'
                }`}
              >
                <span className="whitespace-nowrap">{tab.label}</span>
                {typeof tab.count === 'number' && tab.count > 0 ? (
                  <span
                    className={`font-mono-num text-[11.5px] ${
                      isActive ? 'text-[var(--accent-text)]' : 'text-[var(--muted)]'
                    }`}
                  >
                    {tab.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Primary Navigation Links */}
        <nav aria-label="Primary navigation" className="space-y-1 border-t border-[var(--line)] pt-4">
          <div className="px-2 pb-1 text-[11px] font-medium text-[var(--muted)]">
            Supervision dashboard
          </div>
          {PRIMARY_NAV.map((item) => {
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
                  className="flex items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-1.5 text-[12.5px] font-semibold text-[var(--text)]"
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
                className="flex items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--muted)] hover:bg-[var(--panel-hover)] hover:text-[var(--text-soft)]"
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="whitespace-nowrap">{item.label}</span>
              </a>
            );
          })}
        </nav>
      </div>

      {/* Operator Actor & Prototype Preview State */}
      <div className="space-y-4 border-t border-[var(--line)] pt-4 text-[12px]">
        <div className="space-y-1.5">
          <label htmlFor="operator-actor-input" className="block text-[11px] font-medium text-[var(--muted)]">
            Operator actor (Audit log)
          </label>
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--muted)]" aria-hidden="true" />
            <input
              id="operator-actor-input"
              type="text"
              value={operatorActor}
              onChange={(e) => onOperatorActorChange(e.target.value)}
              className="w-full rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--bg)] py-1.5 pl-8 pr-2.5 font-mono text-[11.5px] text-[var(--text)] focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="sidebar-preview-state" className="block text-[11px] font-medium text-[var(--muted)]">
            Prototype preview state
          </label>
          <select
            id="sidebar-preview-state"
            value={previewState}
            onChange={(e) => {
              onPreviewStateChange(e.target.value as AgentsPreviewState);
              onSelectClose?.();
            }}
            className="w-full rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--bg)] px-2 py-1.5 text-[11.5px] text-[var(--text)]"
          >
            {PREVIEW_STATES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
          {hasCustomState ? (
            <button
              type="button"
              onClick={() => {
                onReset();
                onSelectClose?.();
              }}
              className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              Reset custom state
            </button>
          ) : null}
        </div>

        <div className="font-mono-num text-[10.5px] text-[var(--muted)]">
          Fixed clock: {INITIAL_FIXED_CLOCK.replace('T', ' ').replace('Z', ' UTC')}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen w-full overflow-x-hidden bg-[var(--bg)] text-[var(--text)]">
      {/* Desktop Rail */}
      <aside className="hidden lg:flex lg:w-[240px] lg:shrink-0 lg:flex-col lg:border-r lg:border-[var(--line)] lg:bg-[var(--rail, #0b1120)] lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto">
        {renderSidebar()}
      </aside>

      {/* Mobile Menu Drawer */}
      {mobileMenuOpen ? (
        <div
          className="fixed inset-0 z-50 flex lg:hidden bg-black/60 backdrop-blur-[2px]"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Navigation menu"
            onClick={(e) => e.stopPropagation()}
            className="h-full w-[280px] max-w-[85vw] overflow-y-auto border-r border-[var(--line)] bg-[var(--rail, #0b1120)]"
          >
            {renderSidebar(() => setMobileMenuOpen(false))}
          </div>
        </div>
      ) : null}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Header */}
        <header className="sticky top-0 z-30 border-b border-[var(--line)] bg-[var(--bg)]/90 backdrop-blur-md">
          <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label="Open menu"
                className="flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] text-[var(--text)] lg:hidden"
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
              <div>
                <h1 className="text-[15px] font-bold tracking-tight text-[var(--text)] sm:text-[17px]">
                  Agents &amp; Subscriptions
                </h1>
                <p className="text-[11.5px] text-[var(--muted)]">
                  Automated software delivery control plane · Provider connections &amp; role policies
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5">
              {/* Active Project Scope Input */}
              <div className="flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1">
                <span className="font-mono text-[11px] text-[var(--muted)]">Project:</span>
                <input
                  type="text"
                  value={projectKeyInput}
                  onChange={(e) => onProjectKeyInputChange(e.target.value)}
                  className="w-16 bg-transparent font-mono text-[12px] font-bold uppercase text-[var(--text)] focus:outline-hidden"
                  aria-label="Project scope Jira key"
                />
                <button
                  type="button"
                  onClick={onLoadProject}
                  className="rounded-[var(--radius-sm)] bg-[var(--accent-surface)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--accent-text)] hover:opacity-80 whitespace-nowrap"
                >
                  Load
                </button>
              </div>

              <button
                type="button"
                onClick={() => setThemeMode(themeMode === 'dark' ? 'light' : 'dark')}
                aria-label="Toggle theme mode"
                className="flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] text-[var(--text-soft)] hover:text-[var(--text)]"
              >
                {themeMode === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>

              <button
                type="button"
                onClick={onRefresh}
                aria-label="Refresh subscriptions"
                className="inline-flex h-9 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-3 text-[12px] font-medium text-[var(--text-soft)] hover:border-[var(--line-strong)] hover:text-[var(--text)] whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            </div>
          </div>
        </header>

        {/* Viewport content */}
        <main className="mx-auto w-full max-w-[1200px] flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>

        <footer className="border-t border-[var(--line)] px-4 py-3 text-[11.5px] text-[var(--muted)] sm:px-6 lg:px-8">
          <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-2">
            <span>PC Erwin Supervision Dashboard · Agents &amp; Subscriptions</span>
            <span className="font-mono-num">Fixed clock: {INITIAL_FIXED_CLOCK}</span>
          </div>
        </footer>
      </div>
    </div>
  );
}
