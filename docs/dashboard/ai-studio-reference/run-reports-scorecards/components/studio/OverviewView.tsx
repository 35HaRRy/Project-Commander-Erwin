import { useState } from 'react';
import { ArrowRight, ChevronDown, ChevronRight } from 'lucide-react';
import type {
  ReportsSummary,
  RoutingProposal,
  RunReport,
} from '../../types/reports';
import type { StudioView } from '../../types/theme';
import { REPORTS_SNAPSHOT_META } from '../../data/reportsData';
import { formatUsd } from '../../utils/reportsLogic';

interface OverviewViewProps {
  summary: ReportsSummary;
  runs: RunReport[];
  proposal: RoutingProposal;
  onInspectRun: (runKey: string) => void;
  onNavigateView: (view: StudioView, compareTab?: boolean) => void;
}

export function OverviewView({
  summary,
  runs,
  proposal,
  onInspectRun,
  onNavigateView,
}: OverviewViewProps) {
  const [snapshotOpen, setSnapshotOpen] = useState(false);

  return (
    <div className="view-enter space-y-6">
      {/* Page Title */}
      <div className="flex flex-col gap-1">
        <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)] sm:text-[24px] text-balance">
          Delivery performance overview
        </h1>
        <p className="text-[13.5px] text-[var(--muted)]">
          {summary.runsCount} runs · {formatUsd(summary.totalCost)} total API-equivalent spend · {summary.totalTokensLabel} ({summary.inputTokensLabel} / {summary.outputTokensLabel})
        </p>
      </div>

      {/* Airy 4-Column Hairline KPI Strip (Single elevation, zero pill clutter) */}
      <section
        aria-label="Run report summary KPIs"
        className="grid grid-cols-2 divide-y divide-[var(--line)] overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)] lg:grid-cols-4 lg:divide-x lg:divide-y-0"
      >
        <div className="p-4 sm:p-5 border-r border-[var(--line)] lg:border-r-0">
          <div className="text-[12px] font-medium text-[var(--muted)]">Total cost</div>
          <div className="mt-1.5 font-mono-num text-[24px] font-semibold tracking-tight text-[var(--text)]">
            {formatUsd(summary.totalCost)}
          </div>
          <div className="mt-1 font-mono-num text-[11.5px] text-[var(--muted)]">
            Cost / merged PR: <span className="text-[var(--text-soft)] font-medium">{formatUsd(summary.costPerMergedPr)}</span>
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="text-[12px] font-medium text-[var(--muted)]">PR outcomes</div>
          <div className="mt-1.5 font-mono-num text-[24px] font-semibold tracking-tight text-[var(--text)]">
            {summary.mergedCount} merged
          </div>
          <div className="mt-1 font-mono-num text-[11.5px] text-[var(--warning-text)]">
            {summary.firstPassCiLabel} ({summary.firstPassCiRatio})
          </div>
        </div>

        <div className="p-4 sm:p-5 border-r border-[var(--line)] lg:border-r-0">
          <div className="text-[12px] font-medium text-[var(--muted)]">Human waiting time</div>
          <div className="mt-1.5 font-mono-num text-[24px] font-semibold tracking-tight text-[var(--text)]">
            {summary.humanWaitingLabel}
          </div>
          <div className="mt-1 font-mono-num text-[11.5px] text-[var(--muted)]">
            Avg {summary.humanWaitingAvgLabel} across gates
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="text-[12px] font-medium text-[var(--muted)]">Review rounds</div>
          <div className="mt-1.5 font-mono-num text-[24px] font-semibold tracking-tight text-[var(--text)]">
            {summary.reviewRoundsTotal}
          </div>
          <div className="mt-1 font-mono-num text-[11.5px] text-[var(--muted)]">
            {summary.reviewRoundsAvgLabel}
          </div>
        </div>
      </section>

      {/* Single Focal Decision Highlight */}
      <section
        aria-label="Pending routing recommendation"
        className="rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)] p-5 sm:p-6"
      >
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[var(--muted)]">
              <span className="font-medium text-[var(--warning-text)]">Pending approval</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-num">PR #{proposal.prNumber}</span>
              <span aria-hidden="true">·</span>
              <span>Scorecard {proposal.month}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-num">{proposal.account}</span>
            </div>
            <h2 className="text-[16px] font-semibold text-[var(--text)] sm:text-[17px]">
              Switch default {proposal.role} from{' '}
              <span className="font-mono-num text-[var(--warning-text)]">Opus</span> to{' '}
              <span className="font-mono-num text-[var(--success-text)]">Sonnet</span>
            </h2>
            <p className="max-w-2xl text-[13px] leading-relaxed text-[var(--text-soft)]">
              {proposal.costDeltaSummary} · {proposal.ciDeltaSummary}. Select a view below to inspect full scorecard evidence or open the pull request preview.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigateView('proposal')}
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-[var(--accent-contrast)] transition hover:bg-[var(--accent-fill-hover)] whitespace-nowrap"
            >
              Review proposal
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => onNavigateView('scorecard', true)}
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--text-soft)] transition hover:border-[var(--accent)] hover:text-[var(--text)] whitespace-nowrap"
            >
              Compare models
            </button>
          </div>
        </div>
      </section>

      {/* Compact Recent Runs Strip (click opens full slide-over drawer) */}
      <section aria-label="Runs in scope" className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-[15px] font-semibold text-[var(--text)]">
            Runs in scope
          </h2>
          <button
            type="button"
            onClick={() => onNavigateView('runs')}
            className="inline-flex items-center gap-1 text-[12.5px] font-medium text-[var(--accent-text)] transition hover:underline whitespace-nowrap"
          >
            View full Runs &amp; Usage
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="divide-y divide-[var(--line)] overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)]">
          {runs.map((run) => (
            <button
              key={run.runKey}
              type="button"
              onClick={() => onInspectRun(run.runKey)}
              className="flex w-full flex-col gap-2 px-4 py-3.5 text-left transition hover:bg-[var(--panel-subtle)] sm:flex-row sm:items-center sm:justify-between sm:px-5"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="font-mono-num text-[13.5px] font-semibold text-[var(--text)]">
                    {run.runKey}
                  </span>
                  <span className="font-mono-num text-[11.5px] text-[var(--accent-text)]">
                    {run.projectKey}
                  </span>
                  <span className="text-[var(--muted)]" aria-hidden="true">·</span>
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
                      <span className="text-[12px] font-medium text-[var(--warning-text)]">
                        {run.riskBadge}
                      </span>
                    </>
                  ) : null}
                </div>
                <div className="mt-0.5 truncate text-[12.5px] text-[var(--muted)]">
                  {run.prTitle}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-4 font-mono-num text-[12.5px]">
                <span className="hidden text-[var(--muted)] md:inline">{run.humanWaitingTimeLabel} wait</span>
                <span className="text-[var(--muted)]">{run.tokensLabel}</span>
                <span className="font-semibold text-[var(--text)] min-w-[56px] text-right">
                  {formatUsd(run.cost)}
                </span>
                <ChevronRight className="h-4 w-4 text-[var(--muted)]" aria-hidden="true" />
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* Collapsible Snapshot & Shadow Routing Details (keeps overview calm yet zero data lost) */}
      <section className="border-t border-[var(--line)] pt-4">
        <button
          type="button"
          onClick={() => setSnapshotOpen((v) => !v)}
          aria-expanded={snapshotOpen}
          className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--muted)] transition hover:text-[var(--text)]"
        >
          {snapshotOpen ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          Snapshot &amp; shadow routing metadata
        </button>

        {snapshotOpen ? (
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2.5 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] p-4 text-[12.5px] sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-[11px] font-medium text-[var(--muted)]">Scorecard generated</dt>
              <dd className="mt-0.5 font-mono-num text-[var(--text)]">
                {REPORTS_SNAPSHOT_META.generatedAt}
              </dd>
              <dd className="text-[11.5px] text-[var(--muted)]">
                By {REPORTS_SNAPSHOT_META.generatedBy}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] font-medium text-[var(--muted)]">Scorecard coverage</dt>
              <dd className="mt-0.5 font-mono-num text-[var(--text)]">
                {REPORTS_SNAPSHOT_META.scorecardRunsTotal} runs · {REPORTS_SNAPSHOT_META.scorecardMergedTotal} merged PRs
              </dd>
              <dd className="text-[11.5px] text-[var(--muted)]">
                {REPORTS_SNAPSHOT_META.excludedSimulatedRuns} simulated runs excluded
              </dd>
            </div>
            <div>
              <dt className="text-[11px] font-medium text-[var(--muted)]">Shadow agreement</dt>
              <dd className="mt-0.5 font-mono-num text-[var(--text)]">
                {REPORTS_SNAPSHOT_META.shadowAgreement.name} ({REPORTS_SNAPSHOT_META.shadowAgreement.engine})
              </dd>
              <dd className="text-[11.5px] text-[var(--success-text)]">
                {REPORTS_SNAPSHOT_META.shadowAgreement.ratio} ({REPORTS_SNAPSHOT_META.shadowAgreement.percentLabel}) — {REPORTS_SNAPSHOT_META.shadowAgreement.note}
              </dd>
            </div>
          </dl>
        ) : null}
      </section>
    </div>
  );
}
