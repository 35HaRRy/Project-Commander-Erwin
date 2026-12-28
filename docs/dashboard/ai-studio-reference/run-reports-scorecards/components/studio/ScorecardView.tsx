import { ArrowUpRight } from 'lucide-react';
import type { ScorecardRow } from '../../types/reports';
import type { ScorecardSubTab } from '../../types/theme';
import { REPORTS_SNAPSHOT_META } from '../../data/reportsData';
import { formatUsd } from '../../utils/reportsLogic';

interface ScorecardViewProps {
  subTab: ScorecardSubTab;
  onSubTabChange: (tab: ScorecardSubTab) => void;
  rows: ScorecardRow[];
  selectedRunKey: string | null;
  onTraceRun: (runKey: string) => void;
  onOpenProposal: () => void;
}

export function ScorecardView({
  subTab,
  onSubTabChange,
  rows,
  selectedRunKey,
  onTraceRun,
  onOpenProposal,
}: ScorecardViewProps) {
  const currentSwap = rows.find((r) => r.swapRole === 'current');
  const proposedSwap = rows.find((r) => r.swapRole === 'proposed');
  const stableRows = rows.filter((r) => !r.swapRole);

  return (
    <div className="view-enter space-y-5">
      {/* Header + Sub-tabs */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">
            Monthly role scorecard — {REPORTS_SNAPSHOT_META.scorecardMonth}
          </h1>
          <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">
            Generated {REPORTS_SNAPSHOT_META.generatedAt} by {REPORTS_SNAPSHOT_META.generatedBy} · {REPORTS_SNAPSHOT_META.scorecardRunsTotal} runs, {REPORTS_SNAPSHOT_META.scorecardMergedTotal} merged PRs ({REPORTS_SNAPSHOT_META.excludedSimulatedRuns} simulated excluded)
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Scorecard views"
          className="inline-flex w-fit items-center gap-0.5 rounded-[var(--radius-md)] bg-[var(--panel-subtle)] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'matrix'}
            onClick={() => onSubTabChange('matrix')}
            className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium transition whitespace-nowrap ${
              subTab === 'matrix'
                ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs border border-[var(--line)]'
                : 'border border-transparent text-[var(--muted)] hover:text-[var(--text)]'
            }`}
          >
            Performance matrix
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'compare'}
            onClick={() => onSubTabChange('compare')}
            className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium transition whitespace-nowrap ${
              subTab === 'compare'
                ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs border border-[var(--line)]'
                : 'border border-transparent text-[var(--muted)] hover:text-[var(--text)]'
            }`}
          >
            Opus vs. Sonnet swap
          </button>
        </div>
      </div>

      {/* Quiet Shadow Agreement Context Line */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--muted)]">
        <span>Shadow agreement:</span>
        <span className="font-mono-num font-medium text-[var(--text-soft)]">
          {REPORTS_SNAPSHOT_META.shadowAgreement.name} ({REPORTS_SNAPSHOT_META.shadowAgreement.engine})
        </span>
        <span aria-hidden="true">·</span>
        <span className="font-mono-num font-semibold text-[var(--success-text)]">
          {REPORTS_SNAPSHOT_META.shadowAgreement.ratio} ({REPORTS_SNAPSHOT_META.shadowAgreement.percentLabel}, {REPORTS_SNAPSHOT_META.shadowAgreement.note})
        </span>
      </div>

      {/* Tab 1: Full Performance Matrix */}
      {subTab === 'matrix' ? (
        <div className="overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)]">
          <div className="table-scroll">
            <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle)] text-[11px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-4 py-3">Role &amp; model</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Runs / Merged</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Cost / Merged</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">First-pass CI</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Review / Findings</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Escalations</th>
                  <th scope="col" className="px-4 py-3">Trace to Run</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {rows.map((row) => {
                  const isCurrent = row.swapRole === 'current';
                  const isProposed = row.swapRole === 'proposed';
                  return (
                    <tr
                      key={row.id}
                      className={`transition-colors ${
                        isCurrent
                          ? 'bg-[var(--warning-surface)]/40'
                          : isProposed
                            ? 'bg-[var(--success-surface)]/40'
                            : 'hover:bg-[var(--panel-subtle)]/60'
                      }`}
                    >
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]">
                          <span className="font-mono-num font-medium text-[var(--text-soft)]">
                            {row.role}
                          </span>
                          {isCurrent ? (
                            <span className="font-medium text-[var(--warning-text)] whitespace-nowrap">
                              · Current default
                            </span>
                          ) : isProposed ? (
                            <span className="font-medium text-[var(--success-text)] whitespace-nowrap">
                              · Proposed (-59% cost · +19pp CI)
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 font-mono-num text-[12.5px] font-semibold text-[var(--text)] whitespace-nowrap">
                          {row.providerModel}{' '}
                          <span className="font-normal text-[var(--muted)]">({row.tierLabel})</span>
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num font-medium text-[var(--text)] whitespace-nowrap">
                        {row.runs} / {row.merged}
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div
                          className={`font-semibold ${
                            isCurrent
                              ? 'text-[var(--warning-text)]'
                              : isProposed
                                ? 'text-[var(--success-text)]'
                                : 'text-[var(--text)]'
                          }`}
                        >
                          {formatUsd(row.costPerMergedPr)}
                        </div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {formatUsd(row.totalCost)} total
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div
                          className={`font-semibold ${
                            isProposed
                              ? 'text-[var(--success-text)]'
                              : isCurrent
                                ? 'text-[var(--warning-text)]'
                                : 'text-[var(--text)]'
                          }`}
                        >
                          {row.firstPassCiPct}%
                        </div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {row.firstPassCiRatio}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="text-[var(--text)]">
                          {row.reviewRoundsAvgLabel}
                          {row.reviewRoundsExact ? (
                            <span className="ml-1 text-[var(--muted)]">({row.reviewRoundsExact})</span>
                          ) : null}
                        </div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {row.findingsBreakdown}, {row.notesCount} notes ({row.findingsTotal})
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="text-[var(--text)]">{row.escalations}</div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {row.escalationsAvgLabel}
                          {row.modelEscalations !== undefined
                            ? ` · ${row.modelEscalations} model`
                            : ''}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-wrap gap-1.5">
                          {row.matchedRuns.map((mr) => {
                            const active = selectedRunKey === mr.runKey;
                            return (
                              <button
                                key={`${row.id}-${mr.runKey}`}
                                type="button"
                                aria-label={`Inspect run ${mr.runKey}`}
                                aria-pressed={active}
                                onClick={() => onTraceRun(mr.runKey)}
                                className={`inline-flex items-center gap-1 rounded-[var(--radius-sm)] border px-2 py-0.5 font-mono-num text-[11px] font-medium transition whitespace-nowrap ${
                                  active
                                    ? 'border-[var(--accent)] bg-[var(--accent-fill)] text-[var(--accent-contrast)]'
                                    : 'border-[var(--line-strong)] bg-[var(--bg)] text-[var(--accent-text)] hover:border-[var(--accent)] hover:bg-[var(--accent-surface)]'
                                }`}
                              >
                                {mr.runKey} · {mr.costLabel}
                                <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                              </button>
                            );
                          })}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* Tab 2: Focused Side-by-Side Swap Comparison */}
      {subTab === 'compare' && currentSwap && proposedSwap ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {[
              { row: currentSwap, label: 'Current default', accent: 'warning' as const },
              { row: proposedSwap, label: 'Proposed default', accent: 'success' as const },
            ].map(({ row, label, accent }) => (
              <div
                key={row.id}
                className={`rounded-[var(--radius-xl)] border bg-[var(--panel)] p-5 space-y-4 ${
                  accent === 'warning' ? 'border-[var(--warning-line)]' : 'border-[var(--success-line)]'
                }`}
              >
                <div>
                  <div
                    className={`text-[11.5px] font-medium ${
                      accent === 'warning' ? 'text-[var(--warning-text)]' : 'text-[var(--success-text)]'
                    }`}
                  >
                    {label} · {row.role}
                  </div>
                  <h2 className="mt-1 font-mono-num text-[16px] font-semibold text-[var(--text)]">
                    {row.providerModel}{' '}
                    <span className="font-normal text-[var(--muted)]">({row.tierLabel})</span>
                  </h2>
                </div>

                <dl className="grid grid-cols-2 gap-4 border-t border-[var(--line)] pt-4">
                  <div>
                    <dt className="text-[11.5px] text-[var(--muted)]">Cost / merged PR</dt>
                    <dd
                      className={`mt-0.5 font-mono-num text-[22px] font-semibold ${
                        accent === 'warning' ? 'text-[var(--warning-text)]' : 'text-[var(--success-text)]'
                      }`}
                    >
                      {formatUsd(row.costPerMergedPr)}
                    </dd>
                    <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                      {formatUsd(row.totalCost)} total
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11.5px] text-[var(--muted)]">First-pass CI</dt>
                    <dd
                      className={`mt-0.5 font-mono-num text-[22px] font-semibold ${
                        accent === 'warning' ? 'text-[var(--warning-text)]' : 'text-[var(--success-text)]'
                      }`}
                    >
                      {row.firstPassCiPct}%
                    </dd>
                    <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                      {row.firstPassCiRatio}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11.5px] text-[var(--muted)]">Runs / merged</dt>
                    <dd className="mt-0.5 font-mono-num text-[15px] font-medium text-[var(--text)]">
                      {row.runs} / {row.merged}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11.5px] text-[var(--muted)]">Escalations</dt>
                    <dd className="mt-0.5 font-mono-num text-[15px] font-medium text-[var(--text)]">
                      {row.escalations} ({row.escalationsAvgLabel})
                    </dd>
                    {row.modelEscalations !== undefined ? (
                      <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                        {row.modelEscalations} model escalation{row.modelEscalations === 1 ? '' : 's'}
                      </dd>
                    ) : null}
                  </div>
                  <div className="col-span-2">
                    <dt className="text-[11.5px] text-[var(--muted)]">Review rounds &amp; findings</dt>
                    <dd className="mt-0.5 font-mono-num text-[13px] text-[var(--text)]">
                      {row.reviewRoundsAvgLabel}
                      {row.reviewRoundsExact ? ` (${row.reviewRoundsExact})` : ''} · {row.findingsBreakdown}, {row.notesCount} notes ({row.findingsTotal} total)
                    </dd>
                  </div>
                </dl>

                <div className="border-t border-[var(--line)] pt-3">
                  <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">
                    Trace matched runs
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {row.matchedRuns.map((mr) => (
                      <button
                        key={`cmp-${row.id}-${mr.runKey}`}
                        type="button"
                        onClick={() => onTraceRun(mr.runKey)}
                        className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--line-strong)] bg-[var(--bg)] px-2.5 py-1 font-mono-num text-[11.5px] font-medium text-[var(--accent-text)] transition hover:border-[var(--accent)] hover:bg-[var(--accent-surface)]"
                      >
                        {mr.runKey} (PR #{mr.prNumber} · {mr.costLabel})
                        <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel-subtle)] px-4 py-3 text-[12.5px]">
            <div className="text-[var(--text-soft)]">
              Other roles reviewed (keep current):{' '}
              {stableRows.map((r, i) => (
                <span key={r.id}>
                  <span className="font-mono-num font-medium text-[var(--text)]">
                    {r.role} ({r.providerModel})
                  </span>
                  {i < stableRows.length - 1 ? ' · ' : ''}
                </span>
              ))}
            </div>
            <button
              type="button"
              onClick={onOpenProposal}
              className="font-medium text-[var(--accent-text)] hover:underline whitespace-nowrap"
            >
              Open PR #204 proposal →
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
