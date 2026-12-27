import { ExternalLink, Search, X } from 'lucide-react';
import type { CanonicalTaskStatus, DeliveryRunRecord } from '../../types/health';
import type { RunsSortKey, RunsSubTab } from '../../types/healthWorkspace';
import { CANONICAL_STATUSES } from '../../data/healthData';
import {
  computeRunsSubTabCounts,
  filterRunsByQuery,
  filterRunsByStatus,
  filterRunsBySubTab,
  sortDeliveryRuns,
} from '../../utils/healthWorkspaceLogic';
import { PulseOutcomeText, PulseStatusLabel } from './PulseStatusText';

interface PulseRunsViewProps {
  runs: DeliveryRunRecord[];
  subTab: RunsSubTab;
  onSubTabChange: (next: RunsSubTab) => void;
  statusFilter: CanonicalTaskStatus | 'ALL';
  onStatusFilterChange: (next: CanonicalTaskStatus | 'ALL') => void;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  sortKey: RunsSortKey;
  onSortKeyChange: (next: RunsSortKey) => void;
  onOpenDeliveryTask: (run: DeliveryRunRecord) => void;
}

export function PulseRunsView({
  runs,
  subTab,
  onSubTabChange,
  statusFilter,
  onStatusFilterChange,
  searchQuery,
  onSearchQueryChange,
  sortKey,
  onSortKeyChange,
  onOpenDeliveryTask,
}: PulseRunsViewProps) {
  const counts = computeRunsSubTabCounts(runs);

  const visibleRuns = sortDeliveryRuns(
    filterRunsByQuery(
      filterRunsByStatus(filterRunsBySubTab(runs, subTab), statusFilter),
      searchQuery
    ),
    sortKey
  );

  const subTabs: Array<{ id: RunsSubTab; label: string; count: number }> = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'wip', label: 'Active WIP', count: counts.wip },
    { id: 'attention', label: 'Needs review', count: counts.attention },
    { id: 'completed', label: 'Completed', count: counts.completed },
  ];

  const hasFilters = statusFilter !== 'ALL' || searchQuery.trim() !== '' || subTab !== 'all';

  return (
    <div className="stage-enter space-y-5">
      {/* Header & Sub-Tabs */}
      <div className="flex flex-col gap-4 border-b border-[var(--line)] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)]">
            Delivery outcomes &amp; Runs
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Task execution statuses, CI pass posture, pull requests, and escalation counts.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Run view filter"
          className="inline-flex flex-wrap items-center gap-1 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] p-1 self-start sm:self-auto"
        >
          {subTabs.map((tab) => {
            const isActive = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  onSubTabChange(tab.id);
                  if (statusFilter !== 'ALL') onStatusFilterChange('ALL');
                }}
                className={`inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[12px] transition duration-150 whitespace-nowrap ${
                  isActive
                    ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                    : 'font-medium text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono-num text-[11px] opacity-75">{tab.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Compact Toolbar: Search, Status Dropdown, Sort */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 sm:max-w-xs">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--muted)]"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder="Filter by key, step, or PR..."
            aria-label="Filter delivery runs"
            className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] py-2 pl-9 pr-8 text-[12.5px] text-[var(--text)] placeholder:text-[var(--muted)] transition hover:border-[var(--line-strong)]"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => onSearchQueryChange('')}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)] hover:text-[var(--text)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="runs-status-filter" className="sr-only">
            Filter by status
          </label>
          <select
            id="runs-status-filter"
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as CanonicalTaskStatus | 'ALL')}
            className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-2 text-[12px] font-medium text-[var(--text)] transition hover:border-[var(--line-strong)]"
          >
            <option value="ALL">All statuses</option>
            {CANONICAL_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          <label htmlFor="runs-sort-select" className="sr-only">
            Sort runs
          </label>
          <select
            id="runs-sort-select"
            value={sortKey}
            onChange={(e) => onSortKeyChange(e.target.value as RunsSortKey)}
            className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-2 text-[12px] font-medium text-[var(--text)] transition hover:border-[var(--line-strong)]"
          >
            <option value="updated">Sort: Latest updated</option>
            <option value="jiraKey">Sort: Jira key</option>
            <option value="escalations">Sort: Escalations</option>
            <option value="status">Sort: Status</option>
          </select>

          {hasFilters ? (
            <button
              type="button"
              onClick={() => {
                onSubTabChange('all');
                onStatusFilterChange('ALL');
                onSearchQueryChange('');
              }}
              className="text-[12px] font-medium text-[var(--accent-text)] hover:underline whitespace-nowrap px-1"
            >
              Clear filters
            </button>
          ) : null}
        </div>
      </div>

      {/* Runs Table */}
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]">
        {visibleRuns.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
            <div className="text-[14px] font-semibold text-[var(--text)]">
              No matching Runs
            </div>
            <p className="text-[13px] text-[var(--muted)]">
              Adjust your search, status filter, or project scope to see delivery records.
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="w-full min-w-[880px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle)] text-[11.5px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-4 py-3">Task &amp; Project</th>
                  <th scope="col" className="px-3 py-3">Status &amp; Step</th>
                  <th scope="col" className="px-3 py-3">First-pass CI</th>
                  <th scope="col" className="px-3 py-3">Outcome</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Escalations</th>
                  <th scope="col" className="px-3 py-3">PR</th>
                  <th scope="col" className="px-3 py-3 whitespace-nowrap">Updated</th>
                  <th scope="col" className="px-4 py-3 text-right whitespace-nowrap">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {visibleRuns.map((run) => {
                  const isAttention = run.status === 'Blocked' || run.status === 'Failed';
                  return (
                    <tr
                      key={run.id}
                      className={`transition-colors duration-150 ${
                        isAttention
                          ? 'bg-[var(--danger-surface)]/35 hover:bg-[var(--danger-surface)]/55'
                          : 'hover:bg-[var(--panel-hover)]'
                      }`}
                    >
                      <td className="px-4 py-3 align-top whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-semibold text-[var(--text)]">
                            {run.jiraKey}
                          </span>
                          <span className="font-mono text-[11.5px] text-[var(--muted)]">
                            Run {run.run}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
                          {run.projectKey}
                        </div>
                      </td>

                      <td className="px-3 py-3 align-top whitespace-nowrap">
                        <div>
                          <PulseStatusLabel status={run.status} />
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
                          {run.currentStep}
                        </div>
                      </td>

                      <td className="px-3 py-3 align-top whitespace-nowrap">
                        {run.firstPassCi === true ? (
                          <div>
                            <span className="text-[12px] font-medium text-[var(--success-text)]">
                              First pass
                            </span>
                            <div className="mt-0.5 font-mono-num text-[11px] text-[var(--muted)]">
                              {run.ciRuns} run · {run.ciFailures} fail
                            </div>
                          </div>
                        ) : run.firstPassCi === false ? (
                          <div>
                            <span className="text-[12px] font-medium text-[var(--warning-text)]">
                              Retried
                            </span>
                            <div className="mt-0.5 font-mono-num text-[11px] text-[var(--muted)]">
                              {run.ciRuns} runs · {run.ciFailures} fail
                            </div>
                          </div>
                        ) : (
                          <span className="font-mono text-[var(--muted)]">—</span>
                        )}
                      </td>

                      <td className="px-3 py-3 align-top whitespace-nowrap">
                        <PulseOutcomeText outcome={run.outcome} />
                      </td>

                      <td className="px-3 py-3 text-right align-top font-mono-num whitespace-nowrap">
                        <span
                          className={
                            run.escalations > 0
                              ? 'font-semibold text-[var(--warning-text)]'
                              : 'text-[var(--muted)]'
                          }
                        >
                          {run.escalations}
                        </span>
                      </td>

                      <td className="px-3 py-3 align-top">
                        {run.prNumber ? (
                          <div className="min-w-0">
                            <span className="font-mono font-semibold text-[var(--pr-text)] whitespace-nowrap">
                              #{run.prNumber}
                            </span>{' '}
                            <span className="text-[12px] text-[var(--text-soft)]">
                              {run.prTitle}
                            </span>
                          </div>
                        ) : (
                          <span className="font-mono text-[var(--muted)]">—</span>
                        )}
                      </td>

                      <td className="px-3 py-3 align-top font-mono-num text-[11.5px] text-[var(--muted)] whitespace-nowrap">
                        {run.updatedAt}
                      </td>

                      <td className="px-4 py-3 text-right align-top whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onOpenDeliveryTask(run)}
                          className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-text)] transition hover:border-[var(--accent-line)] hover:bg-[var(--accent-surface)] whitespace-nowrap"
                        >
                          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>Open Task</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
