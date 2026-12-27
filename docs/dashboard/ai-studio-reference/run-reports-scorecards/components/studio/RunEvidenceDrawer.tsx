import { useEffect, useRef } from 'react';
import {
  Clock,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  X,
} from 'lucide-react';
import type { RunReport } from '../../types/reports';
import type { InspectorSubTab } from '../../types/theme';
import {
  computeTimeSplit,
  formatStepTokens,
  formatUsd,
} from '../../utils/reportsLogic';

interface RunEvidenceDrawerProps {
  run: RunReport | null;
  subTab: InspectorSubTab;
  onSubTabChange: (tab: InspectorSubTab) => void;
  onClose: () => void;
  onOpenTaskDetail: (run: RunReport) => void;
}

const INSPECTOR_TABS: Array<{ id: InspectorSubTab; label: string }> = [
  { id: 'summary', label: 'Summary & time' },
  { id: 'evidence', label: 'PR & findings' },
  { id: 'steps', label: 'Step usage' },
];

export function RunEvidenceDrawer({
  run,
  subTab,
  onSubTabChange,
  onClose,
  onOpenTaskDetail,
}: RunEvidenceDrawerProps) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!run) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus();
    };
  }, [run, onClose]);

  if (!run) return null;

  const timeSplit = computeTimeSplit(run);
  const findings = run.reviewerFindingsBySeverity;

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end"
      style={{ backgroundColor: 'var(--backdrop)' }}
      onClick={onClose}
    >
      <aside
        id="run-evidence-inspector"
        role="dialog"
        aria-modal="true"
        aria-labelledby="run-drawer-title"
        onClick={(e) => e.stopPropagation()}
        style={{ boxShadow: 'var(--shadow-drawer)' }}
        className="drawer-enter flex h-full w-full max-w-[540px] flex-col border-l border-[var(--line-strong)] bg-[var(--panel)]"
      >
        {/* Header */}
        <div className="border-b border-[var(--line)] px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
                <span className="font-mono-num font-medium text-[var(--accent-text)]">
                  {run.projectKey}
                </span>
                <span className="text-[var(--muted)]" aria-hidden="true">·</span>
                <span
                  className={`font-medium ${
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
                    <span className="font-medium text-[var(--warning-text)]">
                      {run.riskBadge}
                    </span>
                  </>
                ) : null}
              </div>
              <h2
                id="run-drawer-title"
                className="mt-1 font-mono-num text-[18px] font-semibold text-[var(--text)]"
              >
                {run.runKey}
              </h2>
              <p className="mt-0.5 text-[12px] text-[var(--muted)]">
                {run.modelLabel} · Effort: {run.effort}
                {run.failureCategory ? ` · Failure: ${run.failureCategory}` : ''}
              </p>
            </div>

            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close run inspector"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] text-[var(--muted)] transition hover:border-[var(--line-strong)] hover:text-[var(--text)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* Sub-tabs inside drawer */}
          <div
            role="tablist"
            aria-label="Run inspector sections"
            className="mt-4 grid grid-cols-3 gap-1 rounded-[var(--radius-md)] bg-[var(--panel-subtle)] p-1"
          >
            {INSPECTOR_TABS.map((tab) => {
              const active = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onSubTabChange(tab.id)}
                  className={`rounded-[var(--radius-sm)] py-1.5 text-[12px] font-medium transition whitespace-nowrap ${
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

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-5 py-5">
          {subTab === 'summary' ? (
            <div className="space-y-6">
              {/* Primary Metrics */}
              <dl className="grid grid-cols-2 gap-x-6 gap-y-4">
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Total cost</dt>
                  <dd className="mt-0.5 font-mono-num text-[22px] font-semibold text-[var(--text)]">
                    {formatUsd(run.cost)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Tokens</dt>
                  <dd className="mt-0.5 font-mono-num text-[20px] font-semibold text-[var(--text)]">
                    {run.tokensLabel}
                  </dd>
                  <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                    {run.inputTokensLabel} / {run.outputTokensLabel}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">CI status</dt>
                  <dd className="mt-0.5 font-mono-num text-[14px] font-medium text-[var(--text)]">
                    {run.ciRuns} runs · {run.ciFailures} failures
                  </dd>
                  <dd
                    className={`text-[11.5px] font-medium ${
                      run.firstPassCi
                        ? 'text-[var(--success-text)]'
                        : 'text-[var(--warning-text)]'
                    }`}
                  >
                    {run.firstPassCi ? 'First-pass CI' : 'Retry required'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Review &amp; retries</dt>
                  <dd className="mt-0.5 font-mono-num text-[14px] font-medium text-[var(--text)]">
                    {run.reviewRounds} rounds · {run.retries} retries
                  </dd>
                </div>
              </dl>

              {/* Time-Split Visual Bar */}
              <div className="space-y-2.5 border-t border-[var(--line)] pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <Clock className="h-3.5 w-3.5 text-[var(--accent-text)]" aria-hidden="true" />
                    Lead time breakdown
                  </span>
                  <span className="font-mono-num text-[11.5px] text-[var(--muted)]">
                    Duration {run.durationLabel} · Lead {run.leadTimeLabel}
                  </span>
                </div>

                <div
                  className="flex h-3 w-full overflow-hidden rounded-full bg-[var(--panel-subtle)]"
                  role="img"
                  aria-label={`Agent working ${run.agentWorkingTimeLabel} (${timeSplit.agentPct}%), Human waiting ${run.humanWaitingTimeLabel} (${timeSplit.humanPct}%), Other lead time ${timeSplit.otherLabel} (${timeSplit.otherPct}%)`}
                >
                  <div
                    className="h-full bg-[var(--accent)] transition-all duration-300"
                    style={{ width: `${timeSplit.agentPct}%` }}
                  />
                  <div
                    className="h-full bg-[var(--warning-fill)] transition-all duration-300"
                    style={{ width: `${timeSplit.humanPct}%` }}
                  />
                  <div
                    className="h-full bg-[var(--line-strong)] transition-all duration-300"
                    style={{ width: `${timeSplit.otherPct}%` }}
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 pt-1 text-[11.5px] font-mono-num">
                  <div>
                    <div className="text-[var(--muted)]">Agent</div>
                    <div className="font-semibold text-[var(--accent-text)]">
                      {run.agentWorkingTimeLabel}
                    </div>
                    <div className="text-[10.5px] text-[var(--muted)]">{timeSplit.agentPct}%</div>
                  </div>
                  <div>
                    <div className="text-[var(--muted)]">Human wait</div>
                    <div className="font-semibold text-[var(--warning-text)]">
                      {run.humanWaitingTimeLabel}
                    </div>
                    <div className="text-[10.5px] text-[var(--muted)]">{timeSplit.humanPct}%</div>
                  </div>
                  <div>
                    <div className="text-[var(--muted)]">Other</div>
                    <div className="font-semibold text-[var(--text-soft)]">
                      {timeSplit.otherLabel}
                    </div>
                    <div className="text-[10.5px] text-[var(--muted)]">{timeSplit.otherPct}%</div>
                  </div>
                </div>
              </div>

              {/* Governance counts */}
              <dl className="grid grid-cols-3 gap-3 border-t border-[var(--line)] pt-5 text-[12px]">
                <div>
                  <dt className="text-[var(--muted)]">Interventions</dt>
                  <dd className="mt-0.5 font-mono-num text-[16px] font-semibold text-[var(--text)]">
                    {run.humanInterventions}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">Escalations</dt>
                  <dd className="mt-0.5 font-mono-num text-[16px] font-semibold text-[var(--text)]">
                    {run.escalations}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">Memory proposals</dt>
                  <dd className="mt-0.5 font-mono-num text-[16px] font-semibold text-[var(--text)]">
                    {run.memoryProposals}
                  </dd>
                </div>
              </dl>
            </div>
          ) : null}

          {subTab === 'evidence' ? (
            <div className="space-y-6">
              {/* PR Evidence */}
              <div className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--pr-line)] bg-[var(--pr-surface)] p-4">
                <div className="flex items-start gap-2.5">
                  <GitPullRequest
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pr-text)]"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-1.5">
                    <div className="text-[13.5px] font-semibold leading-snug text-[var(--text)]">
                      {run.prTitle}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono-num text-[11.5px] text-[var(--text-soft)]">
                      <span className="inline-flex items-center gap-1 text-[var(--pr-text)]">
                        <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                        {run.branch}
                      </span>
                      <span>{run.diffLabel}</span>
                    </div>
                    <div className="text-[11.5px] font-mono-num text-[var(--muted)] break-all">
                      {run.prUrl}
                    </div>
                    <div
                      className={`text-[12px] font-medium ${
                        run.mergedAt ? 'text-[var(--success-text)]' : 'text-[var(--muted)]'
                      }`}
                    >
                      {run.mergedAt ? `Merged ${run.mergedAt}` : 'Not merged'}
                    </div>
                  </div>
                </div>
              </div>

              {/* Rework Breakdown */}
              <div className="space-y-3 border-t border-[var(--line)] pt-5">
                <div className="flex items-center justify-between text-[13px]">
                  <span className="font-semibold text-[var(--text)]">Rework rounds</span>
                  <span className="font-mono-num font-semibold text-[var(--text)]">
                    {run.rework.total} total
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2.5 font-mono-num">
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] p-3 text-center">
                    <div className="text-[11px] text-[var(--muted)]">CI fixes</div>
                    <div className="mt-1 text-[18px] font-semibold text-[var(--text)]">
                      {run.rework.ciCorrectionRounds}
                    </div>
                  </div>
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] p-3 text-center">
                    <div className="text-[11px] text-[var(--muted)]">Review fixes</div>
                    <div className="mt-1 text-[18px] font-semibold text-[var(--text)]">
                      {run.rework.reviewCorrectionRounds}
                    </div>
                  </div>
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] p-3 text-center">
                    <div className="text-[11px] text-[var(--muted)]">Rejections</div>
                    <div
                      className={`mt-1 text-[18px] font-semibold ${
                        run.rework.humanRejectionRounds > 0
                          ? 'text-[var(--danger-text)]'
                          : 'text-[var(--text)]'
                      }`}
                    >
                      {run.rework.humanRejectionRounds}
                    </div>
                  </div>
                </div>
              </div>

              {/* Reviewer Findings */}
              <div className="space-y-3 border-t border-[var(--line)] pt-5">
                <div className="flex items-center justify-between text-[13px]">
                  <span className="font-semibold text-[var(--text)]">Reviewer findings</span>
                  <span className="font-mono-num font-semibold text-[var(--text)]">
                    {findings.total} total
                  </span>
                </div>
                <dl className="grid grid-cols-4 gap-2 font-mono-num text-center">
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] py-2.5">
                    <dt className="text-[10.5px] text-[var(--muted)]">Critical</dt>
                    <dd className="mt-0.5 text-[16px] font-semibold text-[var(--text)]">
                      {findings.critical}
                    </dd>
                  </div>
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] py-2.5">
                    <dt className="text-[10.5px] text-[var(--muted)]">Major</dt>
                    <dd className="mt-0.5 text-[16px] font-semibold text-[var(--warning-text)]">
                      {findings.major}
                    </dd>
                  </div>
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] py-2.5">
                    <dt className="text-[10.5px] text-[var(--muted)]">Minor</dt>
                    <dd className="mt-0.5 text-[16px] font-semibold text-[var(--text)]">
                      {findings.minor}
                    </dd>
                  </div>
                  <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] py-2.5">
                    <dt className="text-[10.5px] text-[var(--muted)]">Notes</dt>
                    <dd className="mt-0.5 text-[16px] font-semibold text-[var(--muted)]">
                      {findings.notes}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>
          ) : null}

          {subTab === 'steps' ? (
            <div className="space-y-3">
              <p className="text-[12.5px] text-[var(--muted)]">
                {run.steps.length} recorded pipeline steps · Unmeasured token counts appear as{' '}
                <span className="font-mono-num">—</span>.
              </p>
              <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)]">
                <div className="table-scroll">
                  <table className="w-full min-w-[420px] border-collapse text-left text-[12px]">
                    <thead>
                      <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle)] text-[10.5px] font-medium text-[var(--muted)]">
                        <th scope="col" className="px-3 py-2">Step / role</th>
                        <th scope="col" className="px-2 py-2">Model</th>
                        <th scope="col" className="px-2 py-2 text-right whitespace-nowrap">Duration</th>
                        <th scope="col" className="px-2 py-2 text-right whitespace-nowrap">Tokens</th>
                        <th scope="col" className="px-3 py-2 text-right whitespace-nowrap">Cost</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)] bg-[var(--bg)]">
                      {run.steps.map((step) => (
                        <tr key={`${run.runKey}-step-${step.stepNumber}`}>
                          <td className="px-3 py-2.5 align-top">
                            <div className="font-mono-num font-semibold text-[var(--text)] whitespace-nowrap">
                              #{step.stepNumber} {step.stepName}
                            </div>
                            <div className="text-[11px] text-[var(--muted)]">{step.role}</div>
                          </td>
                          <td className="px-2 py-2.5 align-top font-mono-num text-[11px] text-[var(--text-soft)] whitespace-nowrap">
                            {step.providerModel}
                          </td>
                          <td className="px-2 py-2.5 text-right align-top font-mono-num text-[var(--text-soft)] whitespace-nowrap">
                            {step.durationLabel}
                          </td>
                          <td className="px-2 py-2.5 text-right align-top font-mono-num text-[var(--text-soft)] whitespace-nowrap">
                            {formatStepTokens(step.tokensMeasured, step.tokensLabel)}
                            {step.tokensMeasured ? (
                              <div className="text-[10px] text-[var(--muted)]">
                                {step.inputTokensLabel} / {step.outputTokensLabel}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-3 py-2.5 text-right align-top font-mono-num font-semibold text-[var(--text)] whitespace-nowrap">
                            {formatUsd(step.cost)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] bg-[var(--panel-subtle)] px-5 py-3">
          <span className="font-mono-num text-[11px] text-[var(--muted)] truncate">
            {run.taskDetailRoute}
          </span>
          <button
            type="button"
            onClick={() => onOpenTaskDetail(run)}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-3.5 py-2 text-[12px] font-semibold text-[var(--accent-contrast)] transition hover:bg-[var(--accent-fill-hover)] whitespace-nowrap"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            Open Task detail
          </button>
        </div>
      </aside>
    </div>
  );
}
