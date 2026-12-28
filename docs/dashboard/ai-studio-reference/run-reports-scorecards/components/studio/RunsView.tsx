import { ArrowUpRight } from 'lucide-react';
import type { RunReport, UsageBreakdownRow } from '../../types/reports';
import type { RunsSubTab } from '../../types/theme';
import { formatUsd } from '../../utils/reportsLogic';

interface RunsViewProps {
  subTab: RunsSubTab;
  onSubTabChange: (tab: RunsSubTab) => void;
  runs: RunReport[];
  roleUsage: UsageBreakdownRow[];
  modelUsage: UsageBreakdownRow[];
  totalCost: number;
  selectedRunKey: string | null;
  onInspectRun: (runKey: string) => void;
}

const SUB_TABS: Array<{ id: RunsSubTab; label: string }> = [
  { id: 'list', label: 'All runs' },
  { id: 'roles', label: 'Usage by role' },
  { id: 'models', label: 'Usage by model' },
];

export function RunsView({
  subTab,
  onSubTabChange,
  runs,
  roleUsage,
  modelUsage,
  totalCost,
  selectedRunKey,
  onInspectRun,
}: RunsViewProps) {
  const safeTotal = Math.max(0.01, totalCost);

  return (
    <div className="view-enter space-y-5">
      {/* Header + Sub-tabs */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">
            Runs &amp; usage
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--muted)]">
            {runs.length} run{runs.length === 1 ? '' : 's'} sorted by highest cost · Click any run to open its PR evidence and step breakdown
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Runs and usage views"
          className="inline-flex w-fit items-center gap-0.5 rounded-[var(--radius-md)] bg-[var(--panel-subtle)] p-1"
        >
          {SUB_TABS.map((tab) => {
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSubTabChange(tab.id)}
                className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium transition whitespace-nowrap ${
                  active
                    ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs border border-[var(--line)]'
                    : 'border border-transparent text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab 1: Task Statistics & Run Reports */}
      {subTab === 'list' ? (
        <div className="overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)]">
          <div className="table-scroll">
            <table className="w-full min-w-[740px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle)] text-[11px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-4 py-3">Run &amp; branch</th>
                  <th scope="col" className="px-3 py-3">Outcome &amp; model</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Cost &amp; tokens</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Human wait</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Review / CI</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Duration</th>
                  <th scope="col" className="px-4 py-3 text-right whitespace-nowrap">Evidence</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {runs.map((run) => {
                  const isSelected = selectedRunKey === run.runKey;
                  return (
                    <tr
                      key={run.runKey}
                      onClick={() => onInspectRun(run.runKey)}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-[var(--accent-surface)]/70'
                          : 'hover:bg-[var(--panel-subtle)]/70'
                      }`}
                    >
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num font-semibold text-[var(--text)] whitespace-nowrap">
                            {run.runKey}
                          </span>
                          <span className="font-mono-num text-[11px] text-[var(--accent-text)]">
                            {run.projectKey}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono-num text-[11px] text-[var(--muted)] whitespace-nowrap">
                          PR #{run.prNumber} · {run.branch}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span
                            className={`text-[12px] font-medium ${
                              run.outcome === 'merged'
                                ? 'text-[var(--success-text)]'
                                : 'text-[var(--danger-text)]'
                            }`}
                          >
                            {run.outcomeLabel}
                          </span>
                          {run.riskBadge ? (
                            <>
                              <span className="text-[var(--muted)]" aria-hidden="true">·</span>
                              <span className="text-[11.5px] font-medium text-[var(--warning-text)]">
                                {run.riskBadge}
                              </span>
                            </>
                          ) : null}
                        </div>
                        <div className="mt-0.5 font-mono-num text-[11px] text-[var(--muted)] whitespace-nowrap">
                          {run.modelLabel} · {run.effort}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="font-semibold text-[var(--text)]">
                          {formatUsd(run.cost)}
                        </div>
                        <div className="text-[11px] text-[var(--muted)]">{run.tokensLabel}</div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <span
                          className={
                            run.humanWaitingTimeMs >= 3 * 3_600_000
                              ? 'font-medium text-[var(--warning-text)]'
                              : 'text-[var(--text-soft)]'
                          }
                        >
                          {run.humanWaitingTimeLabel}
                        </span>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="text-[var(--text)]">
                          {run.reviewRounds} rev · {run.ciRuns} CI
                        </div>
                        <div
                          className={`text-[11px] ${
                            run.firstPassCi
                              ? 'text-[var(--success-text)]'
                              : 'text-[var(--warning-text)]'
                          }`}
                        >
                          {run.firstPassCi ? '1st-pass pass' : `${run.ciFailures} CI fail`}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="text-[var(--text-soft)]">{run.durationLabel}</div>
                        <div className="text-[11px] text-[var(--muted)]">
                          lead {run.leadTimeLabel}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-right align-top whitespace-nowrap">
                        <button
                          type="button"
                          aria-label={`Inspect run ${run.runKey}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onInspectRun(run.runKey);
                          }}
                          className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--line-strong)] bg-[var(--bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-text)] transition hover:border-[var(--accent)] hover:bg-[var(--accent-surface)]"
                        >
                          Inspect
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* Tab 2: Usage by role */}
      {subTab === 'roles' ? (
        <UsageBreakdownTable
          caption="Cost and token distribution aggregated by agent role across filtered Runs."
          rows={roleUsage}
          totalCost={safeTotal}
        />
      ) : null}

      {/* Tab 3: Usage by model */}
      {subTab === 'models' ? (
        <UsageBreakdownTable
          caption="Provider and model cost share across filtered Runs."
          rows={modelUsage}
          totalCost={safeTotal}
        />
      ) : null}
    </div>
  );
}

function UsageBreakdownTable({
  caption,
  rows,
  totalCost,
}: {
  caption: string;
  rows: UsageBreakdownRow[];
  totalCost: number;
}) {
  return (
    <div className="overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)]">
      <div className="border-b border-[var(--line)] px-4 py-3 text-[12.5px] text-[var(--muted)] sm:px-5">
        {caption}
      </div>
      <div className="table-scroll">
        <table className="w-full min-w-[460px] border-collapse text-left text-[13px]">
          <thead>
            <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle)] text-[11px] font-medium text-[var(--muted)]">
              <th scope="col" className="px-4 py-2.5 sm:px-5">Name</th>
              <th scope="col" className="px-3 py-2.5">Share</th>
              <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">Runs</th>
              <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">Tokens</th>
              <th scope="col" className="px-4 py-2.5 text-right whitespace-nowrap sm:px-5">Cost</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {rows.map((row) => {
              const pct = Math.min(100, Math.round((row.cost / totalCost) * 100));
              return (
                <tr key={row.label} className="hover:bg-[var(--panel-subtle)]/60">
                  <td className="px-4 py-3.5 font-mono-num font-medium text-[var(--text)] whitespace-nowrap sm:px-5">
                    {row.label}
                  </td>
                  <td className="px-3 py-3.5 w-[35%]">
                    <div className="flex items-center gap-3">
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--panel-subtle)]">
                        <div
                          className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="font-mono-num text-[11.5px] text-[var(--muted)] w-9 text-right">
                        {pct}%
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-3.5 text-right font-mono-num text-[var(--text-soft)]">
                    {row.runs}
                  </td>
                  <td className="px-3 py-3.5 text-right font-mono-num text-[var(--text-soft)]">
                    {row.tokensLabel}
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono-num font-semibold text-[var(--text)] sm:px-5">
                    {formatUsd(row.cost)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
