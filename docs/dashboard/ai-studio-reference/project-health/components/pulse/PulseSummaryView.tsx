import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import type {
  CanonicalTaskStatus,
  HealthScopeMetrics,
  ProjectFilter,
} from '../../types/health';
import { CANONICAL_STATUSES, PROJECTS } from '../../data/healthData';
import { computeHealthPulseVerdict } from '../../utils/healthWorkspaceLogic';
import { statusColorClass, statusSwatchClass } from './PulseStatusText';

interface PulseSummaryViewProps {
  metrics: HealthScopeMetrics;
  projectFilter: ProjectFilter;
  onJumpToAttention: (subTab: 'all' | 'decisions' | 'stalls') => void;
  onJumpToProjects: () => void;
  onJumpToRunsByStatus: (status: CanonicalTaskStatus | 'ALL') => void;
}

export function PulseSummaryView({
  metrics,
  projectFilter,
  onJumpToAttention,
  onJumpToProjects,
  onJumpToRunsByStatus,
}: PulseSummaryViewProps) {
  const [hoveredStatus, setHoveredStatus] = useState<CanonicalTaskStatus | null>(null);
  const verdict = computeHealthPulseVerdict(metrics);
  const totalForBar = Math.max(1, metrics.totalTasks);

  const scopeRepo =
    projectFilter === 'ALL'
      ? 'acme/alpha-service · acme/beta-platform'
      : PROJECTS.find((p) => p.key === projectFilter)?.repository ?? '';

  const verdictColor =
    verdict.tone === 'danger'
      ? 'text-[var(--danger-text)]'
      : verdict.tone === 'warning'
        ? 'text-[var(--warning-text)]'
        : 'text-[var(--success-text)]';

  const activeFocusStatus = hoveredStatus;
  const kpiItems: Array<{
    label: string;
    value: string;
    subtext: string;
    toneClass?: string;
    onClick: () => void;
  }> = [
    {
      label: 'Active WIP',
      value: String(metrics.activeWipCount),
      subtext: `${metrics.totalTasks} Tasks · ${metrics.totalRuns} Runs`,
      onClick: () => onJumpToRunsByStatus('ALL'),
    },
    {
      label: 'Waiting decisions',
      value: String(metrics.waitingDecisionsCount),
      subtext: `${metrics.overdueDecisionsCount} overdue (≥24h)`,
      toneClass:
        metrics.overdueDecisionsCount > 0 ? 'text-[var(--danger-text)]' : 'text-[var(--success-text)]',
      onClick: () => onJumpToAttention('decisions'),
    },
    {
      label: 'Stalled workflows',
      value: String(metrics.stalledCount),
      subtext: metrics.stalledCount > 0 ? 'Needs attention' : 'Healthy',
      toneClass:
        metrics.stalledCount > 0 ? 'text-[var(--danger-text)]' : 'text-[var(--success-text)]',
      onClick: () => onJumpToAttention('stalls'),
    },
    {
      label: 'First-pass CI',
      value: `${metrics.firstPassCiPct}%`,
      subtext: `${metrics.firstPassPassedCount} of ${metrics.firstPassVerifiedCount} verified Runs`,
      onClick: () => onJumpToRunsByStatus('ALL'),
    },
    {
      label: 'Merge rate',
      value: `${metrics.mergeRatePct}%`,
      subtext: `${metrics.mergedCount} of ${metrics.completedCount} completed Runs`,
      onClick: () => onJumpToRunsByStatus('Done'),
    },
    {
      label: 'Escalation rate',
      value: `${metrics.escalationRatePct}%`,
      subtext: `${metrics.escalatedRunsCount} of ${metrics.totalRuns} total Runs`,
      onClick: () => onJumpToRunsByStatus('Blocked'),
    },
  ];

  return (
    <div className="stage-enter space-y-10">
      {/* Focused Hero Verdict — ONE clear primary anchor */}
      <section className="flex flex-col gap-6 border-b border-[var(--line)] pb-8 md:flex-row md:items-end md:justify-between">
        <div className="max-w-2xl space-y-2.5">
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--muted)]">
            <span className={`font-semibold ${verdictColor}`}>
              {verdict.tone === 'danger'
                ? 'Attention required'
                : verdict.tone === 'warning'
                  ? 'Watch closely'
                  : 'All clear'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-[12px]">
              {projectFilter === 'ALL' ? 'All projects' : projectFilter}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-[12px]">{scopeRepo}</span>
          </div>

          <h1 className="text-[28px] font-bold leading-[1.15] tracking-tight text-[var(--text)] [text-wrap:balance] sm:text-[34px]">
            {verdict.headline}
          </h1>

          <p className="text-[14.5px] leading-relaxed text-[var(--text-soft)]">
            {verdict.detail}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => onJumpToAttention('all')}
            className="inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2.5 text-[13px] font-semibold text-white transition duration-150 hover:opacity-90 whitespace-nowrap"
          >
            <span>Open Attention queue</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onJumpToProjects}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--panel)] px-4 py-2.5 text-[13px] font-medium text-[var(--text)] transition duration-150 hover:bg-[var(--panel-hover)] whitespace-nowrap"
          >
            Compare projects
          </button>
        </div>
      </section>

      {/* Quiet Hairline KPI Grid (Single-Elevation, Zero Nested Boxes) */}
      <section aria-label="Project health KPI summary">
        <div className="grid grid-cols-2 overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] sm:grid-cols-3 lg:grid-cols-6">
          {kpiItems.map((item, idx) => (
            <button
              key={item.label}
              type="button"
              onClick={item.onClick}
              className={`group flex flex-col items-start justify-start p-4 text-left transition duration-150 hover:bg-[var(--panel-hover)] sm:p-5 ${
                idx > 0 ? 'border-t border-[var(--line)] sm:border-t-0' : ''
              } ${
                idx % 2 === 1 ? 'border-l border-[var(--line)]' : ''
              } ${
                idx >= 2 ? 'border-t border-[var(--line)] lg:border-t-0' : ''
              } ${
                idx % 3 !== 0 ? 'sm:border-l sm:border-[var(--line)]' : 'sm:border-l-0'
              } ${idx > 0 ? 'lg:border-l lg:border-[var(--line)]' : 'lg:border-l-0'}`}
            >
              <span className="text-[12px] font-medium text-[var(--muted)] group-hover:text-[var(--text-soft)]">
                {item.label}
              </span>
              <span className="mt-2 font-mono-num text-[26px] font-bold leading-none tracking-tight text-[var(--text)]">
                {item.value}
              </span>
              <span
                className={`mt-2 font-mono-num text-[11px] leading-snug ${
                  item.toneClass ?? 'text-[var(--muted)]'
                }`}
              >
                {item.subtext}
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* Interactive 8-Status Distribution Lens */}
      <section aria-label="Task status breakdown" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-[16px] font-semibold tracking-tight text-[var(--text)]">
              Task status breakdown
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">
              Select any status to jump straight to those Runs.{' '}
              <span className="font-mono-num text-[var(--text-soft)]">
                {metrics.totalTasks} total
              </span>
            </p>
          </div>
          {activeFocusStatus ? (
            <div className="font-mono-num text-[12.5px] text-[var(--text-soft)]">
              {activeFocusStatus}:{' '}
              <strong className={statusColorClass(activeFocusStatus)}>
                {metrics.statusCounts[activeFocusStatus]}
              </strong>{' '}
              ({Math.round((metrics.statusCounts[activeFocusStatus] / totalForBar) * 100)}%)
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onJumpToRunsByStatus('ALL')}
              className="text-[12.5px] font-medium text-[var(--accent-text)] hover:underline whitespace-nowrap"
            >
              Browse all {metrics.totalRuns} Runs
            </button>
          )}
        </div>

        {/* Clean Proportional Bar */}
        <div
          className="flex h-3 w-full gap-0.5 overflow-hidden rounded-[var(--radius-sm)] bg-[var(--panel-subtle)] p-0.5"
          role="img"
          aria-label={CANONICAL_STATUSES.map((s) => `${s}: ${metrics.statusCounts[s]}`).join(', ')}
        >
          {CANONICAL_STATUSES.map((status) => {
            const count = metrics.statusCounts[status];
            if (count === 0) return null;
            const pct = (count / totalForBar) * 100;
            const dimmed = hoveredStatus !== null && hoveredStatus !== status;
            return (
              <button
                key={status}
                type="button"
                aria-label={`${status}: ${count}`}
                onMouseEnter={() => setHoveredStatus(status)}
                onMouseLeave={() => setHoveredStatus(null)}
                onFocus={() => setHoveredStatus(status)}
                onBlur={() => setHoveredStatus(null)}
                onClick={() => onJumpToRunsByStatus(status)}
                className={`h-full rounded-[2px] ${statusSwatchClass(status)} transition-opacity duration-150 ${
                  dimmed ? 'opacity-25' : 'opacity-100'
                }`}
                style={{ width: `${pct}%` }}
                title={`${status}: ${count}`}
              />
            );
          })}
        </div>

        {/* Quiet 8-Status Unboxed Index */}
        <div className="grid grid-cols-2 gap-x-6 gap-y-2 border-t border-[var(--line)] pt-4 sm:grid-cols-4">
          {CANONICAL_STATUSES.map((status) => {
            const count = metrics.statusCounts[status];
            return (
              <button
                key={status}
                type="button"
                onMouseEnter={() => setHoveredStatus(status)}
                onMouseLeave={() => setHoveredStatus(null)}
                onClick={() => onJumpToRunsByStatus(status)}
                className="flex items-center justify-between rounded-[var(--radius-sm)] px-2 py-1.5 text-[12.5px] transition duration-150 hover:bg-[var(--panel)]"
              >
                <span className={`inline-flex items-center gap-2 ${count > 0 ? 'text-[var(--text-soft)]' : 'text-[var(--muted)]'}`}>
                  <span
                    className={`h-2 w-2 rounded-[2px] ${statusSwatchClass(status)} ${count === 0 ? 'opacity-30' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{status}</span>
                </span>
                <span className={`font-mono-num font-semibold ${count > 0 ? statusColorClass(status) : 'text-[var(--muted)]'}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
